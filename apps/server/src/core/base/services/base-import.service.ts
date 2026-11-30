import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { InjectKysely } from 'nestjs-kysely';
import { Queue } from 'bullmq';
import { KyselyDB, KyselyTransaction } from '@docmost/db/types/kysely.types';
import { MultipartFile } from '@fastify/multipart';
import { randomUUID } from 'crypto';
import { createInterface } from 'node:readline';
import { sql } from 'kysely';
import { generateJitteredKeyBetween } from 'fractional-indexing-jittered';
import { v7 as uuid7 } from 'uuid';
import {
  BaseProperty,
  FileTask,
  Page,
  User,
  Workspace,
} from '@docmost/db/types/entity.types';
import { executeTx } from '@docmost/db/utils';
import { BaseService } from './base.service';
import { BaseWsService } from '../realtime/base-ws.service';
import { PageAccessService } from '../../page/page-access/page-access.service';
import { StorageService } from '../../../integrations/storage/storage.service';
import {
  FileTaskStatus,
  FileTaskType,
  getFileTaskFolderPath,
} from '../../../integrations/import/utils/file.utils';
import { streamMultipartFile, sanitizeFileName } from '../../../common/helpers';
import { QueueJob, QueueName } from '../../../integrations/queue/constants';

export const BASE_CSV_IMPORT_SOURCE = 'base-csv';
const MAX_IMPORT_ROWS = 100_000;
const MAX_IMPORT_COLUMNS = 200;
const MAX_BASE_PROPERTIES = 250;
const MAX_CHOICES = 500;
const MAX_NAME_LENGTH = 255;
const IMPORT_TYPES = new Set([
  'text',
  'longText',
  'number',
  'select',
  'status',
  'multiSelect',
  'date',
  'person',
  'checkbox',
  'url',
  'email',
]);
const CHOICE_TYPES = new Set(['select', 'status', 'multiSelect']);
const CHOICE_COLORS = [
  'gray', 'red', 'pink', 'grape', 'violet', 'indigo', 'blue', 'cyan',
  'teal', 'green', 'lime', 'yellow', 'orange',
];
const COMPLETE_WORDS = new Set([
  'done', 'complete', 'completed', 'closed', 'resolved', 'finished',
  'shipped', 'archived', 'canceled', 'cancelled', "won't do", 'wont do',
]);
const IN_PROGRESS_WORDS = new Set([
  'in progress', 'doing', 'started', 'active', 'in review', 'review',
  'blocked', 'ongoing', 'wip',
]);
const BATCH_SIZE = 500;
const PROGRESS_STEP = 500;

type ImportSpecColumn =
  | { propertyId: string }
  | { name: string; type: string; typeOptions?: Record<string, unknown> };

export type BaseCsvImportSpec = {
  fileName: string;
  rowCount: number;
  columns: ImportSpecColumn[];
  skippedValues: number;
};

type Choice = {
  id: string;
  name: string;
  color: string;
  category?: 'todo' | 'inProgress' | 'complete';
};

type ResolvedColumn = {
  index: number;
  type: string;
  name: string;
  propertyId?: string;
  typeOptions: Record<string, unknown>;
};

type ChoiceColumn = {
  column: ResolvedColumn;
  byName: Map<string, Choice>;
  added: Choice[];
};

type ImportContext = {
  choices: Map<number, ChoiceColumn>;
  usersByName: Map<string, string>;
  skippedValues: number;
};

export function parseImportSpec(raw: unknown): BaseCsvImportSpec {
  if (!raw || typeof raw !== 'object') {
    throw new BadRequestException('Invalid import spec');
  }
  const spec = raw as Partial<BaseCsvImportSpec>;
  if (typeof spec.fileName !== 'string' || !spec.fileName.trim()) {
    throw new BadRequestException('Import file name is required');
  }
  if (
    !Number.isInteger(spec.rowCount) ||
    (spec.rowCount as number) < 1 ||
    (spec.rowCount as number) > MAX_IMPORT_ROWS
  ) {
    throw new BadRequestException('Invalid import row count');
  }
  if (
    !Number.isInteger(spec.skippedValues) ||
    (spec.skippedValues as number) < 0
  ) {
    throw new BadRequestException('Invalid skipped value count');
  }
  if (
    !Array.isArray(spec.columns) ||
    spec.columns.length === 0 ||
    spec.columns.length > MAX_IMPORT_COLUMNS
  ) {
    throw new BadRequestException('Invalid import columns');
  }

  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  for (const column of spec.columns) {
    if (!column || typeof column !== 'object') {
      throw new BadRequestException('Invalid import column');
    }
    if ('propertyId' in column) {
      if (typeof column.propertyId !== 'string' || !column.propertyId) {
        throw new BadRequestException('Invalid import property');
      }
      if (seenIds.has(column.propertyId)) {
        throw new BadRequestException('A property is imported twice');
      }
      seenIds.add(column.propertyId);
      continue;
    }
    const name = column.name?.trim();
    if (
      typeof name !== 'string' ||
      !name ||
      name.length > MAX_NAME_LENGTH ||
      !IMPORT_TYPES.has(column.type)
    ) {
      throw new BadRequestException('Invalid new import property');
    }
    const key = name.toLowerCase();
    if (seenNames.has(key)) {
      throw new BadRequestException('A property is imported twice');
    }
    seenNames.add(key);
  }

  return {
    fileName: spec.fileName,
    rowCount: spec.rowCount as number,
    columns: spec.columns,
    skippedValues: spec.skippedValues as number,
  };
}

function choiceId(): string {
  return `opt${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

function choiceFor(name: string, type: string, index: number): Choice {
  const key = name.trim().toLowerCase().replace(/[\s_-]+/g, ' ');
  if (type === 'status') {
    if (COMPLETE_WORDS.has(key)) {
      return { id: choiceId(), name, color: 'green', category: 'complete' };
    }
    if (IN_PROGRESS_WORDS.has(key)) {
      return { id: choiceId(), name, color: 'blue', category: 'inProgress' };
    }
    return { id: choiceId(), name, color: 'gray', category: 'todo' };
  }
  return { id: choiceId(), name, color: CHOICE_COLORS[index % CHOICE_COLORS.length] };
}

function typeOptionsOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function existingChoices(options: Record<string, unknown>): Choice[] {
  return Array.isArray(options.choices)
    ? (options.choices as Choice[]).filter(
        (choice) => choice && typeof choice.id === 'string' && typeof choice.name === 'string',
      )
    : [];
}

@Injectable()
export class BaseImportService {
  private readonly logger = new Logger(BaseImportService.name);

  constructor(
    @InjectKysely() private readonly db: KyselyDB,
    @InjectQueue(QueueName.BASE_IMPORT_QUEUE)
    private readonly importQueue: Queue,
    private readonly baseService: BaseService,
    private readonly baseWs: BaseWsService,
    private readonly pageAccessService: PageAccessService,
    private readonly storageService: StorageService,
  ) {}

  async enqueue(
    filePromise: Promise<MultipartFile>,
    user: User,
    workspace: Workspace,
  ): Promise<FileTask> {
    const file = await filePromise;
    const fieldValue = (name: string): unknown => {
      const field = file.fields?.[name];
      return Array.isArray(field) ? field[0]?.value : field?.value;
    };
    const pageId = fieldValue('pageId');
    const specValue = fieldValue('spec');
    if (typeof pageId !== 'string' || !pageId) {
      throw new BadRequestException('pageId is required');
    }
    if (typeof specValue !== 'string' || !specValue) {
      throw new BadRequestException('spec is required');
    }

    let spec: BaseCsvImportSpec;
    try {
      spec = parseImportSpec(JSON.parse(specValue));
    } catch (err) {
      if (err instanceof BadRequestException) throw err;
      throw new BadRequestException('Invalid import spec');
    }

    const page = await this.baseService.requireBasePage(pageId);
    await this.pageAccessService.validateCanEdit(page, user);
    this.validateColumns(spec, await this.baseService.listProperties(page.id));

    const fileTaskId = uuid7();
    const fileName = sanitizeFileName(spec.fileName) || 'import';
    const filePath = `${getFileTaskFolderPath(FileTaskType.Import, workspace.id)}/${fileTaskId}/${fileName}.jsonl`;
    const fileSize = await streamMultipartFile(file, (stream) =>
      this.storageService.upload(filePath, stream),
    );

    const task = await this.db
      .insertInto('fileTasks')
      .values({
        id: fileTaskId,
        type: FileTaskType.Import,
        source: BASE_CSV_IMPORT_SOURCE,
        status: FileTaskStatus.Processing,
        fileName: `${fileName}.jsonl`,
        filePath,
        fileSize,
        fileExt: 'jsonl',
        creatorId: user.id,
        pageId: page.id,
        spaceId: page.spaceId,
        workspaceId: workspace.id,
        metadata: {
          pageId: page.id,
          spec,
          processedRows: 0,
          importedRows: 0,
          skippedValues: spec.skippedValues,
        } as any,
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    await this.importQueue.add(QueueJob.BASE_CSV_IMPORT, { fileTaskId });
    return task;
  }

  async process(fileTaskId: string): Promise<void> {
    const task = await this.db
      .selectFrom('fileTasks')
      .selectAll()
      .where('id', '=', fileTaskId)
      .executeTakeFirst();
    if (
      !task ||
      task.source !== BASE_CSV_IMPORT_SOURCE ||
      task.status !== FileTaskStatus.Processing
    ) {
      return;
    }

    let spec: BaseCsvImportSpec | undefined;
    try {
      const metadataValue = task.metadata as
        | { pageId?: string; spec?: unknown }
        | string
        | null;
      const metadata =
        typeof metadataValue === 'string'
          ? JSON.parse(metadataValue)
          : metadataValue;
      if (!metadata?.pageId || !metadata.spec) {
        throw new Error('Base import task is missing its metadata');
      }
      spec = parseImportSpec(metadata.spec);

      const page = await this.baseService.requireBasePage(metadata.pageId);
      const properties = await this.baseService.listProperties(page.id);
      const columns = this.resolveColumns(spec, properties);
      const context = await this.buildContext(columns, page, spec);

      const analysis = await this.forEachRow(task.filePath, columns, (row, index) => {
        if (row.length !== columns.length) {
          throw new Error(`Row ${index + 1} has the wrong number of values`);
        }
        columns.forEach((column, i) => {
          this.normalizeValue(row[i], column, context, true);
        });
      });
      if (analysis.rowCount !== spec.rowCount) {
        throw new Error(
          `Expected ${spec.rowCount} rows but the file has ${analysis.rowCount}`,
        );
      }

      let processedRows = 0;
      let lastProgress = 0;
      await executeTx(this.db, async (trx) => {
        const propertyIds = await this.commitSchema(
          trx,
          page,
          properties,
          columns,
          context,
        );

        let position = await this.baseService.nextPosition('baseRows', page.id);
        let batch: Array<Record<string, unknown>> = [];
        await this.forEachRow(task.filePath, columns, async (row, index) => {
          position = generateJitteredKeyBetween(position, null);
          const cells: Record<string, unknown> = {};
          columns.forEach((column, i) => {
            const value = this.normalizeValue(row[i], column, context, false);
            if (value !== null && value !== undefined) {
              cells[propertyIds[i]] = value;
            }
          });
          batch.push({
            pageId: page.id,
            cells: sql`${JSON.stringify(cells)}::text::jsonb` as any,
            position,
            creatorId: task.creatorId,
            lastUpdatedById: task.creatorId,
            workspaceId: page.workspaceId,
          });
          processedRows++;

          if (batch.length >= BATCH_SIZE) {
            const rows = batch;
            batch = [];
            // Rows commit with the whole import; progress is only a visual hint.
            await trx.insertInto('baseRows').values(rows).execute();
            if (processedRows - lastProgress >= PROGRESS_STEP) {
              lastProgress = processedRows;
              this.emitProgress(page.id, fileTaskId, processedRows, spec!.rowCount);
            }
          }
        });
        if (batch.length > 0) {
          await trx.insertInto('baseRows').values(batch).execute();
        }
      });

      await this.finishTask(
        task,
        FileTaskStatus.Success,
        processedRows,
        context.skippedValues,
      );
    } catch (err) {
      await this.finishTask(
        task,
        FileTaskStatus.Failed,
        0,
        spec?.skippedValues ?? 0,
        err,
      );
      throw err;
    } finally {
      try {
        await this.storageService.delete(task.filePath);
      } catch (err) {
        this.logger.warn(`Failed to delete base import file: ${(err as Error).message}`);
      }
    }
  }

  private validateColumns(spec: BaseCsvImportSpec, properties: BaseProperty[]): void {
    const byId = new Map(properties.map((property) => [property.id, property]));
    const newNames = new Set<string>();
    let count = properties.length;

    for (const column of spec.columns) {
      if ('propertyId' in column) {
        const property = byId.get(column.propertyId);
        if (!property || !IMPORT_TYPES.has(property.type) || property.pendingType) {
          throw new BadRequestException('An import property is no longer available');
        }
        continue;
      }
      const key = column.name.trim().toLowerCase();
      if (properties.some((p) => p.name.trim().toLowerCase() === key)) {
        throw new BadRequestException(`Property ${column.name} already exists`);
      }
      if (newNames.has(key)) {
        throw new BadRequestException(`Property ${column.name} is imported twice`);
      }
      newNames.add(key);
      count++;
    }
    if (count > MAX_BASE_PROPERTIES) {
      throw new BadRequestException('A base has too many properties');
    }
  }

  private resolveColumns(
    spec: BaseCsvImportSpec,
    properties: BaseProperty[],
  ): ResolvedColumn[] {
    const byId = new Map(properties.map((property) => [property.id, property]));
    return spec.columns.map((column, index) => {
      if ('propertyId' in column) {
        const property = byId.get(column.propertyId);
        if (!property || !IMPORT_TYPES.has(property.type) || property.pendingType) {
          throw new Error('A property changed while the import was queued');
        }
        return {
          index,
          type: property.type,
          name: property.name,
          propertyId: property.id,
          typeOptions: typeOptionsOf(property.typeOptions),
        };
      }
      return {
        index,
        type: column.type,
        name: column.name.trim(),
        typeOptions: typeOptionsOf(column.typeOptions),
      };
    });
  }

  private async buildContext(
    columns: ResolvedColumn[],
    page: Page,
    spec: BaseCsvImportSpec,
  ): Promise<ImportContext> {
    const choices = new Map<number, ChoiceColumn>();
    columns.forEach((column) => {
      if (!CHOICE_TYPES.has(column.type)) return;
      const byName = new Map<string, Choice>();
      for (const choice of existingChoices(column.typeOptions)) {
        byName.set(choice.name.trim().toLowerCase(), choice);
      }
      choices.set(column.index, { column, byName, added: [] });
    });

    const usersByName = new Map<string, string>();
    if (columns.some((column) => column.type === 'person')) {
      const users = await this.db
        .selectFrom('users')
        .select(['id', 'email', 'name'])
        .where('workspaceId', '=', page.workspaceId)
        .where('deletedAt', 'is', null)
        .execute();
      for (const user of users) {
        for (const value of [user.email, user.name]) {
          if (!value) continue;
          const key = value.trim().toLowerCase();
          if (!usersByName.has(key)) usersByName.set(key, user.id);
        }
      }
    }

    return { choices, usersByName, skippedValues: spec.skippedValues };
  }

  private normalizeValue(
    raw: unknown,
    column: ResolvedColumn,
    context: ImportContext,
    collect: boolean,
  ): unknown {
    if (raw === null || raw === undefined) return null;

    if (CHOICE_TYPES.has(column.type)) {
      const names =
        column.type === 'multiSelect' && Array.isArray(raw) ? raw : [raw];
      const ids: string[] = [];
      for (const entry of names) {
        if (typeof entry !== 'string') {
          throw new Error(`Invalid value for property ${column.name}`);
        }
        const choiceColumn = context.choices.get(column.index)!;
        const key = entry.trim().toLowerCase();
        let choice = choiceColumn.byName.get(key);
        if (!choice) {
          if (!collect) {
            throw new Error(`Choice ${entry} was not prepared for ${column.name}`);
          }
          if (choiceColumn.byName.size >= MAX_CHOICES) {
            throw new Error(`Property ${column.name} has too many choices`);
          }
          choice = choiceFor(entry, column.type, choiceColumn.byName.size);
          choiceColumn.byName.set(key, choice);
          choiceColumn.added.push(choice);
        }
        ids.push(choice.id);
      }
      return column.type === 'multiSelect' ? ids : (ids[0] ?? null);
    }

    switch (column.type) {
      case 'text':
      case 'longText':
      case 'url':
      case 'email':
      case 'date':
        if (typeof raw !== 'string' && !(column.type === 'date' && this.isDateRange(raw))) {
          throw new Error(`Invalid value for property ${column.name}`);
        }
        return raw;
      case 'number':
        if (typeof raw !== 'number' || !Number.isFinite(raw)) {
          throw new Error(`Invalid value for property ${column.name}`);
        }
        return raw;
      case 'checkbox':
        if (typeof raw !== 'boolean') {
          throw new Error(`Invalid value for property ${column.name}`);
        }
        return raw;
      case 'person': {
        if (!Array.isArray(raw)) {
          throw new Error(`Invalid value for property ${column.name}`);
        }
        const ids: string[] = [];
        for (const token of raw) {
          if (typeof token !== 'string') {
            throw new Error(`Invalid value for property ${column.name}`);
          }
          const id = context.usersByName.get(token.trim().toLowerCase());
          if (id) {
            ids.push(id);
          } else {
            context.skippedValues++;
          }
        }
        return ids.length > 0 ? ids : null;
      }
      default:
        throw new Error(`Unsupported import property type ${column.type}`);
    }
  }

  private isDateRange(value: unknown): boolean {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const range = value as Record<string, unknown>;
    return typeof range.start === 'string' && typeof range.end === 'string';
  }

  private async forEachRow(
    filePath: string,
    columns: ResolvedColumn[],
    onRow: (row: unknown[], index: number) => void | Promise<void>,
  ): Promise<{ rowCount: number }> {
    const stream = await this.storageService.readStream(filePath);
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    let rowCount = 0;
    try {
      for await (const line of lines) {
        if (!line.trim()) continue;
        let row: unknown;
        try {
          row = JSON.parse(line);
        } catch {
          throw new Error(`Row ${rowCount + 1} is not valid JSON`);
        }
        if (!Array.isArray(row) || row.length !== columns.length) {
          throw new Error(`Row ${rowCount + 1} has the wrong number of values`);
        }
        await onRow(row, rowCount);
        rowCount++;
        if (rowCount > MAX_IMPORT_ROWS) {
          throw new Error('Import contains too many rows');
        }
      }
    } finally {
      lines.close();
      stream.destroy();
    }
    return { rowCount };
  }

  private async commitSchema(
    trx: KyselyTransaction,
    page: Page,
    properties: BaseProperty[],
    columns: ResolvedColumn[],
    context: ImportContext,
  ): Promise<string[]> {
    const propertyIds = columns.map((column) => column.propertyId ?? '');
    let position = await this.baseService.nextPosition('baseProperties', page.id);

    for (let i = 0; i < columns.length; i++) {
      const column = columns[i];
      if (column.propertyId) continue;
      position = generateJitteredKeyBetween(position, null);
      const id = randomUUID();
      propertyIds[i] = id;

      const typeOptions = { ...column.typeOptions };
      const choiceColumn = context.choices.get(column.index);
      if (choiceColumn) {
        typeOptions.choices = choiceColumn.added;
        typeOptions.choiceOrder = choiceColumn.added.map((choice) => choice.id);
      }

      await trx
        .insertInto('baseProperties')
        .values({
          id,
          pageId: page.id,
          name: column.name,
          type: column.type,
          position,
          typeOptions: sql`${JSON.stringify(typeOptions)}::text::jsonb` as any,
          isPrimary: false,
          workspaceId: page.workspaceId,
        })
        .execute();
    }

    for (const choiceColumn of context.choices.values()) {
      const propertyId = propertyIds[choiceColumn.column.index];
      if (!propertyId || !choiceColumn.column.propertyId) continue;
      if (choiceColumn.added.length === 0) continue;
      const property = properties.find((p) => p.id === propertyId)!;
      const oldOptions = typeOptionsOf(property.typeOptions);
      const choices = [...existingChoices(oldOptions), ...choiceColumn.added];
      const typeOptions = {
        ...oldOptions,
        choices,
        choiceOrder: choices.map((choice) => choice.id),
      };
      await trx
        .updateTable('baseProperties')
        .set({
          typeOptions: sql`${JSON.stringify(typeOptions)}::text::jsonb` as any,
          updatedAt: new Date(),
        })
        .where('id', '=', propertyId)
        .execute();
    }

    await trx
      .updateTable('pages')
      .set((eb) => ({
        baseSchemaVersion: eb('baseSchemaVersion', '+', 1),
        updatedAt: new Date(),
      }))
      .where('id', '=', page.id)
      .execute();

    return propertyIds;
  }

  private async finishTask(
    task: FileTask,
    status: FileTaskStatus,
    processedRows: number,
    skippedValues: number,
    err?: unknown,
  ): Promise<void> {
    const metadataValue = task.metadata as Record<string, unknown> | string | null;
    const metadata =
      typeof metadataValue === 'string'
        ? JSON.parse(metadataValue)
        : { ...(metadataValue ?? {}) };
    const message = err ? String((err as Error).message ?? err) : null;
    await this.db
      .updateTable('fileTasks')
      .set({
        status,
        errorMessage: message,
        metadata: sql`${JSON.stringify({
          ...metadata,
          processedRows,
          importedRows: processedRows,
          skippedValues,
        })}::text::jsonb` as any,
        updatedAt: new Date(),
      })
      .where('id', '=', task.id)
      .execute();

    const pageId = metadata.pageId as string | undefined;
    if (pageId) {
      const spec = metadata.spec as { rowCount?: number } | undefined;
      this.baseWs.emit(pageId, {
        operation: 'base:import:completed',
        pageId,
        fileTaskId: task.id,
        status: status === FileTaskStatus.Success ? 'success' : 'failed',
        importedRows: processedRows,
        skippedValues,
        error: message,
        totalRows: spec?.rowCount ?? processedRows,
      });
    }
  }

  private emitProgress(
    pageId: string,
    fileTaskId: string,
    processedRows: number,
    totalRows: number,
  ): void {
    this.baseWs.emit(pageId, {
      operation: 'base:import:progress',
      pageId,
      fileTaskId,
      processedRows,
      totalRows,
    });
  }
}
