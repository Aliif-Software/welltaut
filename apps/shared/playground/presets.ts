import {
  CommandOrigin,
  CommandType,
  HiddenValueBehavior,
  PrecisionMode,
  type ActionCommand,
  type AuthoringSchema,
  type WtSchema,
} from '@welltaut/core';

import {
  JSON_SCHEMA_DRAFT_2020_12,
  PresetId,
  SchemaFormat,
  STRESS_MATCH_INPUT,
  STRESS_MATCH_PATTERN,
} from './constants';

export type PlaygroundSchema = Record<string, unknown> | WtSchema | AuthoringSchema;

interface PlaygroundPresetBase {
  readonly id: PresetId;
  readonly name: string;
  readonly description: string;
  readonly data: Record<string, unknown>;
  readonly samplePreviewCommands?: readonly ActionCommand[];
  readonly stressTest?: {
    readonly label: string;
    readonly fieldPath: string;
    readonly pattern: string;
    readonly input: string;
  };
}

export type PlaygroundPreset =
  | (PlaygroundPresetBase & {
      readonly schemaFormat: typeof SchemaFormat.JsonSchema;
      readonly schema: Record<string, unknown>;
    })
  | (PlaygroundPresetBase & {
      readonly schemaFormat: typeof SchemaFormat.WellTaut;
      readonly schema: WtSchema | AuthoringSchema;
    });

export const DEFAULT_PRESET: PlaygroundPreset = {
  id: PresetId.DecimalInvoice,
  name: 'Exact Decimal Invoice',
  description:
    'Canonical decimal arithmetic ("0.10" + "0.20" -> "0.30"), SUM over line items, tax, discount, and row reordering.',
  schemaFormat: SchemaFormat.JsonSchema,
  schema: {
    $schema: JSON_SCHEMA_DRAFT_2020_12,
    title: 'Exact Decimal Invoice',
    type: 'object',
    additionalProperties: false,
    required: ['invoiceNumber', 'taxRate', 'discount', 'items'],
    properties: {
      invoiceNumber: {
        type: 'string',
        minLength: 1,
        'x-welltaut': {
          ui: { label: 'Invoice Number', placeholder: 'INV-2026-001' },
        },
      },
      taxRate: {
        type: 'string',
        'x-welltaut': {
          precision: { mode: PrecisionMode.Decimal, minimum: '0', maximum: '1' },
          ui: { label: 'Tax Rate (0 to 1)', placeholder: '0.10' },
        },
      },
      discount: {
        type: 'string',
        'x-welltaut': {
          precision: { mode: PrecisionMode.Decimal, minimum: '0' },
          ui: { label: 'Discount', placeholder: '0.00' },
        },
      },
      items: {
        type: 'array',
        title: 'Line Items',
        minItems: 1,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['description', 'unitPrice', 'qty'],
          properties: {
            description: {
              type: 'string',
              minLength: 1,
              'x-welltaut': {
                ui: { label: 'Description', placeholder: 'Service or item' },
              },
            },
            unitPrice: {
              type: 'string',
              'x-welltaut': {
                precision: { mode: PrecisionMode.Decimal, minimum: '0' },
                ui: { label: 'Unit Price', placeholder: '0.10' },
              },
            },
            qty: {
              type: 'integer',
              minimum: 1,
              'x-welltaut': {
                ui: { label: 'Qty', placeholder: '1' },
              },
            },
            lineTotal: {
              type: 'string',
              readOnly: true,
              'x-welltaut': {
                rule: 'unitPrice * qty',
                precision: { mode: PrecisionMode.Decimal },
                ui: { label: 'Line Total' },
              },
            },
          },
        },
      },
      subtotal: {
        type: 'string',
        readOnly: true,
        'x-welltaut': {
          rule: 'SUM(items[*].lineTotal)',
          precision: { mode: PrecisionMode.Decimal },
          ui: { label: 'Subtotal' },
        },
      },
      taxAmount: {
        type: 'string',
        readOnly: true,
        'x-welltaut': {
          rule: 'ROUND(subtotal * taxRate, 2)',
          precision: { mode: PrecisionMode.Decimal },
          ui: { label: 'Tax Amount' },
        },
      },
      grandTotal: {
        type: 'string',
        readOnly: true,
        'x-welltaut': {
          rule: 'subtotal + taxAmount - discount',
          precision: { mode: PrecisionMode.Decimal },
          ui: { label: 'Grand Total' },
          validations: [
            {
              rule: 'grandTotal >= 0',
              message: 'Grand total cannot be negative',
              severity: 'error',
            },
          ],
        },
      },
    },
  },
  data: {
    invoiceNumber: 'INV-2026-001',
    taxRate: '0',
    discount: '0',
    items: [
      { description: 'Decimal dime item', unitPrice: '0.1', qty: 1 },
      { description: 'Decimal twenty-cent item', unitPrice: '0.2', qty: 1 },
    ],
  },
};

export const PLAYGROUND_PRESETS: readonly PlaygroundPreset[] = [
  DEFAULT_PRESET,
  {
    id: PresetId.ConditionalVisibility,
    name: 'Conditional Visibility',
    description: 'Compare HiddenValueBehavior omit, preserve, and reset side-by-side when toggling visibility.',
    schemaFormat: SchemaFormat.JsonSchema,
    schema: {
      $schema: JSON_SCHEMA_DRAFT_2020_12,
      title: 'Conditional Visibility Policies',
      type: 'object',
      additionalProperties: false,
      required: ['showDetails', 'preservedNote'],
      properties: {
        showDetails: {
          type: 'boolean',
          'x-welltaut': {
            ui: {
              label: 'Show conditional details',
              hint: 'Toggle off to compare omit, preserve, and reset behavior.',
            },
          },
        },
        omittedNote: {
          type: ['string', 'null'],
          'x-welltaut': {
            visibility: {
              rule: 'showDetails == true',
              onHide: HiddenValueBehavior.Omit,
            },
            ui: {
              label: 'Omit on hide (removed from structured JSON)',
              placeholder: 'Visible when checked',
            },
          },
        },
        preservedNote: {
          type: 'string',
          'x-welltaut': {
            visibility: {
              rule: 'showDetails == true',
              onHide: HiddenValueBehavior.Preserve,
            },
            ui: {
              label: 'Preserve on hide (value retained in state & JSON)',
              placeholder: 'Kept even when hidden',
            },
          },
        },
        resetNote: {
          type: ['string', 'null'],
          'x-welltaut': {
            visibility: {
              rule: 'showDetails == true',
              onHide: HiddenValueBehavior.Reset,
            },
            ui: {
              label: 'Reset on hide (cleared to null when hidden)',
              placeholder: 'Reset to null when hidden',
            },
          },
        },
        effectiveSummary: {
          type: 'string',
          readOnly: true,
          'x-welltaut': {
            rule: 'COALESCE(omittedNote, "omitted")',
            ui: { label: 'Effective omittedNote value seen by rules' },
          },
        },
      },
    },
    data: {
      showDetails: true,
      omittedNote: 'Alpha omitted',
      preservedNote: 'Beta preserved',
      resetNote: 'Gamma reset',
    },
  },
  {
    id: PresetId.BoundedMatch,
    name: 'Bounded MATCH() Validator',
    description:
      'SKU and IBAN pattern checks powered by Core bounded Thompson NFA execution with no native RegExp backtracking.',
    schemaFormat: SchemaFormat.JsonSchema,
    schema: {
      $schema: JSON_SCHEMA_DRAFT_2020_12,
      title: 'Bounded Pattern Validation',
      type: 'object',
      additionalProperties: false,
      required: ['sku', 'iban', 'stressSample'],
      properties: {
        sku: {
          type: 'string',
          pattern: '^[A-Z]{3}-[0-9]{4}$',
          'x-welltaut': {
            ui: {
              label: 'SKU (e.g. ABC-1234)',
              placeholder: 'ABC-1234',
              hint: 'Checked by both JSON Schema pattern and Engine MATCH().',
            },
            validations: [
              {
                rule: 'MATCH(sku, "^[A-Z]{3}-[0-9]{4}$")',
                message: 'SKU must match ^[A-Z]{3}-[0-9]{4}$',
                severity: 'error',
              },
            ],
          },
        },
        iban: {
          type: 'string',
          pattern: '^[A-Z]{2}[0-9]{2}[A-Z0-9]{11,30}$',
          'x-welltaut': {
            ui: {
              label: 'IBAN (uppercase, no spaces)',
              placeholder: 'DE89370400440532013000',
            },
            validations: [
              {
                rule: 'MATCH(iban, "^[A-Z]{2}[0-9]{2}[A-Z0-9]{11,30}$")',
                message: 'Enter a valid uppercase IBAN format',
                severity: 'error',
              },
            ],
          },
        },
        stressSample: {
          type: 'string',
          'x-welltaut': {
            ui: {
              label: 'Stress input for (a+)+$',
              placeholder: 'aaa!',
              hint: 'Use the one-click stress test to verify linear bounded NFA execution.',
            },
            validations: [
              {
                rule: `MATCH(stressSample, "${STRESS_MATCH_PATTERN}")`,
                message: 'Stress pattern (a+)+$ did not match input (bounded NFA returned cleanly)',
                severity: 'error',
              },
            ],
          },
        },
      },
    },
    data: {
      sku: 'WLT-0030',
      iban: 'DE89370400440532013000',
      stressSample: 'aaaa',
    },
    stressTest: {
      label: 'Run (a+)+$ stress input',
      fieldPath: 'stressSample',
      pattern: STRESS_MATCH_PATTERN,
      input: STRESS_MATCH_INPUT,
    },
  },
  {
    id: PresetId.ScopedPreview,
    name: 'Scoped Validation & withPreview()',
    description:
      'Multi-section form demonstrating scoped validation and staged ActionCommand[] preview before committing.',
    schemaFormat: SchemaFormat.JsonSchema,
    schema: {
      $schema: JSON_SCHEMA_DRAFT_2020_12,
      title: 'Order Approval',
      type: 'object',
      additionalProperties: false,
      required: ['billing', 'shipping'],
      properties: {
        billing: {
          type: 'object',
          additionalProperties: false,
          required: ['company', 'email', 'budget'],
          properties: {
            company: {
              type: 'string',
              minLength: 1,
              'x-welltaut': {
                ui: { label: 'Company Name' },
                validations: [
                  {
                    rule: 'required',
                    message: 'Company name is required',
                    severity: 'error',
                  },
                ],
              },
            },
            email: {
              type: 'string',
              format: 'email',
              'x-welltaut': {
                ui: { label: 'Billing Email' },
                validations: [
                  {
                    rule: 'email',
                    message: 'Enter a valid billing email',
                    severity: 'error',
                  },
                ],
              },
            },
            budget: {
              type: 'string',
              'x-welltaut': {
                precision: { mode: PrecisionMode.Decimal, minimum: '0' },
                ui: { label: 'Budget Limit' },
              },
            },
          },
        },
        shipping: {
          type: 'object',
          additionalProperties: false,
          required: ['recipient', 'city', 'estimate'],
          properties: {
            recipient: {
              type: 'string',
              minLength: 1,
              'x-welltaut': {
                ui: { label: 'Recipient' },
                validations: [
                  {
                    rule: 'required',
                    message: 'Recipient is required',
                    severity: 'error',
                  },
                ],
              },
            },
            city: {
              type: 'string',
              minLength: 1,
              'x-welltaut': {
                ui: { label: 'City' },
              },
            },
            estimate: {
              type: 'string',
              'x-welltaut': {
                precision: { mode: PrecisionMode.Decimal, minimum: '0' },
                ui: { label: 'Order Estimate' },
                validations: [
                  {
                    rule: 'shipping.estimate <= billing.budget',
                    message: 'Order estimate exceeds billing budget',
                    severity: 'error',
                  },
                ],
              },
            },
          },
        },
        remainingBudget: {
          type: 'string',
          readOnly: true,
          'x-welltaut': {
            rule: 'billing.budget - shipping.estimate',
            precision: { mode: PrecisionMode.Decimal },
            ui: { label: 'Remaining Budget' },
          },
        },
      },
    },
    data: {
      billing: {
        company: 'Acme Decimal Corp',
        email: 'billing@acme.example',
        budget: '500',
      },
      shipping: {
        recipient: 'Receiving Dock',
        city: 'UTC Harbor',
        estimate: '320',
      },
    },
    samplePreviewCommands: [
      {
        type: CommandType.SetValue,
        path: 'billing.budget',
        payload: '400',
        origin: CommandOrigin.User,
      },
      {
        type: CommandType.SetValue,
        path: 'shipping.estimate',
        payload: '450',
        origin: CommandOrigin.User,
      },
    ],
  },
  {
    id: PresetId.BlankStarter,
    name: 'Blank JSON Schema Starter',
    description: 'Minimal Draft 2020-12 schema for pasting custom payloads and reproducing bugs.',
    schemaFormat: SchemaFormat.JsonSchema,
    schema: {
      $schema: JSON_SCHEMA_DRAFT_2020_12,
      type: 'object',
      additionalProperties: false,
      required: ['title'],
      properties: {
        title: { type: 'string', 'x-welltaut': { ui: { label: 'Title' } } },
        note: { type: ['string', 'null'], 'x-welltaut': { ui: { label: 'Note' } } },
      },
    },
    data: {
      title: 'Minimal case',
      note: null,
    },
  },
  {
    id: PresetId.NativeInvoice,
    name: 'Native AuthoringSchema Invoice',
    description:
      'WellTaut native AuthoringSchema (version 3.0) with collections, DECIMAL arithmetic, visibility, and validations.',
    schemaFormat: SchemaFormat.WellTaut,
    schema: {
      version: '3.0',
      fields: {
        customer: {
          type: 'text',
          ui: { label: 'Customer', placeholder: 'Acme Corp' },
          validations: [{ rule: 'required', message: 'Customer is required' }],
        },
        applyDiscount: {
          type: 'checkbox',
          ui: { label: 'Apply discount', hint: 'Toggle to show/hide discount rate.' },
        },
        discountRate: {
          type: 'number',
          precision: PrecisionMode.Decimal,
          visibility: {
            rule: 'applyDiscount == true',
            onHide: HiddenValueBehavior.Omit,
          },
          ui: { label: 'Discount Rate (0 to 1)', placeholder: '0.1' },
        },
        items: {
          type: 'collection',
          ui: { label: 'Line Items' },
          collection: {
            itemSchema: {
              version: '3.0',
              fields: {
                description: {
                  type: 'text',
                  ui: { label: 'Description', placeholder: 'Item' },
                },
                unitPrice: {
                  type: 'number',
                  precision: PrecisionMode.Decimal,
                  ui: { label: 'Unit Price', placeholder: '0.1' },
                },
                qty: {
                  type: 'number',
                  ui: { label: 'Qty', placeholder: '1' },
                },
                lineTotal: {
                  type: 'computed',
                  rule: 'ROUND(unitPrice * qty, 2)',
                  precision: PrecisionMode.Decimal,
                  ui: { label: 'Line Total' },
                },
              },
            },
          },
        },
        subtotal: {
          type: 'computed',
          rule: 'SUM(items[*].lineTotal)',
          precision: PrecisionMode.Decimal,
          ui: { label: 'Subtotal' },
        },
        grandTotal: {
          type: 'computed',
          rule: 'ROUND(subtotal * (1 - COALESCE(discountRate, 0)), 2)',
          precision: PrecisionMode.Decimal,
          ui: { label: 'Grand Total' },
        },
      },
    },
    data: {
      customer: 'Acme Corp',
      applyDiscount: true,
      discountRate: '0.1',
      items: [
        { description: 'Design', unitPrice: '100', qty: 2 },
        { description: 'Hosting', unitPrice: '25.5', qty: 1 },
      ],
    },
  },
  {
    id: PresetId.NativeFlat,
    name: 'Native Flat WtSchema',
    description: 'Compact flat WtSchema compiled directly by WtEngine.compile() without a wrapper.',
    schemaFormat: SchemaFormat.WellTaut,
    schema: {
      price: { value: '19.99', precision: PrecisionMode.Decimal },
      units: { value: 3 },
      total: {
        rule: 'price * units',
        precision: PrecisionMode.Decimal,
        validations: [{ rule: 'total > 0', message: 'Total must be positive' }],
      },
    },
    data: {
      price: '19.99',
      units: 3,
    },
  },
];

export function getPresetsByFormat(format: SchemaFormat): readonly PlaygroundPreset[] {
  return PLAYGROUND_PRESETS.filter((preset) => preset.schemaFormat === format);
}

export function getPresetById(id: string | undefined): PlaygroundPreset {
  const found = PLAYGROUND_PRESETS.find((preset) => preset.id === id);
  return found ?? DEFAULT_PRESET;
}
