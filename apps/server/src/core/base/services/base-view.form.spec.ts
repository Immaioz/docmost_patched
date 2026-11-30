import { ConflictException } from '@nestjs/common';
import { BaseViewService } from './base-view.service';

describe('BaseViewService form config edits', () => {
  it('rejects an edit made against an older form', async () => {
    const existing = {
      id: 'view-id',
      pageId: 'page-id',
      type: 'form',
      config: { form: { title: 'Current' } },
    };
    const query: any = {
      selectAll: () => query,
      where: () => query,
      executeTakeFirst: async () => existing,
    };
    const db = {
      selectFrom: jest.fn(() => query),
      updateTable: jest.fn(),
    } as any;
    const baseService = {
      requireBasePage: async () => ({ id: 'page-id' }),
    } as any;
    const pageAccessService = { validateCanEdit: async () => undefined } as any;
    const baseWs = { emit: jest.fn() } as any;
    const viewService = new (BaseViewService as any)(
      db,
      baseService,
      pageAccessService,
      baseWs,
    ) as BaseViewService;

    await expect(
      viewService.update(
        {
          pageId: 'page-id',
          viewId: 'view-id',
          config: { form: { title: 'New' } },
          expectedForm: { title: 'Stale' },
        } as any,
        {} as any,
      ),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(db.updateTable).not.toHaveBeenCalled();
  });
});
