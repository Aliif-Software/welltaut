export interface FinalizedInvoice {
  id: number;
  customerName: string;
  invoiceDate: string;
  itemCount: number;
  subtotal: string;
  discountRate: string;
  discountAmount: string;
  taxableAmount: string;
  taxAmount: string;
  total: string;
  finalizedAt: Date;
}

export type InvoiceSummary = Omit<FinalizedInvoice, 'id' | 'finalizedAt'>;
