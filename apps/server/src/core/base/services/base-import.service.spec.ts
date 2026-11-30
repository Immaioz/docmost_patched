import { parseImportSpec } from './base-import.service';

describe('parseImportSpec', () => {
  it('accepts the client import spec', () => {
    const spec = parseImportSpec({
      fileName: 'people.csv',
      rowCount: 2,
      skippedValues: 1,
      columns: [
        { propertyId: 'existing-id' },
        { name: 'Team', type: 'select', typeOptions: { choices: [] } },
      ],
    });

    expect(spec.rowCount).toBe(2);
    expect(spec.columns).toHaveLength(2);
  });

  it('rejects duplicate targets and unsupported types', () => {
    expect(() =>
      parseImportSpec({
        fileName: 'people.csv',
        rowCount: 1,
        skippedValues: 0,
        columns: [{ propertyId: 'same' }, { propertyId: 'same' }],
      }),
    ).toThrow();

    expect(() =>
      parseImportSpec({
        fileName: 'people.csv',
        rowCount: 1,
        skippedValues: 0,
        columns: [{ name: 'Formula', type: 'formula' }],
      }),
    ).toThrow();
  });
});
