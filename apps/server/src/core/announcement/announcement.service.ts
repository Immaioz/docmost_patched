import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectKysely } from 'nestjs-kysely';
import { sql } from 'kysely';
import { KyselyDB, KyselyTransaction } from '@docmost/db/types/kysely.types';
import {
  dbOrTx,
  executeTx,
} from '@docmost/db/utils';
import { executeWithCursorPagination } from '@docmost/db/pagination/cursor-pagination';
import type {
  Announcement,
  User,
  Workspace,
} from '@docmost/db/types/entity.types';
import WorkspaceAbilityFactory from '../casl/abilities/workspace-ability.factory';
import {
  WorkspaceCaslAction,
  WorkspaceCaslSubject,
} from '../casl/interfaces/workspace-ability.type';
import { AuditEvent, AuditResource } from '../../common/events/audit-events';
import {
  AUDIT_SERVICE,
  IAuditService,
} from '../../integrations/audit/audit.service';
import {
  CreateAnnouncementDto,
  ListAnnouncementsDto,
  UpdateAnnouncementDto,
} from './dto/announcement.dto';

type Banner = Pick<
  Announcement,
  | 'id'
  | 'type'
  | 'color'
  | 'content'
  | 'isDismissible'
  | 'startsAt'
  | 'endsAt'
>;

type Overlap = Pick<Announcement, 'id' | 'title' | 'startsAt' | 'endsAt'>;

const iso = (value: Date | string) => new Date(value).toISOString();

function plainText(content: unknown): string {
  const doc = content as {
    content?: Array<{ content?: Array<{ text?: unknown }> }>;
  };
  return (doc?.content ?? [])
    .flatMap((paragraph) => paragraph.content ?? [])
    .map((node) => (typeof node.text === 'string' ? node.text : ''))
    .join('');
}

function mapBanner(row: Banner) {
  return {
    id: row.id,
    type: row.type,
    color: row.color,
    content: row.content,
    isDismissible: row.isDismissible,
    startsAt: iso(row.startsAt),
    endsAt: row.endsAt ? iso(row.endsAt) : null,
  };
}

function mapAnnouncement(row: Announcement) {
  const archived = !!row.archivedAt;
  const scheduled = !archived && new Date(row.startsAt).getTime() > Date.now();
  return {
    ...mapBanner(row),
    title: row.title,
    audience: row.audience,
    archivedAt: row.archivedAt ? iso(row.archivedAt) : null,
    status: archived ? 'archived' : scheduled ? 'scheduled' : 'active',
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

@Injectable()
export class AnnouncementService {
  constructor(
    @InjectKysely() private readonly db: KyselyDB,
    private readonly workspaceAbility: WorkspaceAbilityFactory,
    @Inject(AUDIT_SERVICE) private readonly auditService: IAuditService,
  ) {}

  private assertAdmin(user: User, workspace: Workspace) {
    const ability = this.workspaceAbility.createForUser(user, workspace);
    if (
      ability.cannot(
        WorkspaceCaslAction.Manage,
        WorkspaceCaslSubject.Settings,
      )
    ) {
      throw new ForbiddenException();
    }
  }

  private async findById(
    workspaceId: string,
    announcementId: string,
    db: KyselyDB | KyselyTransaction = this.db,
  ): Promise<Announcement> {
    const row = await db
      .selectFrom('announcements')
      .selectAll()
      .where('id', '=', announcementId)
      .where('workspaceId', '=', workspaceId)
      .executeTakeFirst();
    if (!row) throw new NotFoundException('Announcement not found');
    return row;
  }

  private normalize(
    dto: CreateAnnouncementDto,
    existing?: Announcement,
  ): { title: string; text: string; startsAt: Date; endsAt: Date | null } {
    const title = dto.title?.trim();
    if (!title || title.length > 100) {
      throw new BadRequestException('Invalid announcement title');
    }

    if (!dto.content || typeof dto.content !== 'object') {
      throw new BadRequestException('Announcement content is required');
    }
    const text = plainText(dto.content);
    if (!text.trim() || text.length > 500) {
      throw new BadRequestException('Invalid announcement message');
    }

    const startsAt = dto.startsAt ? new Date(dto.startsAt) : new Date();
    const endsAt = dto.endsAt ? new Date(dto.endsAt) : null;
    if (
      Number.isNaN(startsAt.getTime()) ||
      (endsAt && Number.isNaN(endsAt.getTime()))
    ) {
      throw new BadRequestException('Invalid announcement date');
    }
    if (endsAt && endsAt <= startsAt) {
      throw new BadRequestException('End time must be after the start time');
    }
    // A stored end may already have passed; do not block edits that keep it.
    const endUnchanged =
      existing?.endsAt &&
      endsAt &&
      iso(existing.endsAt) === iso(endsAt);
    if (endsAt && endsAt <= new Date() && !endUnchanged) {
      throw new BadRequestException('End time must be in the future');
    }

    return { title, text, startsAt, endsAt };
  }

  private async findOverlaps(
    workspaceId: string,
    startsAt: Date,
    endsAt: Date | null,
    db: KyselyDB | KyselyTransaction,
    excludeId?: string,
  ): Promise<Overlap[]> {
    let query = db
      .selectFrom('announcements')
      .select(['id', 'title', 'startsAt', 'endsAt'])
      .where('workspaceId', '=', workspaceId)
      .where('archivedAt', 'is', null)
      .where(
        'startsAt',
        '<',
        endsAt ?? sql<Date>`'infinity'::timestamptz`,
      )
      .where((eb) =>
        eb.or([
          eb('endsAt', 'is', null),
          eb('endsAt', '>', startsAt),
        ]),
      );
    if (excludeId) query = query.where('id', '!=', excludeId);
    return query.orderBy('startsAt', 'asc').execute();
  }

  private async handleOverlaps(
    trx: KyselyTransaction,
    workspaceId: string,
    startsAt: Date,
    endsAt: Date | null,
    replace: boolean | undefined,
    excludeId?: string,
  ) {
    const overlaps = await this.findOverlaps(
      workspaceId,
      startsAt,
      endsAt,
      trx,
      excludeId,
    );
    if (overlaps.length === 0) return;

    if (replace) {
      // Earlier announcements stop when this one starts; later ones take over
      // naturally because the client shows the most recently started banner.
      for (const overlap of overlaps) {
        if (new Date(overlap.startsAt).getTime() < startsAt.getTime()) {
          await trx
            .updateTable('announcements')
            .set({ endsAt: startsAt, updatedAt: new Date() })
            .where('id', '=', overlap.id)
            .execute();
        }
      }
      return;
    }

    const takeover = (row: Overlap) => ({
      id: row.id,
      title: row.title,
      at: iso(row.startsAt),
    });
    throw new ConflictException({
      message: 'This replaces another announcement',
      replaces: overlaps
        .filter((row) => new Date(row.startsAt).getTime() < startsAt.getTime())
        .map(takeover),
      replacedBy: overlaps
        .filter((row) => new Date(row.startsAt).getTime() >= startsAt.getTime())
        .map(takeover),
    });
  }

  async list(dto: ListAnnouncementsDto, user: User, workspace: Workspace) {
    this.assertAdmin(user, workspace);

    let query = this.db
      .selectFrom('announcements')
      .selectAll()
      .where('workspaceId', '=', workspace.id);

    if (dto.status === 'active') {
      query = query.where('archivedAt', 'is', null);
    } else if (dto.status === 'archived') {
      query = query.where('archivedAt', 'is not', null);
    }

    if (dto.query?.trim()) {
      const pattern = `%${dto.query.trim().replace(/[\\%_]/g, '\\$&')}%`;
      query = query.where((eb) =>
        eb.or([
          eb('title', 'ilike', pattern),
          eb('textContent', 'ilike', pattern),
        ]),
      );
    }

    const result = await executeWithCursorPagination(query, {
      perPage: dto.limit,
      cursor: dto.cursor,
      beforeCursor: dto.beforeCursor,
      fields: [{ expression: 'id', direction: 'desc' }],
      parseCursor: (cursor) => ({ id: cursor.id }),
    });
    return { ...result, items: result.items.map(mapAnnouncement) };
  }

  async visible(workspace: Workspace, publicOnly: boolean) {
    const now = new Date();
    let query = this.db
      .selectFrom('announcements')
      .select([
        'id',
        'type',
        'color',
        'content',
        'isDismissible',
        'startsAt',
        'endsAt',
      ])
      .where('workspaceId', '=', workspace.id)
      .where('archivedAt', 'is', null)
      .where('startsAt', '<=', now)
      .where((eb) =>
        eb.or([eb('endsAt', 'is', null), eb('endsAt', '>', now)]),
      );
    if (publicOnly) {
      query = query.where('audience', '=', 'everyone');
    }
    const rows = await query.orderBy('startsAt', 'desc').execute();

    return { now: now.toISOString(), items: rows.map(mapBanner) };
  }

  async create(dto: CreateAnnouncementDto, user: User, workspace: Workspace) {
    this.assertAdmin(user, workspace);
    const { title, text, startsAt, endsAt } = this.normalize(dto);

    const row = await executeTx(this.db, async (trx) => {
      await this.handleOverlaps(
        trx,
        workspace.id,
        startsAt,
        endsAt,
        dto.replace,
      );
      return trx
        .insertInto('announcements')
        .values({
          workspaceId: workspace.id,
          title,
          type: dto.type,
          color: dto.color,
          content: sql`${JSON.stringify(dto.content)}::text::jsonb` as any,
          textContent: text,
          isDismissible: dto.isDismissible,
          audience: dto.audience ?? 'members',
          startsAt,
          endsAt,
          creatorId: user.id,
          lastUpdatedById: user.id,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    });

    this.auditService.log({
      event: AuditEvent.ANNOUNCEMENT_CREATED,
      resourceType: AuditResource.ANNOUNCEMENT,
      resourceId: row.id,
      changes: { after: { title: row.title } },
    });
    return mapAnnouncement(row);
  }

  async update(dto: UpdateAnnouncementDto, user: User, workspace: Workspace) {
    this.assertAdmin(user, workspace);
    const existing = await this.findById(
      workspace.id,
      dto.announcementId,
    );
    const { title, text, startsAt, endsAt } = this.normalize(dto, existing);

    const row = await executeTx(this.db, async (trx) => {
      await this.handleOverlaps(
        trx,
        workspace.id,
        startsAt,
        endsAt,
        dto.replace,
        existing.id,
      );
      return trx
        .updateTable('announcements')
        .set({
          title,
          type: dto.type,
          color: dto.color,
          content: sql`${JSON.stringify(dto.content)}::text::jsonb` as any,
          textContent: text,
          isDismissible: dto.isDismissible,
          audience: dto.audience ?? 'members',
          startsAt,
          endsAt,
          lastUpdatedById: user.id,
          updatedAt: new Date(),
        })
        .where('id', '=', existing.id)
        .where('workspaceId', '=', workspace.id)
        .returningAll()
        .executeTakeFirstOrThrow();
    });

    this.auditService.log({
      event: AuditEvent.ANNOUNCEMENT_UPDATED,
      resourceType: AuditResource.ANNOUNCEMENT,
      resourceId: row.id,
      changes: {
        before: { title: existing.title },
        after: { title: row.title },
      },
    });
    return mapAnnouncement(row);
  }

  async archive(
    announcementId: string,
    user: User,
    workspace: Workspace,
  ) {
    this.assertAdmin(user, workspace);
    const existing = await this.findById(workspace.id, announcementId);
    const row = await this.db
      .updateTable('announcements')
      .set({
        archivedAt: new Date(),
        lastUpdatedById: user.id,
        updatedAt: new Date(),
      })
      .where('id', '=', existing.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    this.auditService.log({
      event: AuditEvent.ANNOUNCEMENT_ARCHIVED,
      resourceType: AuditResource.ANNOUNCEMENT,
      resourceId: row.id,
    });
    return mapAnnouncement(row);
  }

  async unarchive(
    announcementId: string,
    user: User,
    workspace: Workspace,
  ) {
    this.assertAdmin(user, workspace);
    const existing = await this.findById(workspace.id, announcementId);
    if (existing.endsAt && new Date(existing.endsAt) <= new Date()) {
      throw new BadRequestException('Announcement has already ended');
    }

    const overlaps = await this.findOverlaps(
      workspace.id,
      new Date(existing.startsAt),
      existing.endsAt ? new Date(existing.endsAt) : null,
      this.db,
      existing.id,
    );
    if (overlaps.length > 0) {
      throw new ConflictException({
        message: 'Only one announcement can show at a time',
        conflict: {
          from: iso(existing.startsAt),
          to: existing.endsAt ? iso(existing.endsAt) : null,
          announcements: overlaps.map((row) => ({
            id: row.id,
            title: row.title,
          })),
        },
      });
    }

    const row = await this.db
      .updateTable('announcements')
      .set({
        archivedAt: null,
        lastUpdatedById: user.id,
        updatedAt: new Date(),
      })
      .where('id', '=', existing.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    this.auditService.log({
      event: AuditEvent.ANNOUNCEMENT_UNARCHIVED,
      resourceType: AuditResource.ANNOUNCEMENT,
      resourceId: row.id,
    });
    return mapAnnouncement(row);
  }

  async remove(announcementId: string, user: User, workspace: Workspace) {
    this.assertAdmin(user, workspace);
    const existing = await this.findById(workspace.id, announcementId);
    await this.db
      .deleteFrom('announcements')
      .where('id', '=', existing.id)
      .where('workspaceId', '=', workspace.id)
      .execute();

    this.auditService.log({
      event: AuditEvent.ANNOUNCEMENT_DELETED,
      resourceType: AuditResource.ANNOUNCEMENT,
      resourceId: existing.id,
    });
  }
}
