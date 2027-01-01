export const rows = (itemSchema) => ({ collection: { itemSchema } });
const priced = { p: {}, q: { value: 1 }, line: { rule: 'p*q' } };

export const schemas = [
  {
    schema: {
      optional: {},
      nil: { value: null },
      copy: { rule: 'optional' },
      billing: { group: true },
      'billing.street': { value: 'Main' },
    },
  },
  {
    schema: { optional: {}, nil: { value: null }, copy: { rule: 'optional' } },
    edits: [{ path: 'optional', value: null }],
  },
  {
    schema: {
      items: rows(priced),
      count: { rule: 'COUNT(items[*])' },
      sum: { rule: 'SUM(items[*].line)' },
      first: { rule: 'items[0].p' },
    },
  },
  {
    schema: {
      items: rows(priced),
      'items[10].p': { value: 10 },
      'items[10].q': { value: 3 },
      'items[10].line': { rule: 'p*q' },
      'items[2].p': { value: 2 },
      'items[2].q': { value: 1 },
      'items[2].line': { rule: 'p*q' },
      'items[7].p': {},
      first: { rule: 'items[*].p[0]' },
      count: { rule: 'COUNT(items[*])' },
      keys: { rule: 'items[*]' },
      total: { rule: 'SUM(items[*].line)' },
      col: { rule: 'items[*].p' },
    },
    edits: [
      { path: 'items[2].p', value: 7 },
      { path: 'items[10].q', value: 5 },
    ],
  },
  {
    schema: {
      groups: rows({ items: rows({ price: {} }), subtotal: { rule: 'SUM(items[*].price)' } }),
      'groups[0].items': rows({ price: {} }),
      'groups[1].items': rows({ price: {} }),
      'groups[0].items[10].price': { value: 3 },
      'groups[0].items[2].price': { value: 2 },
      'groups[1].items[1].price': { value: 5 },
      'groups[0].subtotal': { rule: 'SUM(items[*].price)' },
      'groups[1].subtotal': { rule: 'SUM(items[*].price)' },
      all: { rule: 'SUM(groups[*].items[*].price)' },
      first: { rule: 'SUM(groups[0].items[*].price)' },
      nestedKeys: { rule: 'groups[*].items[*]' },
      sum: { rule: 'SUM(groups[*].subtotal)' },
    },
    edits: [{ path: 'groups[0].items[2].price', value: 8 }],
  },
  {
    schema: {
      items: rows({ at: { rule: '$position' }, idx: { rule: '$index' } }),
      'items[8].at': { rule: '$position' },
      'items[8].idx': { rule: '$index' },
      'items[1].at': { rule: '$position' },
    },
    options: { positionBindings: true },
  },
  { schema: { items: rows({ x: { rule: 'missing + 1' } }) } },
  { schema: { items: rows({ x: { rule: 'y' }, y: { rule: 'x' } }) } },
  { schema: { items: rows({ x: { rule: 'total+1' } }), total: { rule: 'SUM(items[*].x)' } } },
  { schema: { items: rows({ p: { rule: 'MATCH("x","(")' } }) } },
  { schema: { items: rows({ 'bad[0].name': {} }) } },
  { schema: { items: rows({}), bad: { rule: 'items[*].missing' } } },
  { schema: { out: { rule: 'missing+1' } }, options: { allowUnresolvedDependencies: true } },
  { schema: { out: { rule: "DECIMAL('0.2') + 0.1" } } },
  { schema: { left: { rule: '$position' } }, options: { positionBindings: true } },
  { schema: { items: rows({ price: { precision: 'DECIMAL' } }), total: { rule: 'SUM(items[*].price)' } } },
];
