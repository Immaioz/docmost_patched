import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { AttachmentController } from './attachment.controller';
import { TemplateAccessService } from '../template/services/template-access.service';

const USER = { id: 'user-id' } as any;
const WORKSPACE = { id: 'workspace-id', settings: {} } as any;

function controllerWith(access: TemplateAccessService): AttachmentController {
  return new (AttachmentController as any)(
    ...Array(13).fill({}),
    { get: () => access },
    {},
  );
}

function accessService(template: any, workspaceAdmin: boolean) {
  return new TemplateAccessService(
    { findById: async () => template } as any,
    { getUserSpaceRoles: async () => [] } as any,
    {
      createForUser: () => ({ can: () => workspaceAdmin }),
    } as any,
    { createForUser: async () => ({ can: () => false }) } as any,
  );
}

describe('AttachmentController template upload access', () => {
  it('answers 404 for an unknown template', async () => {
    const controller = controllerWith(accessService(undefined, true));

    await expect(
      controller['findEditableTemplate']('template-id', USER, WORKSPACE),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('answers 403 when the user cannot edit the template', async () => {
    const controller = controllerWith(
      accessService({ id: 'template-id', spaceId: null }, false),
    );

    await expect(
      controller['findEditableTemplate']('template-id', USER, WORKSPACE),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('returns the template for a workspace admin', async () => {
    const template = { id: 'template-id', spaceId: null };
    const controller = controllerWith(accessService(template, true));

    await expect(
      controller['findEditableTemplate']('template-id', USER, WORKSPACE),
    ).resolves.toBe(template);
  });
});
