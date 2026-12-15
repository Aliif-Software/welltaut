import { HiddenValueBehavior, PrecisionMode } from '@welltaut/core';
import { describe, it, expect } from 'vitest';

import {
  SchemaTransform,
  NgWtSchema,
  createCanonicalPath,
  parseCanonicalPath,
} from '../src/schema-transform';

describe('SchemaTransform', () => {
  const transform = new SchemaTransform();

  describe('basic transformation', () => {
    it('should transform simple field', () => {
      const authoring: NgWtSchema = {
        version: '1.0',
        fields: {
          Price: { type: 'number', value: 100 },
        },
      };

      const result = transform.transform(authoring);

      expect(result.coreSchema).toEqual({
        Price: { value: 100, numericInput: true },
      });
      expect(result.pathMaps.toCanonical.get('Price')).toBe('Price');
      expect(result.pathMaps.toAuthoring.get('Price')).toBe('Price');
    });

    it('should strip UI metadata from core schema', () => {
      const authoring: NgWtSchema = {
        version: '1.0',
        fields: {
          Price: {
            type: 'number',
            value: 100,
            ui: { label: 'Price', placeholder: 'Enter price' },
            validations: [{ rule: 'Price > 0', message: 'Must be positive' }],
          },
        },
      };

      const result = transform.transform(authoring);

      // Core should not have UI metadata but should keep validations
      expect(result.coreSchema.Price).toEqual({
        value: 100,
        numericInput: true,
        validations: [{ rule: 'Price > 0', message: 'Must be positive' }],
      });

      // UI schema should be preserved
      expect(result.uiSchema.fields.Price?.ui).toBeDefined();
    });

    it('should transform multiple fields', () => {
      const authoring: NgWtSchema = {
        version: '1.0',
        fields: {
          Price: { type: 'number', value: 100 },
          Tax: { type: 'number', value: 0.1 },
          Total: { type: 'number', rule: 'Price * Tax' },
        },
      };

      const result = transform.transform(authoring);

      expect(Object.keys(result.coreSchema)).toHaveLength(3);
      expect(result.coreSchema.Total?.rule).toBe('Price * Tax');
    });

    it('should preserve precision in core schema', () => {
      const authoring: NgWtSchema = {
        version: '1.0',
        fields: {
          Price: { type: 'number', value: 100, precision: 'DECIMAL' },
        },
      };

      const result = transform.transform(authoring);

      expect(result.coreSchema.Price?.precision).toBe(PrecisionMode.Decimal);
    });
  });

  describe('nested fields', () => {
    it('should preserve visibility rules on core schema', () => {
      const authoring: NgWtSchema = {
        version: '1.0',
        fields: {
          subtotal: { type: 'number', value: 500 },
          discountRate: {
            type: 'number',
            value: 0,
            visibility: { onHide: HiddenValueBehavior.Preserve, rule: 'subtotal > 1000' },
          },
        },
      };

      const result = transform.transform(authoring);
      expect(result.coreSchema.discountRate).toEqual({
        value: 0,
        numericInput: true,
        visibility: { onHide: HiddenValueBehavior.Preserve, rule: 'subtotal > 1000' },
      });
    });

    it('should resolve named collection schema references in both coreSchema and uiSchema without mutating input', () => {
      const lineItem: NgWtSchema = {
        version: '1.0',
        fields: {
          qty: { type: 'number', value: 1, ui: { label: 'Quantity' } },
          price: { type: 'number', value: 0, ui: { label: 'Unit Price' } },
        },
      };
      const withRegistry = new SchemaTransform({
        schemaRegistry: { LineItem: lineItem },
      });

      const authoring: NgWtSchema = {
        version: '1.0',
        fields: {
          items: {
            type: 'collection',
            collection: { itemSchema: 'LineItem' },
          },
          nestedGroup: {
            type: 'object',
            fields: {
              subItems: {
                type: 'collection',
                collection: { itemSchema: 'LineItem' },
              },
            },
          },
        },
      };

      const result = withRegistry.transform(authoring);
      expect(result.coreSchema.items?.collection?.itemSchema).toEqual({
        qty: { value: 1, numericInput: true },
        price: { value: 0, numericInput: true },
      });
      expect(result.coreSchema['nestedGroup.subItems']?.collection?.itemSchema).toEqual({
        qty: { value: 1, numericInput: true },
        price: { value: 0, numericInput: true },
      });

      // uiSchema must have resolved NgWtSchema objects, not raw strings
      expect(typeof result.uiSchema.fields.items?.collection?.itemSchema).toBe('object');
      expect(result.uiSchema.fields.items?.collection?.itemSchema).toEqual(lineItem);
      expect(
        typeof result.uiSchema.fields.nestedGroup?.fields?.subItems?.collection?.itemSchema,
      ).toBe('object');

      // Caller's authoring object must not be mutated
      expect(authoring.fields.items?.collection?.itemSchema).toBe('LineItem');
      expect(authoring.fields.nestedGroup?.fields?.subItems?.collection?.itemSchema).toBe(
        'LineItem',
      );
    });

    it('should throw when a named collection schema reference is not in registry', () => {
      const authoring: NgWtSchema = {
        version: '1.0',
        fields: {
          items: {
            type: 'collection',
            collection: { itemSchema: 'MissingSchema' },
          },
        },
      };

      expect(() => transform.transform(authoring)).toThrow(
        'Unknown collection schema reference "MissingSchema"',
      );
    });

    it('should transform nested object structure', () => {
      const authoring: NgWtSchema = {
        version: '1.0',
        fields: {
          Address: {
            type: 'object',
            fields: {
              City: { type: 'text', value: 'NYC' },
              Zip: { type: 'text', value: '10001' },
            },
          },
        },
      };

      const result = transform.transform(authoring);

      expect(result.coreSchema['Address.City']).toEqual({ value: 'NYC' });
      expect(result.coreSchema['Address.Zip']).toEqual({ value: '10001' });
    });

    it('should create correct bidirectional mappings for nested fields', () => {
      const authoring: NgWtSchema = {
        version: '1.0',
        fields: {
          User: {
            type: 'object',
            fields: {
              Name: { type: 'text', value: 'John' },
            },
          },
        },
      };

      const result = transform.transform(authoring);

      expect(result.pathMaps.toCanonical.get('User.Name')).toBe('User.Name');
      expect(result.pathMaps.toAuthoring.get('User.Name')).toBe('User.Name');
    });
  });

  describe('path validation', () => {
    it('should reject keys with dots', () => {
      const authoring: NgWtSchema = {
        version: '1.0',
        fields: {
          'Invalid.Key': { type: 'text', value: 'x' },
        },
      };

      expect(() => transform.transform(authoring)).toThrow('Invalid field key');
    });

    it('should reject keys with brackets', () => {
      const authoring: NgWtSchema = {
        version: '1.0',
        fields: {
          'Invalid[Key]': { type: 'text', value: 'x' },
        },
      };

      expect(() => transform.transform(authoring)).toThrow('Invalid field key');
    });
  });

  describe('path helpers', () => {
    describe('createCanonicalPath', () => {
      it('should create path from string parts', () => {
        expect(createCanonicalPath(['Items', 0, 'Price'])).toBe('Items[0].Price');
      });

      it('should handle wildcard', () => {
        expect(createCanonicalPath(['Items', '*', 'Price'])).toBe('Items[*].Price');
      });

      it('should handle simple path', () => {
        expect(createCanonicalPath(['Price'])).toBe('Price');
      });
    });

    describe('parseCanonicalPath', () => {
      it('should parse simple path', () => {
        expect(parseCanonicalPath('Price')).toEqual(['Price']);
      });

      it('should parse indexed path', () => {
        expect(parseCanonicalPath('Items[0].Price')).toEqual(['Items', 0, 'Price']);
      });

      it('should parse wildcard path', () => {
        expect(parseCanonicalPath('Items[*].Price')).toEqual(['Items', '*', 'Price']);
      });
    });
  });

  describe('canonicalize', () => {
    it('should normalize dot notation to bracket notation', () => {
      expect(transform.canonicalize('Items.0.Price')).toBe('Items[0].Price');
    });

    it('should keep bracket notation as-is', () => {
      expect(transform.canonicalize('Items[0].Price')).toBe('Items[0].Price');
    });

    it('should keep simple paths as-is', () => {
      expect(transform.canonicalize('Price')).toBe('Price');
    });
  });

  describe('validatePath', () => {
    it('should validate simple path', () => {
      expect(transform.validatePath('Price')).toBe(true);
    });

    it('should validate bracket notation', () => {
      expect(transform.validatePath('Items[0]')).toBe(true);
    });

    it('should validate wildcard', () => {
      expect(transform.validatePath('Items[*]')).toBe(true);
    });

    it('should reject empty path', () => {
      expect(transform.validatePath('')).toBe(false);
    });

    it('should reject path with special characters', () => {
      expect(transform.validatePath('Price$')).toBe(false);
    });
  });
});
