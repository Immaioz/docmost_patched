import { BadRequestException, ConflictException } from '@nestjs/common';
import { TemplateService } from './template.service';

const VARIABLE_ID = '0195f9d2-7d3e-7b1a-9c3f-1a2b3c4d5e6f';
const content = {
  type: 'doc',
  content: [
    {
      type: 'paragraph',
      content: [
        {
          type: 'templateVariable',
          attrs: {
            id: VARIABLE_ID,
            name: 'Client',
            fieldType: 'text',
            options: [],
          },
        },
      ],
    },
  ],
};

function service() {
  return new (TemplateService as any)(
    {},
    {},
    {},
    {},
    {},
    {},
    {},
    {},
    {},
    {},
  ) as TemplateService;
}

describe('TemplateService variable filling', () => {
  const template = {
    id: 'template-id',
    content,
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
  } as any;

  it('replaces variables with the submitted values', () => {
    const result = (service() as any).resolveContent(template, {
      templateUpdatedAt: template.updatedAt.toISOString(),
      variableValues: { [VARIABLE_ID]: 'Acme' },
    });

    expect(result.content[0].content[0]).toEqual({
      type: 'text',
      text: 'Acme',
    });
  });

  it('rejects a stale revision when answers are sent', () => {
    expect(() =>
      (service() as any).resolveContent(template, {
        templateUpdatedAt: '2025-01-01T00:00:00.000Z',
        variableValues: { [VARIABLE_ID]: 'Acme' },
      }),
    ).toThrow(ConflictException);
  });

  it('rejects a missing answer', () => {
    expect(() =>
      (service() as any).resolveContent(template, {
        variableValues: {},
      }),
    ).toThrow(BadRequestException);
  });
});
