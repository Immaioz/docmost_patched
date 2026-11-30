import { BaseFormService } from './base-form.service';

function service() {
  const rows = [{ id: 'user-1' }];
  const query: any = {
    select: () => query,
    where: () => query,
    execute: async () => rows,
  };
  const db = { selectFrom: jest.fn(() => query) } as any;
  return new (BaseFormService as any)(
    db,
    {},
    {},
    {},
    {},
    {},
    {},
    {},
    {},
    {},
  ) as BaseFormService;
}

describe('BaseFormService answer validation', () => {
  const fields = [
    {
      propertyId: 'name',
      type: 'text',
      label: 'Name',
      description: null,
      required: true,
      defaultValue: null,
    },
    {
      propertyId: 'email',
      type: 'email',
      label: 'Email',
      description: null,
      required: true,
      defaultValue: null,
    },
    {
      propertyId: 'count',
      type: 'number',
      label: 'Count',
      description: null,
      required: false,
      defaultValue: null,
    },
    {
      propertyId: 'choice',
      type: 'select',
      label: 'Choice',
      description: null,
      required: false,
      defaultValue: null,
      choices: [{ id: 'a', name: 'A', color: 'gray' }],
    },
    {
      propertyId: 'owner',
      type: 'person',
      label: 'Owner',
      description: null,
      required: false,
      defaultValue: null,
      allowMultiple: false,
    },
  ];

  it('normalizes valid answers and reports invalid ones per field', async () => {
    const result = await (service() as any).validateAnswers(
      { fields },
      {
        name: ' Ada ',
        email: 'not-an-email',
        count: '42',
        choice: 'a',
        owner: 'user-1',
      },
      'workspace-id',
    );

    expect(result.fieldErrors).toEqual({ email: 'invalid' });
    expect(result.cells).toEqual({
      name: 'Ada',
      count: 42,
      choice: 'a',
      owner: 'user-1',
    });
  });

  it('requires required answers to be filled', async () => {
    const result = await (service() as any).validateAnswers(
      { fields },
      { email: 'ada@example.com' },
      'workspace-id',
    );

    expect(result.fieldErrors).toEqual({ name: 'required' });
  });
});
