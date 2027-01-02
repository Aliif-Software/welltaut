import type { ComponentType } from 'react';

import { worksheets } from '../../../react/ai-by-hand/src/catalog';
import type { DemoProps } from './contract';

export interface Demo {
  path: string;
  legacy?: string;
  label: string;
  description: string;
  capabilities: string[];
  icon: string;
  preview: string[][];
  lessons: readonly { slug: string; title: string }[];
  source: string;
  chunk: string;
  load: () => Promise<{ default: ComponentType<DemoProps> }>;
}

export const demos: readonly Demo[] = [
  {
    path: '/demos/invoice',
    legacy: '/demo',
    label: 'Invoice',
    description: 'Edit line items and trace discounts, taxes and totals.',
    icon: 'M5 3h14v18l-3-2-4 2-4-2-3 2z M9 8h6M9 12h6M9 16h3',
    capabilities: ['Nested collections', 'Decimal arithmetic', 'Validation'],
    preview: [
      ['Item', 'Qty', 'Price', 'Total'],
      ['Design', '3', '$85', '$255'],
      ['Hosting', '2', '$20', '$40'],
      ['Subtotal', '', '', '$295'],
    ],
    lessons: [],
    source: 'apps/react/invoice-demo/src/InvoiceWorkspace.tsx',
    chunk: 'InvoiceWorkspace-',
    load: async () => ({
      default: (await import('../../../react/invoice-demo/src/InvoiceWorkspace')).InvoiceWorkspace,
    }),
  },
  {
    path: '/demos/ai-by-hand',
    legacy: '/ai-by-hand',
    label: 'AI by Hand',
    description: 'Change weights and follow attention and gradients cell by cell.',
    icon: 'M3 3h18v18H3z M3 9h18M3 15h18M9 3v18M15 3v18',
    capabilities: ['Formula provenance', 'Previews', 'Transitions'],
    preview: [
      ['Attention', 'the', 'cat', 'sat'],
      ['the', '1', '0', '0'],
      ['cat', '0.5', '0.5', '0'],
      ['sat', '0.25', '0.25', '0.5'],
    ],
    lessons: worksheets,
    source: 'apps/react/ai-by-hand/src/engine/lessons.ts',
    chunk: 'AiByHandWorkspace-',
    load: () => import('@welltaut/ai-by-hand'),
  },
];

export function matchDemo(pathname: string) {
  const path = pathname.toLowerCase().replace(/\/+$/, '');
  for (const demo of demos) {
    if (path === demo.path) return { demo, lesson: undefined };
    const lesson = demo.lessons.findIndex(({ slug }) => path === demo.path + '/' + slug);
    if (lesson >= 0) return { demo, lesson };
  }
}
