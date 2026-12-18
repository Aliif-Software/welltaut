import { describe, expect, it, vi } from 'vitest';

import {
  CommandType,
  ErrorCode,
  FieldMetadataKey,
  HiddenValueBehavior,
  PrecisionMode,
  ValidationRuleName,
  WtProtocolError,
  WtValidation,
  type ActionCommand,
  type CustomValidatorFn,
  type EngineValue,
  type ValidationPreviewView,
  type ValidationStatus,
} from '../src';
import { PreviewCommandLimit, previewCommands } from '../src/validation/validation-preview';
import { metadata, rejected, rows, setup } from './structured-fixtures';

const set = (path: string, payload: EngineValue): ActionCommand => ({
  type: CommandType.SetValue,
  path,
  payload,
});
const draft = { text: '12.', message: 'Finish typing', code: 'partial' };
const amount = 'items[0].amount';
const required = { rule: ValidationRuleName.Required, message: 'Missing' };
const paths = (status: ValidationStatus) => status.results.map(({ path }) => path);

const { Depth: maxDepth, Nodes: maxNodes, Units: maxUnits } = PreviewCommandLimit;

function expectResource(run: () => unknown, units: string, limit: number, actual?: number) {
  let error: unknown;
  try {
    run();
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(WtProtocolError);
  expect(error).toMatchObject({
    code: ErrorCode.InvalidCommand,
    details: { operation: 'withPreview', reason: 'resource', units, limit },
  });
  if (actual !== undefined) expect(error).toMatchObject({ details: { actual } });
}

describe('validation preview command budgets', () => {
  it('counts depth from the command list and rejects deep arrays and records before descent', () => {
    const validation = new WtValidation(setup({ x: {} }));
    let array: EngineValue = 0;
    // The command is at depth one and its payload starts at depth two.
    for (let depth = 2; depth < maxDepth; depth++) array = [array];
    expect(validation.withPreview([set('x', array)], () => true)).toBe(true);
    let record: unknown = 0;
    for (let i = 0; i < 20_000; i++) {
      array = [array];
      record = { child: record };
    }
    const project = vi.fn();
    for (const payload of [array, record]) {
      expectResource(
        () => validation.withPreview([set('x', payload as EngineValue)], project),
        'depth',
        maxDepth,
        maxDepth + 1,
      );
    }
    expect(project).not.toHaveBeenCalled();
  });

  it('charges object keys and string values in UTF-16 units across repeated commands', () => {
    const validation = new WtValidation(setup({ items: rows({ note: {} }) }));
    const append = (note: string) =>
      ({
        type: CommandType.AppendItem,
        path: 'items',
        payload: { note },
      }) as const;
    const empty = append('');
    const overhead =
      Object.keys(empty).join('').length +
      empty.type.length +
      empty.path.length +
      Object.keys(empty.payload).join('').length;
    const note = '\u{1D11E}' + 'a'.repeat(maxUnits / 2 - overhead - 2);
    const shared = append(note);
    const count = (view: ValidationPreviewView) => view.getCollectionRows('items').length;
    expect(validation.withPreview([shared, shared], count)).toBe(2);
    expectResource(
      () => validation.withPreview([shared, append(note + 'x')], count),
      'UTF-16 units',
      maxUnits,
      maxUnits + 1,
    );
  });

  it('reserves all child nodes across commands before enumerating an oversized array', () => {
    const validation = new WtValidation(setup({ x: {} }));
    const commandNodes = 1 + Object.keys(set('x', 0)).length;
    const remaining = maxNodes - 1 - commandNodes;
    const values = Array<number>(remaining).fill(0);
    expect(previewCommands([set('x', values)])).toHaveLength(1);
    const enumerate = vi.fn(Reflect.ownKeys);
    const oversized = new Proxy<number[]>(values, { ownKeys: enumerate });
    expectResource(
      () => validation.withPreview([set('x', 0), set('x', oversized)], () => {}),
      'nodes',
      maxNodes,
      maxNodes + commandNodes,
    );
    expect(enumerate).not.toHaveBeenCalled();
  });

  it('bounds work on an exponentially expanding shared array by the node budget', () => {
    const validation = new WtValidation(setup({ x: {} }));
    const width = 32_768;
    const firstExcess = Math.floor(maxNodes / width) + 1;
    let visits = 0;
    let shared: EngineValue = new Proxy([Array<number>(width).fill(0)], {
      getOwnPropertyDescriptor(target, key) {
        if (++visits > firstExcess) throw new Error('Exceeded the snapshot work bound');
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    for (let i = 0; i < 32; i++) shared = [shared, shared];
    expectResource(() => validation.withPreview([set('x', shared)], () => {}), 'nodes', maxNodes);
    expect(visits).toBe(firstExcess);
  });
});

describe('validation projections', () => {
  it('quotes an alternative line and discount using one staged frame, bounded MATCH and a scoped cap', () => {
    const engine = setup({
      'quote.discount': { value: 0 },
      'quote.cap': { value: 120 },
      lines: rows({
        sku: { validations: [{ rule: "MATCH(value, '^[A-Z]{2}-[0-9]{3}$')", message: 'Bad SKU' }] },
        units: { validations: [{ rule: 'value > 0', message: 'Missing units' }] },
        rate: { value: 20 },
        cost: { rule: 'units * rate' },
      }),
      total: {
        rule: 'SUM(lines[*].cost) - quote.discount',
        validations: [{ rule: 'value <= quote.cap', message: 'Over budget' }],
      },
    });
    engine.appendItem('lines', { sku: 'AX-100', units: 3 });
    engine.appendItem('lines', { sku: 'BX-150', units: 2 });
    const validation = new WtValidation(engine);
    const previous = engine.exportState();
    const projection = vi.spyOn(engine, 'withPreview');
    const commands = [set('lines[1].units', 5), set('quote.discount', 25)];
    const alternative = validation.withPreview(commands, (view, changes) => {
      const rowKey = view.getPresentationRows('lines')[1]?.key ?? '';
      expect(view.isCompiled).toBe(true);
      expect(view.getValue('lines[1].cost')).toMatchObject({ value: 100 });
      expect(view.explain('total').value).toBe(135);
      expect(view.isFieldVisible('lines[1].sku')).toBe(true);
      const selection = view.getValidationStatus({
        scopes: [
          { kind: 'row', path: 'lines', rowKey },
          { kind: 'object', path: 'quote' },
          { kind: 'field', path: 'total' },
          { kind: 'field', path: 'lines[1].sku' },
        ],
      });
      expect(paths(selection)).toEqual([
        'lines[1].cost',
        'lines[1].rate',
        'lines[1].sku',
        'lines[1].units',
        'quote.cap',
        'quote.discount',
        'total',
      ]);
      expect(view.getValidationStatus()).toStrictEqual(view.getValidationStatus({}));
      expect(
        view.getValidationStatus({ scopes: [{ kind: 'collection', path: 'lines' }] }).ready,
      ).toBe(true);
      const exact = view.getValidationStatus(['total', 'lines', 'total', 'unknown']);
      expect(paths(exact)).toEqual(['total', 'lines', 'unknown']);
      expect(exact.issues.at(-1)).toMatchObject({
        kind: ValidationRuleName.Unavailable,
        path: 'unknown',
      });
      expect(view.getValidationStatus([])).toMatchObject({ ready: true, results: [] });
      return { selection, changes };
    });
    expect(projection).toHaveBeenCalledOnce();
    expect(alternative.changes.changes.total).toBe(135);
    expect(alternative.selection).toMatchObject({
      valid: false,
      ready: false,
      errorsByPath: { total: ['Over budget'] },
    });
    for (const item of [
      alternative.changes,
      alternative.changes.changes,
      alternative.selection,
      alternative.selection.errorsByPath.total,
      alternative.selection.issues[0],
      alternative.selection.results[0],
    ])
      expect(Object.isFrozen(item)).toBe(true);
    expect(engine.exportState()).toStrictEqual(previous);
    expect(validation.getValidationStatus({}).ready).toBe(true);
    const accepted = [...commands, set('quote.discount', 40)];
    const status = validation.withPreview(accepted, (view) => view.getValidationStatus());
    expect(status.ready).toBe(true);
    engine.execute(accepted);
    expect(validation.getValidationStatus({})).toStrictEqual(status);
  });

  it('evaluates only this owner’s rules against staged sibling, parent, visibility and position bindings', () => {
    const engine = setup({
      limits: { value: 10 },
      show: { value: false },
      items: rows({
        units: { value: 1 },
        rate: { value: 5 },
        amount: {
          rule: 'units * rate + limits',
          visibility: { rule: 'show', onHide: HiddenValueBehavior.Preserve },
          validations: [
            { rule: 'costOK', message: 'Bad cost' },
            { rule: '$position == 0', message: 'Move up' },
          ],
        },
      }),
    });
    engine.appendItem('items');
    engine.appendItem('items');
    const validation = new WtValidation(engine);
    const other = new WtValidation(engine);
    let projection: ValidationPreviewView | undefined;
    const verify = vi.fn<CustomValidatorFn>(
      (value, { path }) =>
        value === 32 &&
        projection?.isFieldVisible(path) === true &&
        projection.explain('limits').value === 12 &&
        projection.explain('items[1].units').value === 4,
    );
    validation.registerValidator('costOK', verify);
    other.registerValidator('costOK', () => false);
    const rowKey = engine.getCollectionRowKey('items', 1) ?? '';
    const commands: ActionCommand[] = [
      set('show', true),
      set('items[1].units', 4),
      set('limits', 12),
      { type: CommandType.MoveItem, path: 'items', rowKey, toPosition: 0 },
    ];
    const query = { scopes: [{ kind: 'row', path: 'items', rowKey }] } as const;
    validation.withPreview(commands, (view) => {
      projection = view;
      expect(view.getPresentationRows('items')[0]?.key).toBe(rowKey);
      expect(view.getCollectionRows('items')[1]?.key).toBe(rowKey);
      expect(view.getValidationStatus(query).ready).toBe(true);
      expect(view.getValidationStatus(['items[1].amount']).ready).toBe(true);
      expect(verify).toHaveBeenCalledOnce();
      expect(view.getValidationStatus([amount]).errorsByPath[amount]).toContain('Move up');
    });
    projection = undefined;
    expect(other.withPreview(commands, (view) => view.getValidationStatus(query)).valid).toBe(
      false,
    );
    expect(engine.isFieldVisible(amount)).toBe(false);
    expect(engine.getPresentationRows('items')[1]?.key).toBe(rowKey);
  });

  it('resolves retired, appended and moved rows and metadata against the selected frame', () => {
    const engine = setup({ items: rows({ amount: { value: 1, validations: [required] } }) });
    engine.appendItem('items');
    engine.appendItem('items');
    const validation = new WtValidation(engine);
    validation.setDraft(amount, draft);
    validation.setDraft('items[1].amount', draft);
    const first = engine.getCollectionRowKey('items', 0) ?? '';
    const second = engine.getCollectionRowKey('items', 1) ?? '';
    const before = validation.getValidationStatus({});
    validation.withPreview(
      [{ type: CommandType.MoveItem, path: 'items', rowKey: second, toPosition: 0 }],
      (view) => {
        expect(view.getValidationStatus().issues.map((issue) => issue.rowKey)).toEqual([
          second,
          first,
        ]);
      },
    );
    validation.withPreview(
      [
        { type: CommandType.RemoveItem, path: 'items', index: 0 },
        { type: CommandType.AppendItem, path: 'items', payload: { amount: null } },
        metadata('items[1].amount', { validations: [{ rule: 'value > 1', message: 'Too low' }] }),
        metadata('items[1].extra', { validations: [required] }),
      ],
      (view) => {
        const removed = view.getValidationStatus({
          scopes: [{ kind: 'row', path: 'items', rowKey: first }],
        });
        expect(removed.issues[0]).toMatchObject({
          kind: ValidationRuleName.Unavailable,
          rowKey: first,
        });
        const added = view.getPresentationRows('items').at(-1);
        const status = view.getValidationStatus();
        expect(status.errorsByPath).toEqual({
          'items[1].amount': ['Too low'],
          'items[1].extra': ['Missing'],
          ['items[' + added?.index + '].amount']: ['Missing'],
        });
        expect(status.issues.at(-1)?.rowKey).toBe(added?.key);
      },
    );
    expect(validation.getValidationStatus({})).toStrictEqual(before);
  });

  it('shadows accepted writes, deletions, resets and recompiles without clearing committed drafts', () => {
    const validation = new WtValidation(setup({ qty: { value: 1 }, other: { value: 2 } }));
    validation.setDraft('qty', draft);
    validation.setDraft('other', draft);
    for (const command of [
      set('qty', 1),
      set('qty', 3),
      { type: CommandType.Reset, path: 'qty' },
      { type: CommandType.Delete, path: 'qty' },
      metadata('qty', { validations: [{ rule: 'true', message: 'Good' }] }),
    ] as const) {
      const status = validation.withPreview([command], (view) => view.getValidationStatus());
      expect(status.errorsByPath).toEqual({ other: [draft.message] });
      expect(validation.getDrafts().size).toBe(2);
      expect(validation.getValidationStatus({}).errorsByPath.qty).toEqual([draft.message]);
    }
  });

  it.each(Object.values(HiddenValueBehavior))(
    'uses staged visibility, errors and %s policy',
    (onHide) => {
      const engine = setup({
        divisor: { value: 1 },
        show: { value: true },
        qty: {
          value: 2,
          visibility: { rule: 'show', onHide },
          validations: [{ rule: 'false', message: 'Check' }],
        },
        calc: { rule: '1 / divisor', visibility: { rule: 'show', onHide } },
        broken: { value: 2, visibility: { rule: '1 / divisor > 0', onHide } },
      });
      const validation = new WtValidation(engine);
      validation.setDraft('qty', draft);
      validation.withPreview([set('show', false), set('divisor', 0)], (view) => {
        expect(view.isFieldVisible('qty')).toBe(false);
        if (onHide === HiddenValueBehavior.Reset)
          expect(view.getValue('qty')).toMatchObject({ value: null });
        expect(view.getValidationStatus(['qty', 'calc'])).toMatchObject({
          results: [],
          ready: true,
        });
        const status = view.getValidationStatus();
        expect(status).toMatchObject({ valid: true, ready: false });
        expect(Object.keys(status.evaluationErrors)).toEqual(['broken']);
      });
      expect(
        validation.withPreview([set('divisor', 0)], (view) =>
          Object.keys(view.getValidationStatus().evaluationErrors),
        ),
      ).toEqual(['broken', 'calc']);
      expect(validation.getDrafts().get('qty')).toEqual(draft);
      engine.dispatch(set('divisor', 0));
      expect(
        validation.withPreview([set('divisor', 1)], (view) =>
          view.getValidationStatus(['broken', 'calc']),
        ).ready,
      ).toBe(true);
      expect(validation.getValidationStatus({}).evaluationErrors.broken).toBeDefined();
    },
  );

  it('uses staged precision and reports dynamic MATCH errors without storing them', () => {
    const engine = setup({
      rate: { value: null },
      source: { value: '^ABC$' },
      sku: { value: 'ABC', validations: [{ rule: 'MATCH(value, source)', message: 'SKU' }] },
      ok: {
        value: true,
        validations: [{ rule: 'IS_NULL(rate) && 0.1 + 0.2 == 0.3', message: 'Inexact' }],
      },
    });
    const validation = new WtValidation(engine);
    const before = validation.getValidationStatus({});
    expect(before.errorsByPath.ok).toEqual(['Inexact']);
    validation.withPreview(
      [metadata('rate', { precision: PrecisionMode.Decimal }), set('source', '[')],
      (view) => {
        const status = view.getValidationStatus();
        expect(status.errorsByPath.ok).toBeUndefined();
        expect(status.results.find((r) => r.path === 'sku')?.errors[0]?.code).toBe(
          ErrorCode.EvalInvalidArgument,
        );
      },
    );
    expect(validation.getValidationStatus({})).toStrictEqual(before);
  });

  it('retains warning severity for false and fails closed for throws, thenables and live engine access', () => {
    const names = ['warn', 'throws', 'later', 'live', 'catches'];
    const engine = setup({
      x: {
        value: 3,
        validations: names.map((rule) => ({ rule, message: rule, severity: 'warning' })),
      },
    });
    const validation = new WtValidation(engine);
    const late = vi.fn(() => Promise.reject(new Error('late')));
    validation.registerValidators([
      ['warn', () => false],
      [
        'throws',
        () => {
          if (engine.isInTransaction()) throw new Error('boom');
          return true;
        },
      ],
      ['later', (() => (engine.isInTransaction() ? late() : true)) as CustomValidatorFn],
      ['live', (value, context) => context.engine.explain(context.path).value === value],
      [
        'catches',
        (_, context) => {
          try {
            void context.engine;
          } catch {
            return true;
          }
          return true;
        },
      ],
    ]);
    const before = validation.getValidationStatus({});
    expect(before.ready).toBe(true);
    const status = validation.withPreview([], (view) => view.getValidationStatus());
    expect(status).toMatchObject({ ready: false, valid: false });
    expect(status.results[0]?.warnings.map((message) => message.rule)).toEqual(['warn']);
    expect(status.results[0]?.errors.map(({ rule, code }) => [rule, code])).toEqual(
      names.slice(1).map((rule) => [rule, ErrorCode.PreviewValidator]),
    );
    expect(late).toHaveBeenCalledOnce();
    expect(validation.getValidationStatus({})).toStrictEqual(before);
  });

  it('snapshots aliased inputs before derivation and isolates each custom validator', () => {
    const engine = setup({
      start: { value: false },
      other: {},
      parts: {
        value: [[1]],
        validations: [
          { rule: 'alterCopy', message: 'Cannot inspect' },
          { rule: 'intact', message: 'Modified by validator' },
        ],
      },
    });
    const validation = new WtValidation(engine);
    const shared = [2];
    const command = set('parts', [shared, shared]);
    validation.registerValidators([
      [
        'alterCopy',
        (value) => {
          if (Array.isArray(value)) value.length = 0;
          return true;
        },
      ],
      ['intact', (value) => Array.isArray(value) && value.length > 0],
    ]);
    engine.registerPlugin({
      name: 'mutate-input',
      init() {},
      onDestroy() {},
      deriveCommands({ path }) {
        if (path === 'start') shared[0] = 9;
        return [];
      },
    });
    validation.withPreview([set('start', true), command, set('other', shared)], (view) => {
      const parts = view.explain('parts').value;
      const other = view.explain('other').value;
      expect(parts).toEqual([[2], [2]]);
      expect(other).toEqual([2]);
      expect(other).not.toBe(shared);
      if (!Array.isArray(parts)) throw new Error('Expected staged parts');
      expect(parts[0]).not.toBe(shared);
      expect(parts[0]).not.toBe(parts[1]);
      expect(parts[0]).not.toBe(other);
      expect(view.getValidationStatus().ready).toBe(true);
      expect(view.getValue('parts')).toMatchObject({ value: [[2], [2]] });
    });
    expect(shared).toEqual([9]);
    expect(engine.explain('parts').value).toEqual([[1]]);
  });

  it('rejects accessors, sparse and mixed containers before invoking them', () => {
    const validation = new WtValidation(setup({ x: { value: 1 } }));
    const get = vi.fn(() => 2);
    const project = vi.fn();
    const bad = Object.defineProperty(set('x', 2), 'payload', { enumerable: true, get });
    const nested = Object.defineProperty({}, FieldMetadataKey.Rule, { enumerable: true, get });
    const sparse: never[] = [];
    sparse.length = 1;
    const cyclic: unknown[] = [];
    cyclic.push(cyclic);
    for (const commands of [
      [bad],
      Object.defineProperty([], 0, { get }),
      sparse,
      [Object.create(set('x', 2))],
      [{ ...set('x', 1), [Symbol()]: true }],
      [metadata('x', nested)],
      [set('x', cyclic as EngineValue)],
      [set('x', sparse)],
    ])
      expect(() => validation.withPreview(commands, project)).toThrow(
        expect.objectContaining({ code: ErrorCode.InvalidCommand }),
      );
    expect(project).not.toHaveBeenCalled();
    validation.withPreview([], (view) => {
      const badPath = { toString: get } as unknown as string;
      for (const read of [
        view.getValue,
        view.explain,
        view.isFieldVisible,
        view.getCollectionRows,
        view.getPresentationRows,
      ])
        expect(() => read(badPath)).toThrow(
          expect.objectContaining({ code: ErrorCode.InvalidCommand }),
        );
      for (const invalid of [
        Object.defineProperty({}, 'scopes', { get }),
        [1],
        Object.defineProperty([], 0, { get }),
        { scopes: [{ kind: 'row', path: 'x', rowKey: 'id' }] },
      ])
        expect(() => view.getValidationStatus(invalid as string[])).toThrow(rejected('scope'));
    });
    expect(get).not.toHaveBeenCalled();
  });
});
