import { describe, expect, it } from 'vitest';

import {
  type AuthoringSchema,
  ErrorCode,
  lintSchema,
  SchemaTransform,
  WtEngine,
  WtProtocolError,
  type WtSchema,
} from '../src';

describe('SchemaTransform nested collection fields', () => {
  it('rejects missing and malformed validations before cloning them', () => {
    const sparse: unknown[] = [];
    sparse.length = 1;
    for (const validations of [[null], [undefined], [0], ['rule'], [[]], sparse]) {
      const fields = { x: { type: 'text', validations } };
      expect(() => new SchemaTransform().transform({ version: '1', fields } as AuthoringSchema)).toThrow(
        expect.objectContaining({ code: ErrorCode.CompileInvalidMetadata }),
      );
    }
  });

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

  it('identifies dense arrays by own indices even when they have metadata', () => {
    const list = Array.from({ length: 1025 }, () => 1);
    Object.defineProperty(list, '0', { value: 2, enumerable: false });
    Object.defineProperty(list, Symbol('annotation'), { value: true });
    Object.assign(list, { note: 'prices' });
    const schema = { version: '1', fields: { prices: { type: 'custom', value: list } } };
    const engine = new WtEngine();
    engine.compile(schema);
    expect(engine.exportState().values.prices).toEqual([2, ...list.slice(1)]);
    engine.destroy();
    Reflect.deleteProperty(list, '2');
    expect(() => new SchemaTransform().transform(schema)).toThrow(/Sparse/);
  });

  it('reports deep schema nesting through diagnostics before exhausting the native stack', () => {
    let flat: WtSchema = { leaf: { value: 1 } };
    let rich: AuthoringSchema = { version: '1', fields: { leaf: { type: 'number', value: 1 } } };
    for (let depth = 0; depth < 5000; depth++) {
      flat = { rows: { collection: { itemSchema: flat } } };
      rich = { version: '1', fields: { rows: { type: 'collection', collection: { itemSchema: rich } } } };
    }
    expect(
      lintSchema(flat).issues.some((issue) => issue.severity === 'error' && issue.message.includes('nesting depth')),
    ).toBe(true);
    const engine = new WtEngine();
    engine.compile({ note: { value: 'preserved' } });
    for (const schema of [flat, rich]) {
      expect(() => engine.compile(schema)).toThrowError(
        expect.objectContaining({ code: ErrorCode.CompileInvalidMetadata }),
      );
      expect(engine.exportState().values.note).toBe('preserved');
    }
    expect(() => new SchemaTransform().transform(rich)).toThrow(WtProtocolError);
    engine.destroy();
  });
});
