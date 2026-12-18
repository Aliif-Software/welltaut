import {
  type ControlElement,
  type VerticalLayout,
  type Middleware,
  UPDATE_DATA,
  isUpdateArrayContext,
} from '@jsonforms/core';
import {
  CommandType,
  importStructuredData,
  PrecisionMode,
  toStructuredData,
  WtEngine,
  WtValidation,
} from '@welltaut/core';
import type { ErrorObject } from 'ajv';

import type { JsonSchemaIssue } from '../src';
import { compile } from './fixtures';

const amount = (rule?: string) => ({
  type: 'string',
  ...(rule ? { readOnly: true } : {}),
  'x-welltaut': {
    precision: { mode: PrecisionMode.Decimal, minimum: '0' },
    ...(rule ? { rule } : {}),
  },
});
const items = {
  type: 'object',
  additionalProperties: false,
  required: ['qty', 'price'],
  properties: { qty: amount(), price: amount(), line: amount('qty * price') },
};
const section = {
  type: 'object',
  additionalProperties: false,
  required: ['items'],
  properties: { items: { type: 'array', items }, subtotal: amount('SUM(items[*].line)') },
};
export const quoteSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['sections'],
  properties: {
    sections: { type: 'array', items: section },
    total: amount('SUM(sections[*].subtotal)'),
  },
};
function control(name: string, detail?: VerticalLayout): ControlElement {
  return {
    type: 'Control',
    scope: '#/properties/' + name,
    ...(detail ? { options: { detail, showSortButtons: true } } : {}),
  };
}
function layout(...elements: ControlElement[]): VerticalLayout {
  return { type: 'VerticalLayout', elements };
}
const detail = layout(control('qty'), control('price'), control('line'));
export const ui = layout(
  control('sections', layout(control('items', detail), control('subtotal'))),
  control('total'),
);

interface Item {
  qty: string;
  price: string;
  line?: string;
}
export interface Quote {
  sections: { items: Item[]; subtotal?: string }[];
  total?: string;
}

export function initial(): Quote {
  return {
    sections: [
      {
        items: [
          { qty: '2', price: '1.25' },
          { qty: '2', price: '1.25' },
        ],
      },
    ],
  };
}
const product = compile(quoteSchema);
export const collection = 'sections[0].items';
const input = (data: Quote) => ({
  sections: data.sections.map((group) => ({
    items: group.items.map(({ qty, price }) => ({ qty, price })),
  })),
});
const error = (issue: JsonSchemaIssue): ErrorObject => ({
  keyword: issue.keyword,
  instancePath: issue.instancePointer ?? '',
  schemaPath: '#' + issue.schemaPointer,
  params: { code: issue.code },
  message: issue.message,
});

// Deliberately specific to the two nested line editors in this test. Never
// round-trip computed writes, or use a display index as a stable Core index.
export function createQuote(data: Quote = initial()) {
  const engine = new WtEngine();
  const validation = new WtValidation(engine);
  const clean = input(data);
  if (product.check(clean).length) throw new Error('Invalid quote input');
  engine.compile(product.coreSchema);
  importStructuredData(engine, clean, { mode: 'replace' });
  let commits = 0;
  engine.subscribe(() => {
    commits++;
  });
  const rows = () => engine.getPresentationRows(collection);
  const project = () => {
    const result = toStructuredData(engine);
    if (product.check(result).length || !validation.getValidationStatus({}).ready)
      throw new Error('Invalid projection');
    return result as unknown as Quote;
  };
  const pricePath = (position: number) => {
    const row = rows()[position];
    if (!row) throw new Error('Unknown line');
    return `${collection}[${row.index}].price`;
  };
  const setPrice = (position: number, payload: string) => {
    engine.dispatch({ type: CommandType.SetValue, path: pricePath(position), payload });
  };
  let errors: ErrorObject[] = [];
  let previous: { action: object; state: object; result: ReturnType<Middleware> } | undefined;
  const middleware: Middleware = (state, action, reduce) => {
    // React strict mode can replay a reducer with the very same state and action.
    if (previous?.action === action && previous.state === state) return previous.result;
    const next = reduce(state, action);
    if (action.type !== UPDATE_DATA)
      return errors.length ? { ...next, additionalErrors: errors } : next;
    const current: Quote = next.data;
    const context = action.context;
    if (context && isUpdateArrayContext(context) && context.type === 'MOVE') {
      for (const { from, to } of context.moves) {
        const row = rows()[from];
        if (!row) throw new Error('Unknown move source');
        engine.moveItemByKey(collection, row.key, to);
      }
    } else if (action.path.endsWith('.price')) {
      const position = Number(action.path.split('.')[3]);
      const value = current.sections[0]?.items[position]?.price;
      if (value !== undefined && !product.check(input(current)).length) setPrice(position, value);
    } else throw new Error('Unexpected editor action ' + action.path);
    errors = product.check(input(current)).map(error);
    const result = { ...next, data: errors.length ? current : project(), additionalErrors: errors };
    previous = { state, action, result };
    return result;
  };
  return {
    engine,
    project,
    rows,
    middleware,
    pricePath,
    setPrice,
    get errors() {
      return errors;
    },
    get commits() {
      return commits;
    },
  };
}
