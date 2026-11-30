import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { jsonToText } from 'src/collaboration/collaboration.util';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { v7 as uuid7 } from 'uuid';
import { getTemplateVariables } from '@docmost/editor-ext';
import type {
  Page,
  Template,
  User,
  Workspace,
} from '@docmost/db/types/entity.types';
import { TemplateRepo } from '@docmost/db/repos/template/template.repo';
import { SpaceMemberRepo } from '@docmost/db/repos/space/space-member.repo';
import { PageRepo } from '@docmost/db/repos/page/page.repo';
import { PageService } from '../../page/services/page.service';
import { PageAccessService } from '../../page/page-access/page-access.service';
import { AttachmentRepo } from '@docmost/db/repos/attachment/attachment.repo';
import { AttachmentService } from '../../attachment/services/attachment.service';
import {
  getAttachmentIds,
  replaceAttachmentIds,
} from '../../../common/helpers/prosemirror/utils';
import { AuditEvent, AuditResource } from '../../../common/events/audit-events';
import {
  AUDIT_SERVICE,
  IAuditService,
} from '../../../integrations/audit/audit.service';
import { QueueJob, QueueName } from '../../../integrations/queue/constants';
import { TemplateAccessService } from './template-access.service';
import {
  ApplyTemplateDto,
  CreateTemplateDto,
  ListTemplatesDto,
  TemplateIdDto,
  UpdateTemplateDto,
  UseTemplateDto,
} from '../dto/template.dto';

const MAX_VARIABLE_LENGTH = 100_000;
const MAX_VARIABLE_REPEATS = 1000;

@Injectable()
export class TemplateService {
  constructor(
    private readonly templateRepo: TemplateRepo,
    private readonly spaceMemberRepo: SpaceMemberRepo,
    private readonly pageRepo: PageRepo,
    private readonly pageService: PageService,
    private readonly pageAccessService: PageAccessService,
    private readonly attachmentRepo: AttachmentRepo,
    private readonly attachmentService: AttachmentService,
    private readonly templateAccess: TemplateAccessService,
    @Inject(AUDIT_SERVICE) private readonly auditService: IAuditService,
    @InjectQueue(QueueName.ATTACHMENT_QUEUE)
    private readonly attachmentQueue: Queue,
  ) {}

  async list(dto: ListTemplatesDto, user: User, workspace: Workspace) {
    const accessibleSpaceIds = await this.spaceMemberRepo.getUserSpaceIds(
      user.id,
    );
    const templates = await this.templateRepo.findTemplates(
      workspace.id,
      accessibleSpaceIds,
      dto,
      { spaceId: dto.spaceId ?? undefined },
    );
    return {
      ...templates,
      items: await Promise.all(
        templates.items.map((template) =>
          this.withPermissions(template, user, workspace),
        ),
      ),
    };
  }

  async info(dto: TemplateIdDto, user: User, workspace: Workspace) {
    const template = await this.findById(dto.templateId, workspace, true);
    if (!(await this.templateAccess.canView(template, user))) {
      throw new NotFoundException('Template not found');
    }
    return this.withPermissions(template, user, workspace);
  }

  async create(dto: CreateTemplateDto, user: User, workspace: Workspace) {
    if (
      !(await this.templateAccess.canCreateInSpace(
        dto.spaceId,
        user,
        workspace,
      ))
    ) {
      throw new ForbiddenException(
        dto.spaceId
          ? 'You need edit access to this space to create templates.'
          : 'Only workspace admins can create global templates.',
      );
    }

    const { id } = await this.templateRepo.insertTemplate({
      title: dto.title.trim(),
      description: null,
      icon: null,
      spaceId: dto.spaceId ?? null,
      workspaceId: workspace.id,
      creatorId: user.id,
      lastUpdatedById: user.id,
      content: { type: 'doc', content: [] },
    });

    this.auditService.log({
      event: AuditEvent.TEMPLATE_CREATED,
      resourceType: AuditResource.TEMPLATE,
      resourceId: id,
      spaceId: dto.spaceId,
      changes: { after: { title: dto.title.trim() } },
    });

    return this.info({ templateId: id }, user, workspace);
  }

  async update(dto: UpdateTemplateDto, user: User, workspace: Workspace) {
    const template = await this.templateAccess.findEditableTemplate(
      dto.templateId,
      user,
      workspace,
    );

    if (
      dto.spaceId !== undefined &&
      dto.spaceId !== template.spaceId &&
      !(await this.templateAccess.canCreateInSpace(
        dto.spaceId ?? undefined,
        user,
        workspace,
      ))
    ) {
      throw new ForbiddenException();
    }

    const changes: Record<string, unknown> = {
      lastUpdatedById: user.id,
    };
    if (dto.title !== undefined) {
      const title = dto.title.trim();
      if (!title) throw new BadRequestException('Template title is required');
      changes.title = title;
    }
    if (dto.icon !== undefined) changes.icon = dto.icon;
    if (dto.spaceId !== undefined) changes.spaceId = dto.spaceId;
    if (dto.content !== undefined) {
      changes.content = dto.content;
      changes.textContent = this.textContent(dto.content);
    }

    await this.templateRepo.updateTemplate(
      changes,
      dto.templateId,
      workspace.id,
    );

    this.auditService.log({
      event: AuditEvent.TEMPLATE_UPDATED,
      resourceType: AuditResource.TEMPLATE,
      resourceId: dto.templateId,
      spaceId: template.spaceId ?? undefined,
      changes: { before: { title: template.title }, after: changes },
    });

    return this.info({ templateId: dto.templateId }, user, workspace);
  }

  async remove(dto: TemplateIdDto, user: User, workspace: Workspace) {
    const template = await this.templateAccess.findEditableTemplate(
      dto.templateId,
      user,
      workspace,
    );
    await this.templateRepo.deleteTemplate(dto.templateId, workspace.id);
    await this.attachmentQueue.add(QueueJob.DELETE_TEMPLATE_ATTACHMENTS, {
      templateId: dto.templateId,
    });

    this.auditService.log({
      event: AuditEvent.TEMPLATE_DELETED,
      resourceType: AuditResource.TEMPLATE,
      resourceId: dto.templateId,
      spaceId: template.spaceId ?? undefined,
      changes: { before: { title: template.title } },
    });
  }

  async apply(dto: ApplyTemplateDto, user: User, workspace: Workspace) {
    const template = await this.findById(dto.templateId, workspace, true);
    if (!(await this.templateAccess.canView(template, user))) {
      throw new NotFoundException('Template not found');
    }

    const page = await this.pageRepo.findById(dto.pageId);
    if (!page || page.workspaceId !== workspace.id) {
      throw new NotFoundException('Page not found');
    }
    await this.pageAccessService.validateCanEdit(page, user);

    const content = this.resolveContent(template, dto);
    const prepared = await this.prepareAttachments(template.id, content);
    await this.copyAttachments(
      prepared.attachments,
      prepared.idMap,
      page,
      user.id,
    );

    return {
      ...(await this.withPermissions(template, user, workspace)),
      content: prepared.content,
    };
  }

  async use(dto: UseTemplateDto, user: User, workspace: Workspace) {
    const template = await this.findById(dto.templateId, workspace, true);
    if (!(await this.templateAccess.canView(template, user))) {
      throw new NotFoundException('Template not found');
    }

    if (dto.parentPageId) {
      const parent = await this.pageRepo.findById(dto.parentPageId);
      if (!parent || parent.spaceId !== dto.spaceId || parent.deletedAt) {
        throw new NotFoundException('Parent page not found');
      }
      await this.pageAccessService.validateCanEdit(parent, user);
    } else {
      await this.pageAccessService.validateCanCreate(dto.spaceId, user);
    }

    const content = this.resolveContent(template, dto);
    const prepared = await this.prepareAttachments(template.id, content);

    const page = await this.pageService.create(user.id, workspace.id, {
      title: template.title ?? undefined,
      icon: template.icon ?? undefined,
      spaceId: dto.spaceId,
      parentPageId: dto.parentPageId,
      content: prepared.content,
      format: 'json',
    });
    await this.copyAttachments(
      prepared.attachments,
      prepared.idMap,
      page,
      user.id,
    );

    return page;
  }

  private async findById(
    templateId: string,
    workspace: Workspace,
    includeContent: boolean,
  ): Promise<Template> {
    const template = await this.templateRepo.findById(
      templateId,
      workspace.id,
      {
        includeContent,
      },
    );
    if (!template) throw new NotFoundException('Template not found');
    return template;
  }

  private async withPermissions(
    template: Template,
    user: User,
    workspace: Workspace,
  ): Promise<Template & { permissions: { canEdit: boolean } }> {
    return {
      ...template,
      permissions: {
        canEdit: await this.templateAccess.canEdit(template, user, workspace),
      },
    };
  }

  private textContent(content: Record<string, unknown>): string {
    return jsonToText(content as any);
  }

  private resolveContent(
    template: Template,
    dto: {
      templateUpdatedAt?: string;
      variableValues?: Record<string, string>;
    },
  ): any {
    const content = template.content;
    if (dto.variableValues === undefined) return content;

    if (
      dto.templateUpdatedAt &&
      new Date(dto.templateUpdatedAt).getTime() !==
        new Date(template.updatedAt).getTime()
    ) {
      throw new ConflictException(
        'Reopen the template to fill in its current variables.',
      );
    }

    let variables;
    try {
      variables = getTemplateVariables(content as any);
    } catch {
      throw new BadRequestException('Invalid template variable');
    }

    const values = dto.variableValues;
    for (const variable of variables) {
      const value = values[variable.id];
      if (typeof value !== 'string' || !value.trim()) {
        throw new BadRequestException(
          'Fill in a named field when using this template.',
        );
      }
      if (
        variable.fieldType === 'select' &&
        !variable.options.includes(value)
      ) {
        throw new BadRequestException(
          'The template has too many repeated choices.',
        );
      }
    }
    if (JSON.stringify(values).length > MAX_VARIABLE_LENGTH) {
      throw new BadRequestException(
        'The filled template is too large. Shorten the variable values and try again.',
      );
    }

    const counts = new Map<string, number>();
    return this.fillVariables(content, values, counts);
  }

  private fillVariables(
    content: any,
    values: Record<string, string>,
    counts: Map<string, number>,
  ): any {
    if (Array.isArray(content)) {
      return content.map((item) => this.fillVariables(item, values, counts));
    }
    if (!content || typeof content !== 'object') return content;

    if (
      content.type === 'templateVariable' &&
      typeof content.attrs?.id === 'string' &&
      Object.prototype.hasOwnProperty.call(values, content.attrs.id)
    ) {
      const id = content.attrs.id;
      const count = (counts.get(id) ?? 0) + 1;
      if (count > MAX_VARIABLE_REPEATS) {
        throw new BadRequestException(
          'The template has too many repeated choices.',
        );
      }
      counts.set(id, count);
      return {
        type: 'text',
        text: values[id],
        ...(content.marks ? { marks: content.marks } : {}),
      };
    }

    const node = { ...content };
    if (Array.isArray(node.content)) {
      node.content = this.fillVariables(node.content, values, counts);
    }
    return node;
  }

  private async prepareAttachments(templateId: string, content: any) {
    const ids = getAttachmentIds(content);
    if (ids.length === 0) {
      return { content, idMap: new Map<string, string>(), attachments: [] };
    }

    const idMap = new Map(ids.map((id) => [id, uuid7()]));
    const attachments = (
      await this.attachmentRepo.findByTemplateId(templateId)
    ).filter((attachment) => idMap.has(attachment.id));
    return {
      content: replaceAttachmentIds(content, idMap),
      idMap,
      attachments,
    };
  }

  private async copyAttachments(
    attachments: Awaited<ReturnType<AttachmentRepo['findByTemplateId']>>,
    idMap: Map<string, string>,
    page: { id: string; spaceId: string },
    userId: string,
  ): Promise<void> {
    if (idMap.size === 0) return;
    await this.attachmentService.copyAttachmentsToPage(
      attachments,
      idMap,
      page,
      userId,
    );
  }
}
