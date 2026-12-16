import { describe, expect, it } from 'vitest';

import { SchemaTransform } from '../src/schema/schema-transform';

describe('SchemaTransform nested collection fields', () => {
  it('rejects an empty authoring group before flattening can lose its scope', () => {
    expect(() =>
      new SchemaTransform().transform({
        version: '1.0',
        fields: { '': { type: 'object', fields: { amount: { type: 'number' } } } },
      }),
    ).toThrow(/keys cannot be empty/);
  });

  it('reports the disallowed characters in an authoring key', () => {
    expect(() =>
      new SchemaTransform().transform({
        version: '1.0',
        fields: { 'a.b': { type: 'text' } },
      }),
    ).toThrow(/Keys cannot contain "\.", "\[", or "\]"$/);
  });

  it('flattens nested objects inside collection item schemas', () => {
    const result = new SchemaTransform().transform({
      version: '1.0',
      fields: {
        items: {
          type: 'collection',
          collection: {
            itemSchema: {
              version: '1.0',
              fields: {
                meta: {
                  type: 'object',
                  fields: {
                    sku: { type: 'text' },
                  },
                },
              },
            },
          },
        },
      },
    });

    expect(result.coreSchema['items']?.collection?.itemSchema).toHaveProperty('meta.sku');
  });

  it('flattens nested objects at the root to dotted paths', () => {
    const result = new SchemaTransform().transform({
      version: '1.0',
      fields: {
        customer: {
          type: 'object',
          fields: {
            name: { type: 'text' },
            address: {
              type: 'object',
              fields: {
                city: { type: 'text' },
              },
            },
          },
        },
      },
    });

    expect(Object.keys(result.coreSchema)).toEqual(['customer.name', 'customer.address.city']);
  });
});
