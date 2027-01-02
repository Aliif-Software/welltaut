import {
  CommandOrigin,
  CommandType,
  HiddenValueBehavior,
  PrecisionMode,
  WtEngine,
  type WtSchema,
} from '@welltaut/core';

export const GRAPH_WIDTH = 1116;
export const GRAPH_HEIGHT = 482;
export const NODE_WIDTH = 208;

export const BillingCycle = {
  Monthly: 'monthly',
  Annual: 'annual',
} as const;

export type BillingCycle = (typeof BillingCycle)[keyof typeof BillingCycle];

export type QuoteNodeId =
  | 'unitPrice'
  | 'seats'
  | 'billingCycle'
  | 'couponPct'
  | 'taxRate'
  | 'subtotal'
  | 'planDiscount'
  | 'promoDiscount'
  | 'savings'
  | 'taxable'
  | 'tax'
  | 'total'
  | 'approvalNote'
  | 'perSeat';

export type QuoteInputId = 'unitPrice' | 'seats' | 'billingCycle' | 'couponPct' | 'taxRate';

export type QuoteColumn = {
  readonly id: 'inputs' | 'pricing' | 'summary' | 'outputs';
  readonly label: string;
  readonly x: number;
};

export const QUOTE_COLUMNS: readonly QuoteColumn[] = [
  { id: 'inputs', label: 'Inputs', x: 16 },
  { id: 'pricing', label: 'Line pricing', x: 300 },
  { id: 'summary', label: 'Summary', x: 584 },
  { id: 'outputs', label: 'Outputs', x: 868 },
];

export type QuoteNodeSpec = {
  readonly id: QuoteNodeId;
  readonly label: string;
  readonly role: 'input' | 'formula' | 'visibility';
  readonly column: QuoteColumn['id'];
  readonly x: number;
  readonly y: number;
  readonly height: number;
  readonly formula?: string;
  readonly format: 'currency' | 'decimal' | 'integer' | 'billingCycle' | 'text';
  readonly precision: PrecisionMode;
  readonly dependsOn: readonly QuoteNodeId[];
};

export const QUOTE_NODES: readonly QuoteNodeSpec[] = [
  {
    id: 'unitPrice',
    label: 'unitPrice',
    role: 'input',
    column: 'inputs',
    x: 16,
    y: 36,
    height: 68,
    format: 'decimal',
    precision: PrecisionMode.Decimal,
    dependsOn: [],
  },
  {
    id: 'seats',
    label: 'seats',
    role: 'input',
    column: 'inputs',
    x: 16,
    y: 118,
    height: 68,
    format: 'integer',
    precision: PrecisionMode.Standard,
    dependsOn: [],
  },
  {
    id: 'billingCycle',
    label: 'billingCycle',
    role: 'input',
    column: 'inputs',
    x: 16,
    y: 198,
    height: 64,
    format: 'billingCycle',
    precision: PrecisionMode.Standard,
    dependsOn: [],
  },
  {
    id: 'couponPct',
    label: 'couponPct',
    role: 'input',
    column: 'inputs',
    x: 16,
    y: 274,
    height: 68,
    format: 'decimal',
    precision: PrecisionMode.Decimal,
    dependsOn: [],
  },
  {
    id: 'taxRate',
    label: 'taxRate',
    role: 'input',
    column: 'inputs',
    x: 16,
    y: 356,
    height: 68,
    format: 'decimal',
    precision: PrecisionMode.Decimal,
    dependsOn: [],
  },
  {
    id: 'subtotal',
    label: 'subtotal',
    role: 'formula',
    column: 'pricing',
    x: 300,
    y: 60,
    height: 72,
    formula: 'unitPrice * seats',
    format: 'currency',
    precision: PrecisionMode.Decimal,
    dependsOn: ['unitPrice', 'seats'],
  },
  {
    id: 'planDiscount',
    label: 'planDiscount',
    role: 'formula',
    column: 'pricing',
    x: 300,
    y: 176,
    height: 72,
    formula: `IF(billingCycle == '${BillingCycle.Annual}', ROUND(subtotal * 0.15, 2), 0)`,
    format: 'currency',
    precision: PrecisionMode.Decimal,
    dependsOn: ['billingCycle', 'subtotal'],
  },
  {
    id: 'promoDiscount',
    label: 'promoDiscount',
    role: 'formula',
    column: 'pricing',
    x: 300,
    y: 292,
    height: 72,
    formula: 'ROUND((subtotal - planDiscount) * couponPct, 2)',
    format: 'currency',
    precision: PrecisionMode.Decimal,
    dependsOn: ['subtotal', 'planDiscount', 'couponPct'],
  },
  {
    id: 'savings',
    label: 'savings',
    role: 'formula',
    column: 'summary',
    x: 584,
    y: 92,
    height: 72,
    formula: 'planDiscount + promoDiscount',
    format: 'currency',
    precision: PrecisionMode.Decimal,
    dependsOn: ['planDiscount', 'promoDiscount'],
  },
  {
    id: 'taxable',
    label: 'taxable',
    role: 'formula',
    column: 'summary',
    x: 584,
    y: 204,
    height: 72,
    formula: 'subtotal - savings',
    format: 'currency',
    precision: PrecisionMode.Decimal,
    dependsOn: ['subtotal', 'savings'],
  },
  {
    id: 'tax',
    label: 'tax',
    role: 'formula',
    column: 'summary',
    x: 584,
    y: 316,
    height: 72,
    formula: 'ROUND(taxable * taxRate, 2)',
    format: 'currency',
    precision: PrecisionMode.Decimal,
    dependsOn: ['taxable', 'taxRate'],
  },
  {
    id: 'total',
    label: 'total',
    role: 'formula',
    column: 'outputs',
    x: 868,
    y: 92,
    height: 74,
    formula: 'taxable + tax',
    format: 'currency',
    precision: PrecisionMode.Decimal,
    dependsOn: ['taxable', 'tax'],
  },
  {
    id: 'approvalNote',
    label: 'approvalNote',
    role: 'visibility',
    column: 'outputs',
    x: 868,
    y: 204,
    height: 72,
    formula: 'visible when total >= 1000',
    format: 'text',
    precision: PrecisionMode.Standard,
    dependsOn: ['total'],
  },
  {
    id: 'perSeat',
    label: 'perSeat',
    role: 'formula',
    column: 'outputs',
    x: 868,
    y: 316,
    height: 72,
    formula: 'ROUND(total / seats, 2)',
    format: 'currency',
    precision: PrecisionMode.Decimal,
    dependsOn: ['total', 'seats'],
  },
];

export const COMPUTED_NODE_COUNT = 9;

export type QuoteEdge = {
  readonly id: string;
  readonly from: QuoteNodeId;
  readonly to: QuoteNodeId;
  readonly d: string;
};

export const QUOTE_EDGES: readonly QuoteEdge[] = [
  { id: 'unitPrice-subtotal', from: 'unitPrice', to: 'subtotal', d: 'M 224 70 C 262 70 262 84 300 84' },
  { id: 'seats-subtotal', from: 'seats', to: 'subtotal', d: 'M 224 140 C 262 140 262 110 300 110' },
  {
    id: 'billingCycle-planDiscount',
    from: 'billingCycle',
    to: 'planDiscount',
    d: 'M 224 230 C 262 230 262 212 300 212',
  },
  { id: 'couponPct-promoDiscount', from: 'couponPct', to: 'promoDiscount', d: 'M 224 308 C 262 308 262 328 300 328' },
  { id: 'subtotal-planDiscount', from: 'subtotal', to: 'planDiscount', d: 'M 404 132 L 404 176' },
  { id: 'planDiscount-promoDiscount', from: 'planDiscount', to: 'promoDiscount', d: 'M 404 248 L 404 292' },
  { id: 'subtotal-promoDiscount', from: 'subtotal', to: 'promoDiscount', d: 'M 508 120 C 534 120 534 310 508 310' },
  { id: 'subtotal-taxable', from: 'subtotal', to: 'taxable', d: 'M 508 94 C 552 94 544 226 584 226' },
  { id: 'planDiscount-savings', from: 'planDiscount', to: 'savings', d: 'M 508 206 C 546 206 546 118 584 118' },
  { id: 'promoDiscount-savings', from: 'promoDiscount', to: 'savings', d: 'M 508 336 C 560 336 538 140 584 140' },
  { id: 'savings-taxable', from: 'savings', to: 'taxable', d: 'M 688 164 L 688 204' },
  { id: 'taxable-tax', from: 'taxable', to: 'tax', d: 'M 688 276 L 688 316' },
  { id: 'taxable-total', from: 'taxable', to: 'total', d: 'M 792 226 C 830 226 830 116 868 116' },
  { id: 'tax-total', from: 'tax', to: 'total', d: 'M 792 344 C 844 344 824 140 868 140' },
  { id: 'total-approvalNote', from: 'total', to: 'approvalNote', d: 'M 972 166 L 972 204' },
  { id: 'total-perSeat', from: 'total', to: 'perSeat', d: 'M 1076 129 C 1104 129 1104 352 1076 352' },
  {
    id: 'taxRate-tax',
    from: 'taxRate',
    to: 'tax',
    d: 'M 224 404 C 258 404 258 434 294 434 L 654 434 C 674 434 674 412 674 388',
  },
  {
    id: 'seats-perSeat',
    from: 'seats',
    to: 'perSeat',
    d: 'M 224 166 C 244 166 244 196 244 224 L 244 438 C 244 456 260 462 282 462 L 948 462 C 972 462 972 436 972 388',
  },
];

export type QuoteInputs = {
  readonly unitPrice: string;
  readonly seats: number;
  readonly billingCycle: BillingCycle;
  readonly couponPct: string;
  readonly taxRate: string;
};

export const INITIAL_QUOTE_INPUTS: QuoteInputs = {
  unitPrice: '129.95',
  seats: 8,
  billingCycle: BillingCycle.Annual,
  couponPct: '0.10',
  taxRate: '0.0825',
};

const APPROVAL_RULE = 'total >= 1000';
const DECIMAL_INPUT_PATTERN = /^(?:0|[1-9]\d*)(?:\.\d+)?$/;

function createQuoteSchema(inputs: QuoteInputs): WtSchema {
  return {
    unitPrice: { value: inputs.unitPrice, precision: PrecisionMode.Decimal },
    seats: { value: inputs.seats },
    billingCycle: { value: inputs.billingCycle },
    couponPct: { value: inputs.couponPct, precision: PrecisionMode.Decimal },
    taxRate: { value: inputs.taxRate, precision: PrecisionMode.Decimal },
    subtotal: { rule: 'unitPrice * seats' },
    planDiscount: { rule: `IF(billingCycle == '${BillingCycle.Annual}', ROUND(subtotal * 0.15, 2), 0)` },
    promoDiscount: { rule: 'ROUND((subtotal - planDiscount) * couponPct, 2)' },
    savings: { rule: 'planDiscount + promoDiscount' },
    taxable: { rule: 'subtotal - savings' },
    tax: { rule: 'ROUND(taxable * taxRate, 2)' },
    total: { rule: 'taxable + tax' },
    approvalNote: {
      value: 'Finance approval required',
      visibility: { rule: APPROVAL_RULE, onHide: HiddenValueBehavior.Omit },
    },
    perSeat: { rule: 'ROUND(total / seats, 2)' },
  };
}

export type QuoteCellView = {
  readonly raw: string;
  readonly display: string;
  readonly visible: boolean;
  readonly errorCode: string | null;
  readonly decimal: boolean;
};

export type QuoteSnapshot = {
  readonly inputs: QuoteInputs;
  readonly cells: Readonly<Record<QuoteNodeId, QuoteCellView>>;
  readonly lastEdited: QuoteNodeId | null;
  readonly changedNodes: readonly QuoteNodeId[];
  readonly computedChangedCount: number;
  readonly activeEdges: readonly string[];
  readonly editSeq: number;
};

const SPEC_BY_ID = new Map<QuoteNodeId, QuoteNodeSpec>(QUOTE_NODES.map((node) => [node.id, node]));
const COMPUTED_IDS = new Set<QuoteNodeId>(QUOTE_NODES.filter((node) => node.role !== 'input').map((node) => node.id));

function formatCurrency(raw: string): string {
  const negative = raw.startsWith('-');
  const unsigned = negative ? raw.slice(1) : raw;
  const parts = unsigned.split('.');
  const whole = (parts[0] ?? '0').replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const fraction = (parts[1] ?? '').padEnd(2, '0');
  return `${negative ? '-' : ''}$${whole}.${fraction}`;
}

function readCell(engine: WtEngine, spec: QuoteNodeSpec): QuoteCellView {
  const node = engine.getBlackboard().get(spec.id);
  const visible = engine.isFieldVisible(spec.id);
  if (!node) {
    return { raw: 'missing', display: 'Hidden', visible, errorCode: null, decimal: false };
  }
  if (node.kind === 'error') {
    return {
      raw: node.error.code,
      display: node.error.code,
      visible,
      errorCode: node.error.code,
      decimal: false,
    };
  }
  const value = node.value;
  if (spec.role === 'visibility') {
    const raw = visible ? String(value ?? '') : 'hidden';
    return {
      raw,
      display: visible ? 'Required' : 'Not required',
      visible,
      errorCode: null,
      decimal: false,
    };
  }
  const raw = value === null || value === undefined ? '' : String(value);
  let display = raw;
  if (spec.format === 'currency' && raw !== '') {
    display = formatCurrency(raw);
  } else if (spec.format === 'billingCycle') {
    display = value === BillingCycle.Annual ? 'Annual' : 'Monthly';
  }
  return { raw, display, visible, errorCode: null, decimal: node.decimal === true };
}

function readSnapshot(
  engine: WtEngine,
  inputs: QuoteInputs,
  lastEdited: QuoteNodeId | null,
  changedNodes: readonly QuoteNodeId[],
  editSeq: number,
): QuoteSnapshot {
  const entries = {} as Record<QuoteNodeId, QuoteCellView>;
  for (const spec of QUOTE_NODES) {
    entries[spec.id] = readCell(engine, spec);
  }
  const changedSet = new Set(changedNodes);
  const activeEdges = QUOTE_EDGES.filter(
    (edge) => changedSet.has(edge.to) && (changedSet.has(edge.from) || edge.from === lastEdited),
  ).map((edge) => edge.id);
  const computedChangedCount = changedNodes.filter((id) => COMPUTED_IDS.has(id)).length;
  return {
    inputs,
    cells: entries,
    lastEdited,
    changedNodes,
    computedChangedCount,
    activeEdges,
    editSeq,
  };
}

export function isValidDecimalInput(value: string): boolean {
  return DECIMAL_INPUT_PATTERN.test(value.trim());
}

export function createQuoteSession() {
  const engine = new WtEngine();
  engine.compile(createQuoteSchema(INITIAL_QUOTE_INPUTS));
  let currentInputs: QuoteInputs = INITIAL_QUOTE_INPUTS;
  let editSeq = 0;

  return {
    initial(): QuoteSnapshot {
      return readSnapshot(engine, currentInputs, null, [], editSeq);
    },
    edit(path: QuoteInputId, payload: string | number | boolean): QuoteSnapshot {
      const changeSet = engine.dispatch({
        type: CommandType.SetValue,
        origin: CommandOrigin.User,
        path,
        payload,
      });
      currentInputs = { ...currentInputs, [path]: payload };
      const changed = new Set<QuoteNodeId>();
      for (const key of Object.keys(changeSet.changes)) {
        if (SPEC_BY_ID.has(key as QuoteNodeId)) changed.add(key as QuoteNodeId);
      }
      for (const key of Object.keys(changeSet.errors)) {
        if (SPEC_BY_ID.has(key as QuoteNodeId)) changed.add(key as QuoteNodeId);
      }
      for (const key of Object.keys(changeSet.visibilityChanges)) {
        if (SPEC_BY_ID.has(key as QuoteNodeId)) changed.add(key as QuoteNodeId);
      }
      editSeq += 1;
      return readSnapshot(engine, currentInputs, path, [...changed], editSeq);
    },
    reset(): QuoteSnapshot {
      engine.compile(createQuoteSchema(INITIAL_QUOTE_INPUTS));
      currentInputs = INITIAL_QUOTE_INPUTS;
      editSeq += 1;
      return readSnapshot(engine, currentInputs, null, [], editSeq);
    },
    dispose(): void {
      engine.destroy();
    },
  };
}

export function getNodeSpec(id: QuoteNodeId): QuoteNodeSpec {
  return SPEC_BY_ID.get(id) ?? (QUOTE_NODES[0] as QuoteNodeSpec);
}
