import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Template, User, Workspace } from '@docmost/db/types/entity.types';
import { TemplateRepo } from '@docmost/db/repos/template/template.repo';
import { SpaceMemberRepo } from '@docmost/db/repos/space/space-member.repo';
import WorkspaceAbilityFactory from '../../casl/abilities/workspace-ability.factory';
import SpaceAbilityFactory from '../../casl/abilities/space-ability.factory';
import {
  WorkspaceCaslAction,
  WorkspaceCaslSubject,
} from '../../casl/interfaces/workspace-ability.type';
import {
  SpaceCaslAction,
  SpaceCaslSubject,
} from '../../casl/interfaces/space-ability.type';

@Injectable()
export class TemplateAccessService {
  constructor(
    private readonly templateRepo: TemplateRepo,
    private readonly spaceMemberRepo: SpaceMemberRepo,
    private readonly workspaceAbility: WorkspaceAbilityFactory,
    private readonly spaceAbility: SpaceAbilityFactory,
  ) {}

  isWorkspaceAdmin(user: User, workspace: Workspace): boolean {
    return this.workspaceAbility
      .createForUser(user, workspace)
      .can(WorkspaceCaslAction.Manage, WorkspaceCaslSubject.Settings);
  }

  private membersCanCreate(workspace: Workspace): boolean {
    const settings = workspace.settings as {
      templates?: { allowMemberTemplates?: boolean };
    } | null;
    return settings?.templates?.allowMemberTemplates === true;
  }

  async canCreateInSpace(
    spaceId: string | undefined,
    user: User,
    workspace: Workspace,
  ): Promise<boolean> {
    if (!spaceId) return this.isWorkspaceAdmin(user, workspace);
    if (this.isWorkspaceAdmin(user, workspace)) return true;
    if (!this.membersCanCreate(workspace)) return false;
    try {
      const ability = await this.spaceAbility.createForUser(user, spaceId);
      return ability.can(SpaceCaslAction.Create, SpaceCaslSubject.Page);
    } catch {
      return false;
    }
  }

  async canView(template: Template, user: User): Promise<boolean> {
    if (!template.spaceId) return true;
    const roles = await this.spaceMemberRepo.getUserSpaceRoles(
      user.id,
      template.spaceId,
    );
    return Boolean(roles?.length);
  }

  async canEdit(
    template: Template,
    user: User,
    workspace: Workspace,
  ): Promise<boolean> {
    if (this.isWorkspaceAdmin(user, workspace)) return true;
    if (!template.spaceId || !this.membersCanCreate(workspace)) return false;
    try {
      const ability = await this.spaceAbility.createForUser(
        user,
        template.spaceId,
      );
      return ability.can(SpaceCaslAction.Edit, SpaceCaslSubject.Page);
    } catch {
      return false;
    }
  }

  async findEditableTemplate(
    templateId: string,
    user: User,
    workspace: Workspace,
  ): Promise<Template> {
    const template = await this.templateRepo.findById(templateId, workspace.id);
    if (!template) throw new NotFoundException('Template not found');
    if (!(await this.canEdit(template, user, workspace))) {
      throw new ForbiddenException();
    }
    return template;
  }
}
