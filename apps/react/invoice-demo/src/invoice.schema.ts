import type { AuthoringSchema } from '@welltaut/core';

import { DEFAULT_INVOICE_DATE, createInvoiceSchema } from '../../../shared/invoice-schema';

export const invoiceSchema: AuthoringSchema = createInvoiceSchema(
  new Date().toISOString().split('T')[0] ?? DEFAULT_INVOICE_DATE,
);
