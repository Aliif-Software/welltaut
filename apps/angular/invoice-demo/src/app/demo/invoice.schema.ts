import type { NgWtSchema } from '@welltaut/angular';

import { DEFAULT_INVOICE_DATE, createInvoiceSchema } from '../../../../../shared/invoice-schema';

export const invoiceSchema: NgWtSchema = createInvoiceSchema(
  new Date().toISOString().split('T')[0] ?? DEFAULT_INVOICE_DATE,
);
