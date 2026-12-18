export interface InvoiceScenarioItem {
  readonly description: string;
  readonly quantity: number;
  readonly unitPrice: string;
}

export interface InvoiceScenario {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly customerName: string;
  readonly customerEmail: string;
  readonly invoiceDate: string;
  readonly discountRate: string;
  readonly taxExempt: boolean;
  readonly taxRate: string;
  readonly notes: string;
  readonly items: readonly InvoiceScenarioItem[];
}

export const INVOICE_EXPLAIN_PATHS = [
  'subtotal',
  'discountAmount',
  'taxableAmount',
  'taxAmount',
  'total',
] as const;

export const InvoiceScenarioId = {
  Standard: 'standard',
  DecimalEdge: 'decimal-edge',
  TaxExempt: 'tax-exempt',
  EnterpriseBulk: 'enterprise-bulk',
  ValidationError: 'validation-error',
} as const;
export type InvoiceScenarioId = (typeof InvoiceScenarioId)[keyof typeof InvoiceScenarioId];

const ENTERPRISE_ITEMS: readonly InvoiceScenarioItem[] = Array.from({ length: 24 }, (_, idx) => {
  const tier = idx % 4;
  const labels = [
    'Regional Compute Cluster',
    'Managed Database Node',
    'Edge Telemetry Pipeline',
    'Compliance Audit Retainer',
  ];
  const prices = ['425.5', '189.75', '94.2', '1250'];
  return {
    description: `${labels[tier] ?? 'Service'} #${idx + 1}`,
    quantity: (idx % 5) + 1,
    unitPrice: prices[tier] ?? '100',
  };
});

export const DEFAULT_INVOICE_SCENARIO: InvoiceScenario = {
  id: InvoiceScenarioId.Standard,
  name: 'Standard B2B (Default)',
  description: '10-item Acme Corporation invoice with 8% tax.',
  customerName: 'Acme Corporation',
  customerEmail: 'billing@acme.com',
  invoiceDate: '2026-01-15',
  discountRate: '0',
  taxExempt: false,
  taxRate: '0.08',
  notes: '',
  items: [
    { description: 'Web Development', quantity: 40, unitPrice: '150' },
    { description: 'UI/UX Design', quantity: 20, unitPrice: '125' },
    { description: 'API Integration', quantity: 16, unitPrice: '175' },
    { description: 'Database Optimization', quantity: 8, unitPrice: '200' },
    { description: 'Cloud Infrastructure Setup', quantity: 12, unitPrice: '160' },
    { description: 'Security Audit', quantity: 10, unitPrice: '250' },
    { description: 'QA & Automated Testing', quantity: 24, unitPrice: '110' },
    { description: 'Performance Tuning', quantity: 6, unitPrice: '190' },
    { description: 'Technical Documentation', quantity: 15, unitPrice: '95' },
    { description: 'Deployment & CI/CD', quantity: 8, unitPrice: '140' },
  ],
};

export const INVOICE_SCENARIOS: readonly InvoiceScenario[] = [
  DEFAULT_INVOICE_SCENARIO,
  {
    id: InvoiceScenarioId.DecimalEdge,
    name: 'Decimal Precision Edge Cases',
    description: 'Tests 0.1 + 0.2, half-up rounding (.005), and large exact cents.',
    customerName: 'Precision Ledger Ltd.',
    customerEmail: 'finance@ledger.example',
    invoiceDate: '2026-01-15',
    discountRate: '0.05',
    taxExempt: false,
    taxRate: '0.0725',
    notes: 'All line totals rounded half-away-from-zero to 2 decimal places.',
    items: [
      { description: 'Exact tenth unit (0.1)', quantity: 1, unitPrice: '0.1' },
      { description: 'Exact fifth unit (0.2)', quantity: 1, unitPrice: '0.2' },
      { description: 'Half-cent rounding probe', quantity: 1, unitPrice: '19.995' },
      { description: 'High-volume micro-billing', quantity: 1000, unitPrice: '1.2345' },
      { description: 'Enterprise adjustment', quantity: 1, unitPrice: '1000.005' },
    ],
  },
  {
    id: InvoiceScenarioId.TaxExempt,
    name: 'Tax-Exempt Export (Conditional)',
    description: 'Hides tax rate via visibility rule and applies a 15% volume discount.',
    customerName: 'Nordic Freight Co.',
    customerEmail: 'ap@nordicfreight.example',
    invoiceDate: '2026-01-15',
    discountRate: '0.15',
    taxExempt: true,
    taxRate: '0.2',
    notes: 'Zero-rated export supply. VAT exemption certificate on file.',
    items: [
      { description: 'Annual Platform License', quantity: 1, unitPrice: '12000' },
      { description: 'Dedicated Onboarding Sprint', quantity: 2, unitPrice: '3500' },
      { description: 'Custom SSO Connector', quantity: 1, unitPrice: '2800' },
    ],
  },
  {
    id: InvoiceScenarioId.EnterpriseBulk,
    name: 'Enterprise Bulk (24 Line Items)',
    description: 'Shows incremental DAG recomputation across 24 rows.',
    customerName: 'Global Systems Holdings',
    customerEmail: 'procurement@globalsys.example',
    invoiceDate: '2026-01-15',
    discountRate: '0.12',
    taxExempt: false,
    taxRate: '0.09',
    notes: 'PO #2026-8841. Net 45 payment terms.',
    items: ENTERPRISE_ITEMS,
  },
  {
    id: InvoiceScenarioId.ValidationError,
    name: 'Validation Error Recovery',
    description: 'Triggers live validation errors so you can inspect and fix them.',
    customerName: '   ',
    customerEmail: 'not-an-email',
    invoiceDate: '2026-01-15',
    discountRate: '0.75',
    taxExempt: false,
    taxRate: '0.08',
    notes: 'Fix customer name, email, and discount rate (<= 50%) to finalize.',
    items: [
      { description: 'Audit Remediation', quantity: 4, unitPrice: '300' },
      { description: 'Emergency Support', quantity: 0, unitPrice: '200' },
    ],
  },
];

export function getInvoiceScenario(id: string): InvoiceScenario {
  return INVOICE_SCENARIOS.find((scenario) => scenario.id === id) ?? DEFAULT_INVOICE_SCENARIO;
}
