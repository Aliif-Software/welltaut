import {
  HiddenValueBehavior,
  normalizeNumericText,
  PrecisionMode,
  ValidationRuleName,
  type AuthoringSchema,
} from '@welltaut/core';

export const DEFAULT_INVOICE_DATE = '2026-01-01';

/**
 * Decimal scale (minor currency units / cents) enforced across invoice calculations.
 *
 * Monetary rounding policy: multiplicative monetary rules (`items[*].lineTotal`, `discountAmount`,
 * and `taxAmount`) round half-away-from-zero to 2 decimal places via `ROUND(..., 2)` under
 * `PrecisionMode.Decimal`. Additive totals (`subtotal`, `taxableAmount`, and `total`) sum or
 * subtract those rounded cent values directly so ledger outputs match formatted UI currency without
 * sub-cent drift.
 */
export const INVOICE_CURRENCY_SCALE = 2;

/**
 * Portable invoice authoring schema shared across the Angular demo, React demo, and Cloudflare
 * Workers Hono edge API so client and server execute identical AST and DAG rules.
 */
export function createInvoiceSchema(invoiceDate: string = DEFAULT_INVOICE_DATE): AuthoringSchema {
  return {
    version: '3.0',
    fields: {
      customerName: {
        type: 'text',
        value: 'Acme Corporation',
        validations: [
          { rule: ValidationRuleName.Required, message: 'Customer name is required' },
          { rule: 'LEN(TRIM(value)) > 0', message: 'Customer name must be non-empty text' },
        ],
        ui: {
          label: 'Customer Name',
          placeholder: 'Enter customer name',
        },
      },
      customerEmail: {
        type: 'email',
        value: 'billing@acme.com',
        validations: [
          { rule: ValidationRuleName.Required, message: 'Email is required' },
          { rule: ValidationRuleName.Email, message: 'Invalid email address' },
        ],
        ui: {
          label: 'Email',
          placeholder: 'customer@example.com',
        },
      },
      invoiceDate: {
        type: 'date',
        value: invoiceDate,
        validations: [
          {
            rule: 'DATE_DIFF(value, value) == 0',
            message: 'Invoice date must be a valid YYYY-MM-DD date',
          },
        ],
        ui: {
          label: 'Invoice Date',
        },
      },
      items: {
        type: 'collection',
        collection: {
          itemSchema: {
            version: '3.0',
            fields: {
              description: {
                type: 'text',
                value: '',
                validations: [
                  { rule: ValidationRuleName.Required, message: 'Description is required' },
                  { rule: 'LEN(TRIM(value)) > 0', message: 'Description must be non-empty text' },
                ],
                ui: { label: 'Description', placeholder: 'Item description' },
              },
              quantity: {
                type: 'number',
                value: 1,
                precision: PrecisionMode.Standard,
                validations: [{ rule: 'value > 0', message: 'Quantity must be greater than 0' }],
                ui: { label: 'Quantity' },
              },
              unitPrice: {
                type: 'number',
                value: '0',
                precision: PrecisionMode.Decimal,
                validations: [{ rule: 'value >= 0', message: 'Price cannot be negative' }],
                ui: { label: 'Unit Price' },
              },
              lineTotal: {
                type: 'computed',
                rule: `ROUND(quantity * unitPrice, ${INVOICE_CURRENCY_SCALE})`,
                precision: PrecisionMode.Decimal,
                ui: { label: 'Line Total' },
              },
            },
          },
        },
        ui: {
          label: 'Line Items',
        },
      },
      itemCount: {
        type: 'computed',
        rule: 'COUNT(items[*].description)',
        precision: PrecisionMode.Standard,
        validations: [{ rule: 'value >= 1', message: 'At least one line item is required' }],
        ui: { label: 'Number of Items' },
      },
      subtotal: {
        type: 'computed',
        rule: 'SUM(items[*].lineTotal)',
        precision: PrecisionMode.Decimal,
        ui: { label: 'Subtotal' },
      },
      discountRate: {
        type: 'number',
        value: '0',
        precision: PrecisionMode.Decimal,
        visibility: { onHide: HiddenValueBehavior.Preserve, rule: 'subtotal > 1000' },
        validations: [
          { rule: 'value >= 0', message: 'Discount rate cannot be negative' },
          { rule: 'value <= 0.5', message: 'Maximum discount is 50%' },
        ],
        ui: {
          label: 'Discount Rate',
          hint: 'Only available for orders over $1000',
        },
      },
      discountAmount: {
        type: 'computed',
        rule: `ROUND(IF(subtotal > 1000, subtotal * discountRate, 0), ${INVOICE_CURRENCY_SCALE})`,
        precision: PrecisionMode.Decimal,
        ui: { label: 'Discount Amount' },
      },
      taxableAmount: {
        type: 'computed',
        rule: 'subtotal - discountAmount',
        precision: PrecisionMode.Decimal,
        ui: { label: 'Taxable Amount' },
      },
      taxExempt: {
        type: 'checkbox',
        value: false,
        ui: {
          label: 'Tax Exempt',
          hint: 'Export or nonprofit exemption (hides tax rate and sets tax to 0)',
        },
      },
      taxRate: {
        type: 'number',
        value: '0.08',
        precision: PrecisionMode.Decimal,
        visibility: { onHide: HiddenValueBehavior.Preserve, rule: 'taxExempt == false' },
        validations: [
          { rule: 'value >= 0', message: 'Tax rate cannot be negative' },
          { rule: 'value <= 1', message: 'Tax rate cannot exceed 100%' },
        ],
        ui: { label: 'Tax Rate' },
      },
      taxAmount: {
        type: 'computed',
        rule: `ROUND(IF(taxExempt == true, 0, taxableAmount * taxRate), ${INVOICE_CURRENCY_SCALE})`,
        precision: PrecisionMode.Decimal,
        ui: { label: 'Tax Amount' },
      },
      total: {
        type: 'computed',
        rule: 'taxableAmount + taxAmount',
        precision: PrecisionMode.Decimal,
        ui: { label: 'Total' },
      },
      notes: {
        type: 'textarea',
        value: '',
        ui: {
          label: 'Notes / Payment Terms',
          placeholder: 'Net 30, PO reference, or wire instructions...',
        },
      },
    },
  };
}

export const invoiceSchema: AuthoringSchema = createInvoiceSchema();

let cachedLocale: string | undefined;
let cachedDecimalSeparator: string | undefined;

/** Numeric draft resolver for the two invoice demos. */
export function normalizeInvoiceNumericInput(raw: string): string {
  const locale = globalThis.navigator?.language;
  if (cachedDecimalSeparator === undefined || cachedLocale !== locale) {
    cachedLocale = locale;
    cachedDecimalSeparator = new Intl.NumberFormat(locale)
      .formatToParts(1.1)
      .find((part) => part.type === 'decimal')?.value ?? '.';
  }
  return normalizeNumericText(raw, cachedDecimalSeparator);
}
