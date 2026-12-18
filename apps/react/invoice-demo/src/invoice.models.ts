import { roundFixed, type EngineValue } from '@welltaut/core';

export interface FinalizedInvoice {
  id: number;
  customerName: string;
  invoiceDate: string;
  itemCount: number;
  subtotal: string;
  discountRate: string;
  discountAmount: string;
  taxableAmount: string;
  taxRate: string;
  taxAmount: string;
  total: string;
  finalizedAt: string;
  draft: Record<string, unknown>;
}

export type InvoiceSummary = Omit<FinalizedInvoice, 'id' | 'finalizedAt' | 'draft'>;

export const sampleItems: Array<Record<string, EngineValue>> = [
  { description: 'Consulting Services', quantity: 40, unitPrice: '150' },
  { description: 'UI/UX Design', quantity: 25, unitPrice: '120' },
  { description: 'Frontend Development', quantity: 80, unitPrice: '95' },
  { description: 'Backend API Development', quantity: 60, unitPrice: '110' },
  { description: 'Database Architecture', quantity: 20, unitPrice: '130' },
  { description: 'DevOps Setup', quantity: 15, unitPrice: '140' },
  { description: 'QA & Testing', quantity: 30, unitPrice: '85' },
  { description: 'Project Management', quantity: 35, unitPrice: '100' },
  { description: 'Technical Documentation', quantity: 12, unitPrice: '75' },
  { description: 'Deployment & Launch', quantity: 8, unitPrice: '160' },
];

export function fmtMoney(n: unknown): string {
  if (n === '' || (typeof n !== 'string' && typeof n !== 'number')) return '—';
  let fixed: string;
  try {
    fixed = roundFixed(n, 2);
  } catch (error) {
    if (error instanceof RangeError) return '—';
    throw error;
  }
  const negative = fixed.startsWith('-');
  const unsigned = negative ? fixed.slice(1) : fixed;
  const [intPart = '0', fracPart = '00'] = unsigned.split('.');
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${negative ? '-' : ''}${grouped}.${fracPart}`;
}

export function getNodeValue(node: unknown): string {
  const n = node as { kind?: string; value?: unknown };
  if (n?.kind === 'value') return String(n.value);
  if (n?.kind === 'error') return 'ERROR';
  return '-';
}
