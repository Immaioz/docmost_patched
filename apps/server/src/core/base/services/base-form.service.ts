import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectKysely } from 'nestjs-kysely';
import { sql } from 'kysely';
import {
  INVALID_DATE,
  dateKindOfProperty,
  normalizeDateCell,
} from '@docmost/base-formula/server';
import type {
  BaseProperty,
  BaseView,
  Page,
  User,
} from '@docmost/db/types/entity.types';
import { KyselyDB } from '@docmost/db/types/kysely.types';
import { PageRepo } from '@docmost/db/repos/page/page.repo';
import { PagePermissionRepo } from '@docmost/db/repos/page/page-permission.repo';
import { UserRepo } from '@docmost/db/repos/user/user.repo';
import { WorkspaceRepo } from '@docmost/db/repos/workspace/workspace.repo';
import { generateBaseViewShareKey } from '../../../common/helpers/nanoid.utils';
import { AuditEvent, AuditResource } from '../../../common/events/audit-events';
import {
  AUDIT_SERVICE,
  IAuditService,
} from '../../../integrations/audit/audit.service';
import { PageAccessService } from '../../page/page-access/page-access.service';
import { ShareService } from '../../share/share.service';
import { BaseService } from './base.service';
import { BaseWsService } from '../realtime/base-ws.service';
import {
  FormAccess,
  FormConfig,
  FormShareInfo,
  PublicForm,
  PublicFormField,
  PublicFormResponse,
  mapRow,
} from '../base.types';
import {
  FormShareDto,
  SubmitFormPreviewDto,
  SubmitPublicFormDto,
  UpdateFormShareDto,
} from '../dto/base-form.dto';

const FORM_FIELD_TYPES = new Set([
  'text',
  'longText',
  'number',
  'select',
  'multiSelect',
  'date',
  'checkbox',
  'url',
  'email',
  'person',
]);
const TEXT_MAX_LENGTH: Record<string, number> = {
  text: 1000,
  longText: 25000,
  url: 2048,
  email: 320,
};
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const INVALID = Symbol('invalid');

type FormShareRow = {
  id: string;
  viewId: string;
  pageId: string;
  workspaceId: string;
  key: string;
  access: string;
};

type PublicContext = {
  page: Page;
  view: BaseView;
  share: FormShareRow;
  member: boolean;
};

@Injectable()
export class BaseFormService {
  constructor(
    @InjectKysely() private readonly db: KyselyDB,
    private readonly baseService: BaseService,
    private readonly pageRepo: PageRepo,
    private readonly pageAccessService: PageAccessService,
    private readonly pagePermissionRepo: PagePermissionRepo,
    private readonly userRepo: UserRepo,
    private readonly workspaceRepo: WorkspaceRepo,
    private readonly baseWs: BaseWsService,
    private readonly shareService: ShareService,
    @Inject(AUDIT_SERVICE) private readonly auditService: IAuditService,
  ) {}

  async getShare(dto: FormShareDto, user: User): Promise<FormShareInfo> {
    const { page, view } = await this.requireFormView(dto.pageId, dto.viewId);
    await this.pageAccessService.validateCanEdit(page, user);
    const share = await this.ensureShare(page, view.id, user.id);
    return this.toShareInfo(share, page);
  }

  async updateShare(
    dto: UpdateFormShareDto,
    user: User,
  ): Promise<FormShareInfo> {
    const { page, view } = await this.requireFormView(dto.pageId, dto.viewId);
    await this.pageAccessService.validateCanEdit(page, user);
    const share = await this.ensureShare(page, view.id, user.id);
    const updated = await this.db
      .updateTable('baseViewShares')
      .set({ access: dto.access, updatedAt: new Date() })
      .where('id', '=', share.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    this.baseWs.emit(page.id, {
      operation: 'base:view:share:updated',
      pageId: page.id,
      viewId: view.id,
      requestId: dto.requestId ?? null,
    });
    this.auditService.log({
      event: AuditEvent.BASE_FORM_SHARE_UPDATED,
      resourceType: AuditResource.PAGE,
      resourceId: view.id,
      spaceId: page.spaceId,
      changes: {
        before: { access: share.access },
        after: { access: updated.access },
      },
    });

    return this.toShareInfo(updated as FormShareRow, page);
  }

  async getPublicInfo(
    dto: { key: string },
    user: User | null,
  ): Promise<PublicFormResponse> {
    const resolved = await this.resolvePublic(dto.key, user);
    if ('status' in resolved) return resolved;

    const properties = await this.baseService.listProperties(resolved.page.id);
    const form = await this.buildForm(
      resolved.view,
      properties,
      resolved.page.title,
      resolved.share.access as Exclude<FormAccess, 'none'>,
      resolved.member,
    );

    if (!resolved.member || !user) {
      return { status: 'open', form, respondent: null, users: {} };
    }

    const member = await this.userRepo.findById(
      user.id,
      resolved.page.workspaceId,
    );
    return {
      status: 'open',
      form,
      respondent: {
        name: member?.name ?? user.name ?? null,
        email: member?.email ?? user.email ?? '',
        avatarUrl: member?.avatarUrl ?? user.avatarUrl ?? null,
      },
      users: await this.workspaceUsers(resolved.page.workspaceId),
    };
  }

  async submitPublic(
    dto: SubmitPublicFormDto,
    user: User | null,
  ): Promise<void> {
    const resolved = await this.resolvePublic(dto.key, user);
    if ('status' in resolved) {
      if (resolved.status === 'signInRequired') {
        throw new UnauthorizedException();
      }
      throw new ForbiddenException();
    }

    await this.submitForm(
      resolved,
      dto.answers,
      resolved.member && user ? user.id : null,
    );
  }

  async submitPreview(dto: SubmitFormPreviewDto, user: User): Promise<void> {
    const { page, view } = await this.requireFormView(dto.pageId, dto.viewId);
    await this.pageAccessService.validateCanEdit(page, user);
    await this.submitForm({ page, view }, dto.answers, user.id);
  }

  private async submitForm(
    context: Pick<PublicContext, 'page' | 'view'>,
    answers: Record<string, unknown>,
    creatorId: string | null,
  ): Promise<void> {
    const properties = await this.baseService.listProperties(context.page.id);
    const form = await this.buildForm(
      context.view,
      properties,
      context.page.title,
      'public',
      Boolean(creatorId),
    );
    const { fieldErrors, cells } = await this.validateAnswers(
      form,
      answers,
      context.page.workspaceId,
    );
    if (Object.keys(fieldErrors).length > 0) {
      throw new BadRequestException({
        message: 'Invalid answers',
        fieldErrors,
      });
    }

    const inserted = await this.db
      .insertInto('baseRows')
      .values({
        pageId: context.page.id,
        cells: sql`${JSON.stringify(cells)}::text::jsonb` as any,
        position: await this.baseService.nextPosition(
          'baseRows',
          context.page.id,
        ),
        creatorId,
        lastUpdatedById: creatorId,
        workspaceId: context.page.workspaceId,
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    this.baseWs.emit(context.page.id, {
      operation: 'base:row:created',
      pageId: context.page.id,
      row: mapRow(inserted),
      requestId: null,
    });
  }

  private async requireFormView(
    pageId: string,
    viewId: string,
  ): Promise<{ page: Page; view: BaseView }> {
    const page = await this.baseService.requireBasePage(pageId);
    const view = await this.db
      .selectFrom('baseViews')
      .selectAll()
      .where('pageId', '=', page.id)
      .where('id', '=', viewId)
      .executeTakeFirst();
    if (!view || view.type !== 'form') {
      throw new NotFoundException('Form view not found');
    }
    return { page, view };
  }

  private async ensureShare(
    page: Page,
    viewId: string,
    userId: string,
  ): Promise<FormShareRow> {
    const existing = await this.db
      .selectFrom('baseViewShares')
      .selectAll()
      .where('viewId', '=', viewId)
      .executeTakeFirst();
    if (existing) return existing as FormShareRow;

    try {
      const inserted = await this.db
        .insertInto('baseViewShares')
        .values({
          viewId,
          pageId: page.id,
          workspaceId: page.workspaceId,
          key: generateBaseViewShareKey(),
          access: 'none',
          creatorId: userId,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      return inserted as FormShareRow;
    } catch (err) {
      if ((err as { code?: string })?.code !== '23505') throw err;
      const raced = await this.db
        .selectFrom('baseViewShares')
        .selectAll()
        .where('viewId', '=', viewId)
        .executeTakeFirst();
      if (!raced) throw new NotFoundException('Form share not found');
      return raced as FormShareRow;
    }
  }

  private async toShareInfo(
    share: FormShareRow,
    page: Page,
  ): Promise<FormShareInfo> {
    return {
      viewId: share.viewId,
      access: share.access as FormAccess,
      key: share.key,
      publicSharingAllowed: await this.shareService.isSharingAllowed(
        page.workspaceId,
        page.spaceId,
      ),
    };
  }

  private async resolvePublic(
    key: string,
    user: User | null,
  ): Promise<PublicContext | PublicFormResponse> {
    const share = await this.db
      .selectFrom('baseViewShares')
      .selectAll()
      .where('key', '=', key)
      .executeTakeFirst();
    if (!share) throw new NotFoundException('Form not found');

    const page = await this.pageRepo.findById(share.pageId);
    if (
      !page ||
      page.deletedAt ||
      page.workspaceId !== share.workspaceId ||
      share.access === 'none'
    ) {
      return { status: 'closed' };
    }

    const view = await this.db
      .selectFrom('baseViews')
      .selectAll()
      .where('pageId', '=', page.id)
      .where('id', '=', share.viewId)
      .executeTakeFirst();
    if (!view || view.type !== 'form') {
      throw new NotFoundException('Form not found');
    }

    if (share.access === 'public') {
      const [allowed, restricted] = await Promise.all([
        this.shareService.isSharingAllowed(page.workspaceId, page.spaceId),
        this.pagePermissionRepo.hasRestrictedAncestor(page.id),
      ]);
      if (!allowed || restricted) return { status: 'closed' };
    }

    if (!user) {
      if (share.access === 'workspace') {
        const workspace = await this.workspaceRepo.findById(page.workspaceId);
        return {
          status: 'signInRequired',
          workspaceName: workspace?.name ?? 'this workspace',
        };
      }
      return { page, view, share: share as FormShareRow, member: false };
    }

    try {
      await this.pageAccessService.validateCanView(page, user);
    } catch {
      if (share.access !== 'public') return { status: 'closed' };
      return { page, view, share: share as FormShareRow, member: false };
    }
    return { page, view, share: share as FormShareRow, member: true };
  }

  private async buildForm(
    view: BaseView,
    properties: BaseProperty[],
    pageTitle: string | null,
    access: Exclude<FormAccess, 'none'>,
    includePersonFields: boolean,
  ): Promise<PublicForm> {
    const config = ((view.config as { form?: FormConfig })?.form ??
      {}) as FormConfig;
    const byId = new Map(properties.map((property) => [property.id, property]));
    const fields: PublicFormField[] = [];

    for (const fieldConfig of (config.fields ?? []).slice(0, 100)) {
      const property = byId.get(fieldConfig.propertyId);
      if (
        !property ||
        !FORM_FIELD_TYPES.has(property.type) ||
        property.pendingType ||
        property.pendingTypeOptions
      ) {
        continue;
      }
      const field = this.toPublicField(property, fieldConfig);
      if (field.type === 'person' && !includePersonFields) continue;
      fields.push(field);
    }

    return {
      title: config.title?.trim() || pageTitle?.trim() || null,
      description: config.description?.trim() || null,
      submitLabel: config.submitLabel?.trim() || null,
      successTitle: config.successTitle?.trim() || null,
      successMessage: config.successMessage?.trim() || null,
      allowResubmit: config.allowResubmit !== false,
      access,
      fields,
    };
  }

  private toPublicField(
    property: BaseProperty,
    config: {
      propertyId: string;
      label?: string;
      description?: string;
      required?: boolean;
    },
  ): PublicFormField {
    const type = property.type;
    const options = (property.typeOptions ?? {}) as Record<string, any>;
    const field: PublicFormField = {
      propertyId: config.propertyId,
      type,
      label: config.label?.trim() || property.name,
      description: config.description?.trim() || null,
      required: config.required === true,
      defaultValue: this.resolveDefault(property, options),
    };

    if (type === 'select' || type === 'multiSelect') {
      field.choices = this.orderedChoices(options);
    }
    if (type === 'number') {
      field.numberFormat = {
        format: options.format,
        precision: options.precision,
        currencyCode: options.currencyCode,
        currencySymbol: options.currencySymbol,
      };
    }
    if (type === 'person') {
      field.allowMultiple = options.allowMultiple === true;
    }
    if (type === 'date') {
      field.includeTime = dateKindOfProperty(type, options) === 'datetime';
      if (
        [
          'full',
          'medium',
          'monthDayYear',
          'dayMonthYear',
          'yearMonthDay',
          'relative',
        ].includes(options.dateFormat)
      ) {
        field.dateFormat = options.dateFormat;
      }
      if (options.timeFormat === '12h' || options.timeFormat === '24h') {
        field.timeFormat = options.timeFormat;
      }
    }
    return field;
  }

  private orderedChoices(options: Record<string, any>) {
    const choices = Array.isArray(options.choices) ? options.choices : [];
    const byId = new Map(choices.map((choice) => [String(choice.id), choice]));
    const ordered = new Map<
      string,
      { id: string; name: string; color: string }
    >();
    for (const id of Array.isArray(options.choiceOrder)
      ? options.choiceOrder
      : []) {
      const choice = byId.get(String(id));
      if (choice) {
        ordered.set(String(choice.id), {
          id: String(choice.id),
          name: String(choice.name ?? ''),
          color: String(choice.color ?? 'gray'),
        });
      }
    }
    for (const choice of choices) {
      const id = String(choice.id);
      if (!ordered.has(id)) {
        ordered.set(id, {
          id,
          name: String(choice.name ?? ''),
          color: String(choice.color ?? 'gray'),
        });
      }
    }
    return [...ordered.values()];
  }

  private resolveDefault(
    property: BaseProperty,
    options: Record<string, any>,
  ): unknown {
    if (property.type === 'date') return null;
    const value = options.defaultValue;
    if (property.type === 'checkbox') return value === true;
    if (value === undefined || value === null) return null;

    if (property.type === 'select' || property.type === 'multiSelect') {
      const ids = new Set(
        (Array.isArray(options.choices) ? options.choices : []).map((choice) =>
          String(choice.id),
        ),
      );
      if (property.type === 'multiSelect') {
        const live = (Array.isArray(value) ? value : [value]).filter(
          (id): id is string => typeof id === 'string' && ids.has(id),
        );
        return live.length ? live : null;
      }
      return typeof value === 'string' && ids.has(value) ? value : null;
    }
    if (property.type === 'number')
      return typeof value === 'number' ? value : null;
    if (property.type === 'person') {
      const ids = (Array.isArray(value) ? value : [value]).filter(
        (id): id is string => typeof id === 'string',
      );
      if (ids.length === 0) return null;
      return options.allowMultiple === true ? ids : ids[0];
    }
    return typeof value === 'string' && value.trim() ? value : null;
  }

  private async workspaceUsers(workspaceId: string) {
    const rows = await this.db
      .selectFrom('users')
      .select(['id', 'name', 'avatarUrl'])
      .where('workspaceId', '=', workspaceId)
      .where('deletedAt', 'is', null)
      .where('deactivatedAt', 'is', null)
      .orderBy('name')
      .limit(1000)
      .execute();
    return Object.fromEntries(
      rows.map((row) => [
        row.id,
        { id: row.id, name: row.name, avatarUrl: row.avatarUrl },
      ]),
    );
  }

  private async validateAnswers(
    form: PublicForm,
    answers: Record<string, unknown>,
    workspaceId: string,
  ): Promise<{
    fieldErrors: Record<string, string>;
    cells: Record<string, unknown>;
  }> {
    const fieldErrors: Record<string, string> = {};
    const cells: Record<string, unknown> = {};

    for (const field of form.fields) {
      const value = this.normalizeAnswer(field, answers[field.propertyId]);
      if (value === INVALID) {
        fieldErrors[field.propertyId] = 'invalid';
        continue;
      }
      if (
        value === undefined ||
        (field.type === 'checkbox' && value === false)
      ) {
        if (field.required) fieldErrors[field.propertyId] = 'required';
        continue;
      }
      if (!(await this.isValidAnswer(field, value, workspaceId))) {
        fieldErrors[field.propertyId] = 'invalid';
        continue;
      }
      cells[field.propertyId] = value;
    }

    return { fieldErrors, cells };
  }

  private normalizeAnswer(field: PublicFormField, raw: unknown): unknown {
    if (field.type === 'checkbox') return raw === true;
    if (raw === undefined || raw === null) return undefined;

    if (field.type === 'number') {
      if (typeof raw === 'number') {
        return Number.isFinite(raw) ? raw : INVALID;
      }
      if (typeof raw !== 'string') return INVALID;
      const trimmed = raw.trim();
      if (!trimmed) return undefined;
      const parsed = Number(trimmed);
      return Number.isFinite(parsed) ? parsed : INVALID;
    }

    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      return trimmed || undefined;
    }
    if (Array.isArray(raw)) return raw.length ? raw : undefined;
    return raw;
  }

  private async isValidAnswer(
    field: PublicFormField,
    value: unknown,
    workspaceId: string,
  ): Promise<boolean> {
    if (
      typeof value === 'string' &&
      value.length > (TEXT_MAX_LENGTH[field.type] ?? Infinity)
    ) {
      return false;
    }

    switch (field.type) {
      case 'text':
      case 'longText':
        return typeof value === 'string';
      case 'number':
        return typeof value === 'number';
      case 'select':
        return (
          typeof value === 'string' &&
          (field.choices ?? []).some((choice) => choice.id === value)
        );
      case 'multiSelect': {
        const ids = new Set((field.choices ?? []).map((choice) => choice.id));
        return (
          Array.isArray(value) &&
          value.length <= 100 &&
          value.every((id) => typeof id === 'string' && ids.has(id))
        );
      }
      case 'date': {
        const cell = normalizeDateCell(
          value,
          field.includeTime ? 'datetime' : 'date',
        );
        return (
          cell !== null &&
          cell !== INVALID_DATE &&
          (value as { end?: unknown }).end === undefined
        );
      }
      case 'url': {
        if (typeof value !== 'string') return false;
        try {
          const { protocol } = new URL(value);
          return protocol === 'http:' || protocol === 'https:';
        } catch {
          return false;
        }
      }
      case 'email':
        return typeof value === 'string' && EMAIL.test(value);
      case 'checkbox':
        return typeof value === 'boolean';
      case 'person': {
        const ids = field.allowMultiple
          ? Array.isArray(value)
            ? value
            : null
          : typeof value === 'string'
            ? [value]
            : null;
        if (!ids || ids.length === 0 || ids.length > 100) return false;
        if (!ids.every((id) => typeof id === 'string')) return false;
        const found = await this.db
          .selectFrom('users')
          .select('id')
          .where('id', 'in', ids as string[])
          .where('workspaceId', '=', workspaceId)
          .where('deletedAt', 'is', null)
          .where('deactivatedAt', 'is', null)
          .execute();
        return new Set(found.map((row) => row.id)).size === new Set(ids).size;
      }
      default:
        return false;
    }
  }
}
