import { describe, expect, it, vi } from 'vitest';

import {
  AsyncValidationService,
  CommandType,
  ErrorCode,
  HiddenValueBehavior,
  ValidationRuleName,
  WtEngine,
  WtValidation,
  importStructuredData,
  type ValidationQuery,
  type ValidationScope,
  type ValidationStatus,
} from '../src';
import { StateVersion } from '../src/core/state-version';
import { metadata, patch, rows, setup } from './structured-fixtures';

const required = { rule: ValidationRuleName.Required, message: 'Required' };
const drafted = { text: '2.', code: 'number', message: 'Invalid number' };
const lines = 'bill.lines';
const taxes = lines + '[10].taxes';
const field = (path: string): ValidationScope => ({ kind: 'field', path });
const object = (path: string): ValidationScope => ({ kind: 'object', path });
const collection = (path: string): ValidationScope => ({ kind: 'collection', path });
const row = (rowKey: string, path = lines): ValidationScope => ({ kind: 'row', path, rowKey });
const query = (...scopes: ValidationScope[]): ValidationQuery => ({ scopes });
const paths = (status: ValidationStatus) => status.results.map((result) => result.path);
const invalid = (offset: number) =>
  expect.objectContaining({
    code: ErrorCode.InvalidCommand,
    details: expect.objectContaining({ reason: 'scope', offset }),
  });

function invoice() {
  const engine = setup({
    billing: { value: '', validations: [required] },
    'bill.title': { value: 'Test' },
    'bill.info': { group: true, validations: [required] },
    'bill.info.city': { value: 'Izmir' },
    [lines]: rows({
      taxes: rows({ cost: { validations: [required] } }),
      price: { validations: [{ rule: 'value <= cap', message: 'Over budget' }] },
    }),
    cap: { value: 10, validations: [{ rule: 'value < 0', message: 'Outside' }] },
    empty: rows({}),
  });
  engine.importState({
    version: StateVersion.Legacy,
    rowKeys: {
      [lines]: [
        { key: 'A', index: 1 },
        { key: 'B', index: 10 },
      ],
      [taxes]: [
        { key: 'X', index: 3 },
        { key: 'Y', index: 8 },
      ],
    },
    values: { [lines + '[1].price']: 1, [lines + '[10].price']: 11, cap: 10 },
    errors: {},
  });
  engine.moveItemByKey(lines, 'B', 0);
  engine.moveItemByKey(taxes, 'Y', 0);
  const validation = new WtValidation(engine);
  const status = (...scopes: ValidationScope[]) => validation.getValidationStatus(query(...scopes));
  return { engine, validation, status };
}

describe('indexed validation scopes', () => {
  it('requires committed declarations for queries while keeping legacy reads available', () => {
    const engine = setup({
      name: { value: 'Quote', validations: [required] },
      items: rows({ sku: { value: '', validations: [required] } }),
    });
    const validation = new WtValidation(engine);
    const items = query(collection('items'));
    const append = { type: CommandType.AppendItem, path: 'items' } as const;
    const before = validation.getValidationStatus(items);
    const legacy = validation.getValidationStatus();
    const exact = validation.getValidationStatus(['name']);
    const expected = expect.objectContaining({
      code: ErrorCode.TransactionAlreadyActive,
      message: 'Scoped validation queries require committed state.',
      details: { operation: 'getValidationStatus' },
    });
    const assertActive = () => {
      for (const selection of [items, {}, query()]) {
        expect(() => validation.getValidationStatus(selection)).toThrow(expected);
      }
      expect(validation.getValidationStatus(['name'])).toStrictEqual(exact);
    };
    engine.withPreview([append], (view) => {
      expect(view.getCollectionRows('items')).toHaveLength(1);
      assertActive();
      expect(validation.getValidationStatus()).toStrictEqual(legacy);
    });
    expect(validation.getValidationStatus(items)).toStrictEqual(before);
    expect(validation.getValidationStatus()).toStrictEqual(legacy);
    engine.batch((send) => {
      send(append);
      assertActive();
      expect(validation.getValidationStatus().errorsByPath['items[0].sku']).toEqual(['Required']);
    });
    expect(validation.getValidationStatus(items)).toMatchObject({
      ready: false,
      valid: false,
      errorsByPath: { 'items[0].sku': ['Required'] },
    });
    expect(validation.getValidationStatus({}).valid).toBe(false);
    expect(validation.getValidationStatus(['name'])).toStrictEqual(exact);
    expect(validation.getValidationStatus().valid).toBe(false);
  });

  it('visits the selected declarations in presentation and UTF-16 name order, once', () => {
    const { validation, status } = invoice();
    const b = [lines + '[10].price', taxes, taxes + '[8].cost', taxes + '[3].cost'];
    const a = [lines + '[1].price', lines + '[1].taxes'];
    const info = ['bill.info', 'bill.info.city'];
    const all = [lines, ...b, ...a];
    expect(paths(status(field(lines)))).toEqual([lines]);
    expect(paths(status(object('bill.info')))).toEqual(info);
    expect(paths(status(row('A')))).toEqual(a);
    expect(paths(status(row('B')))).toEqual(b);
    expect(paths(status(collection(lines)))).toEqual(all);
    expect(paths(status(object('bill')))).toEqual([...info, ...all, 'bill.title']);
    const union = status(
      row('A'),
      field(taxes),
      object('bill'),
      collection(lines),
      row('B'),
      object('bill'),
    );
    expect(paths(union)).toEqual([...a, taxes, ...info, lines, b[0], b[2], b[3], 'bill.title']);
    expect(union.issues.map(({ path, rowKey }) => [path, rowKey])).toEqual([
      ['bill.info', undefined],
      [b[0], 'B'],
      [b[2], 'Y'],
      [b[3], 'X'],
    ]);
    expect(union.errorsByPath).not.toHaveProperty('cap');
    expect(Object.isFrozen(union.results)).toBe(true);
    expect(Object.isFrozen(union.issues[0])).toBe(true);
    expect(union).not.toHaveProperty('unverifiedPaths');
    expect(paths(validation.getValidationStatus({}))).toEqual([
      ...info,
      ...all,
      'bill.title',
      'billing',
      'cap',
      'empty',
    ]);
    expect(paths(validation.getValidationStatus([lines, lines]))).toEqual([lines]);
    expect(validation.getValidationStatus([])).toEqual(status());
    expect(status(collection('empty'))).toMatchObject({ valid: true, ready: true });
  });

  it('updates membership, position, external dependencies and stale rows across edits and rollback', () => {
    const { engine, status } = invoice();
    engine.dispatch({ type: CommandType.SetValue, path: 'cap', payload: 12 });
    const price = lines + '[10].price';
    expect(status(field(price)).ready).toBe(true);
    engine.dispatch(metadata(price, { validations: [{ rule: '$position > 0', message: 'Move' }] }));
    expect(status(field(price)).valid).toBe(false);
    engine.moveItemByKey(lines, 'A', 0);
    expect(status(field(price)).valid).toBe(true);
    const before = status(object('bill'));
    expect(() =>
      engine.batch((dispatch) => {
        dispatch(metadata(lines + '[1].detail.note', { validations: [required] }));
        dispatch({ type: CommandType.RemoveItem, path: lines, index: 10 });
        throw new Error('undo');
      }),
    ).toThrow('undo');
    expect(status(object('bill'))).toEqual(before);
    engine.dispatch(metadata(lines + '[1].detail.note', { validations: [required] }));
    expect(paths(status(row('A')))).toContain(lines + '[1].detail.note');
    engine.removeItemByKey(lines, 'B');
    const stale = status(
      row('B'),
      row('B'),
      row('C'),
      field('unknown'),
      object('other'),
      collection('absent'),
    );
    expect(stale.issues.map(({ kind, path, rowKey }) => [kind, path, rowKey])).toEqual(
      [[lines, 'B'], [lines, 'C'], ['unknown'], ['other'], ['absent']].map(([path, key]) => [
        ValidationRuleName.Unavailable,
        path,
        key,
      ]),
    );
    expect(stale.errorsByPath[lines]).toHaveLength(2);
    expect(stale).toMatchObject({ valid: false, ready: false });
    engine.appendItem(lines, { price: 3 });
    expect(paths(status(collection(lines)))).toHaveLength(6);
    importStructuredData(engine, { bill: { lines: [{ price: 4 }] } }, patch);
    expect(status(row('A')).issues[0]).toMatchObject({
      kind: ValidationRuleName.Unavailable,
      rowKey: 'A',
    });
    expect(paths(status(collection(lines)))).toHaveLength(3);
  });

  it('keeps flat collisions available without silently dropping descendants', () => {
    const engine = setup({
      a: { value: '', validations: [required] },
      'a.x': { value: '', validations: [required] },
      ab: {},
    });
    const validation = new WtValidation(engine);
    expect(paths(validation.getValidationStatus(query(field('a'))))).toEqual(['a']);
    expect(paths(validation.getValidationStatus(query(object('a'))))).toEqual(['a', 'a.x']);
    expect(paths(validation.getValidationStatus({}))).toEqual(['a', 'a.x', 'ab']);
    expect(validation.validateSubtree('a').map((item) => item.path)).toEqual(['a', 'a.x']);
  });

  it('selects a live empty row even when the template has no fields', () => {
    const engine = setup({ empty: rows({}) });
    engine.appendItem('empty');
    const validation = new WtValidation(engine);
    const key = engine.getCollectionRowKey('empty', 0);
    if (!key) throw new Error('Expected a live key');
    expect(validation.getValidationStatus(query(row(key, 'empty')))).toMatchObject({
      ready: true,
      results: [],
    });
    expect(validation.getValidationStatus(query(row('missing', 'empty'))).ready).toBe(false);
    validation.destroy();
    expect(validation.getValidationStatus({}).ready).toBe(false);
    expect(new WtValidation(new WtEngine()).getValidationStatus({}).ready).toBe(false);
  });

  it('checks descriptors, selector kinds and complete grammar before running a validator', () => {
    const { validation } = invoice();
    const read = vi.fn(() => {
      throw new Error('getter invoked');
    });
    const accessor = (key: string) =>
      Object.defineProperty({}, key, { get: read, enumerable: true });
    const badQueries: unknown[] = [
      null,
      0,
      true,
      'cap',
      new Date(),
      Object.create({ scopes: [] }),
      { scopes: undefined },
      { scopes: null },
      { scopes: {} },
      { unknown: true },
      { [Symbol()]: 1 },
      accessor('scopes'),
      { scopes: Object.defineProperty([], 0, { get: read }) },
      { scopes: Object.assign([], { length: 1 }) },
      [field('cap')],
      { scopes: Object.assign([], { other: true }) },
      Object.defineProperty([], 0, { get: read }),
    ];
    for (const bad of badQueries)
      expect(() => validation.getValidationStatus(bad as ValidationQuery)).toThrow(invalid(0));
    const badScopes: unknown[] = [
      null,
      [],
      new Date(),
      Object.create(field('cap')),
      accessor('kind'),
      Object.assign(accessor('path'), { kind: 'field' }),
      Object.assign(accessor('rowKey'), collection(lines), { kind: 'row' }),
      {},
      { kind: 'other', path: 'cap' },
      'cap',
      { kind: 'field' },
      { kind: 'field', path: 1 },
      field(''),
      field('  '),
      field('bill..title'),
      field('x[01].y'),
      field('x[*].price'),
      field('x[0]'),
      field('bill'),
      object('cap'),
      object(lines),
      collection('cap'),
      row('A', 'cap'),
      { kind: 'row', path: lines },
      row(' '),
      { kind: 'row', path: lines, rowKey: 4 },
      { ...field('cap'), rowKey: 'A' },
      { ...field('cap'), extra: true },
      Object.defineProperty(field('cap'), 'extra', { value: true }),
    ];
    const check = vi.spyOn(validation, 'validateField');
    try {
      for (const bad of badScopes)
        expect(() =>
          validation.getValidationStatus(query(field('billing'), bad as ValidationScope)),
        ).toThrow(invalid(1));
      expect(() =>
        validation.getValidationStatus(['cap', field('cap')] as unknown as string[]),
      ).toThrow(invalid(1));
      expect(read).not.toHaveBeenCalled();
      expect(check).not.toHaveBeenCalled();
    } finally {
      check.mockRestore();
    }
  });

  it.each(Object.values(HiddenValueBehavior))(
    'honors %s, drafts, visibility failures and ordered issues',
    (onHide) => {
      const engine = setup({
        show: { value: true },
        'page.cost': {
          value: '',
          visibility: { rule: 'show', onHide },
          validations: [{ rule: 'false', message: 'Fail' }, required],
        },
        'page.calc': { rule: '1 / 0', visibility: { rule: 'show', onHide } },
        'other.cost': { value: 1 },
        broken: { visibility: { rule: '1 / 0 > 1', onHide } },
      });
      const validation = new WtValidation(engine);
      const page = query(object('page'));
      validation.setDraft('page.cost', drafted);
      validation.setDraft('other.cost', drafted);
      const visible = validation.getValidationStatus(page);
      expect(visible.issues.map((i) => i.kind)).toEqual(['evaluation', 'incomplete', 'invalid']);
      expect(visible.errorsByPath['page.cost']).toEqual(['Fail', 'Required', drafted.message]);
      expect(validation.getDrafts().size).toBe(2);
      engine.dispatch({ type: CommandType.SetValue, path: 'show', payload: false });
      expect(validation.getValidationStatus(page)).toMatchObject({
        valid: true,
        ready: true,
        results: [],
        issues: [],
      });
      expect(validation.getValidationStatus(query(field('broken')))).toMatchObject({
        valid: true,
        ready: false,
        issues: [{ kind: 'evaluation', path: 'broken' }],
      });
      expect(validation.getDrafts().get('other.cost')).toEqual(drafted);
    },
  );

  it('leaves unrelated dirty validators for their first read after a bulk edit', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const visits: string[] = [];
    validation.registerValidator('seen', (_, context) => {
      visits.push(context.path);
      return false;
    });
    const entry = { value: 1, validations: [{ rule: 'seen', message: 'Seen' }] };
    engine.compile({ one: entry, two: entry, three: entry });
    visits.length = 0;
    engine.execute(
      ['one', 'two', 'three'].map((path) => ({ type: CommandType.SetValue, path, payload: 2 })),
    );
    validation.getValidationStatus(query(field('two'), field('two')));
    expect(visits).toEqual(['two']);
    validation.getValidationStatus(query(field('two')));
    validation.getValidationStatus(query(field('one')));
    expect(visits).toEqual(['two', 'one']);
    expect(validation.getValidationStatus().results).toHaveLength(3);
    expect(visits).toEqual(['two', 'one', 'three']);
  });
});

describe('scoped async evidence', () => {
  it('distinguishes current, pending, stale, failed, hidden and opaque checks without global reads', async () => {
    vi.useFakeTimers();
    try {
      const engine = setup({
        show: { value: true },
        a: { value: 'a', visibility: { rule: 'show', onHide: HiddenValueBehavior.Preserve } },
        b: { value: 'b' },
        c: { value: 'c' },
        empty: rows({}),
      });
      const validation = new WtValidation(engine);
      const service = new AsyncValidationService(validation, { debounceMs: 0 });
      const read = (path = 'a') => validation.getValidationStatus(query(field(path)));
      const pass = vi.fn(async ({ path }: { path: string }) => ({ path, valid: true }));
      service.registerAsyncValidator('a', pass);
      service.registerAsyncValidator('b', pass);
      expect(validation.getValidationStatus(['a']).ready).toBe(true);
      expect(read()).toMatchObject({ valid: true, ready: false, pendingPaths: [] });
      const outside = service.validateAsync('b', 'b');
      const request = service.validateAsync('a', 'a');
      const epoch = service.getPathEpoch('a');
      expect(read()).toMatchObject({
        valid: true,
        ready: false,
        pendingPaths: ['a'],
        issues: [{ path: 'a', kind: 'pending' }],
      });
      expect(read('c').ready).toBe(true);
      expect(service.getPathEpoch('a')).toBe(epoch);
      await vi.runAllTimersAsync();
      await Promise.all([outside, request]);
      expect(read().ready).toBe(true);
      const mismatch = service.validateAsync('a', 'other');
      expect(read()).toMatchObject({ ready: false, pendingPaths: [] });
      await vi.runAllTimersAsync();
      await mismatch;
      expect(read().ready).toBe(false);
      service.registerAsyncValidator('a', async ({ path }) => ({
        path,
        valid: false,
        message: 'Denied',
      }));
      const denied = service.validateAsync('a', 'a');
      await vi.runAllTimersAsync();
      await denied;
      expect(read()).toMatchObject({ valid: false, ready: false, errorsByPath: { a: ['Denied'] } });
      service.registerAsyncValidator('a', pass);
      expect(read()).toMatchObject({ valid: true, ready: false });
      engine.dispatch({ type: CommandType.SetValue, path: 'show', payload: false });
      expect(read()).toMatchObject({ ready: true, results: [] });
      engine.dispatch({ type: CommandType.SetValue, path: 'show', payload: true });
      expect(read().ready).toBe(false);
      const opaque = {
        getResolvedResults: vi.fn(() => []),
        getPendingPaths: vi.fn(() => []),
        waitForPending: vi.fn(async () => []),
      };
      validation.setAsyncValidationSource(opaque);
      expect(read('c')).toMatchObject({ valid: true, ready: false, pendingPaths: [] });
      expect(read('empty').ready).toBe(true);
      expect(opaque.getResolvedResults).not.toHaveBeenCalled();
      expect(opaque.getPendingPaths).not.toHaveBeenCalled();
      engine.destroy();
    } finally {
      vi.useRealTimers();
    }
  });
});

it('ties completed async evidence to the generation, epoch, value, visibility and row identity', async () => {
  vi.useFakeTimers();
  const engine = setup({ items: rows({ qty: { value: 1 } }) });
  const validation = new WtValidation(engine);
  const service = new AsyncValidationService(validation, { debounceMs: 0, timeoutMs: 20 });
  const path = 'items[0].qty';
  const read = () => validation.getValidationStatus(query(field(path)));
  let late: (() => void) | undefined;
  let hold = false;
  try {
    engine.appendItem('items');
    service.registerAsyncValidator(path, async ({ path }) => {
      if (hold)
        await new Promise<void>((resolve) => {
          late = resolve;
        });
      return { path, valid: true };
    });
    async function verify() {
      const result = service.validateAsync(path, 1);
      await vi.runAllTimersAsync();
      await result;
      expect(read().ready).toBe(true);
    }
    await verify();
    const saved = engine.exportState();
    engine.importState(saved);
    expect(read().ready).toBe(false);
    await verify();
    service.registerAsyncValidator(path, async ({ path }) => ({ path, valid: true }));
    expect(read().ready).toBe(false);
    await verify();
    hold = true;
    const request = service.validateAsync(path, 1);
    await vi.advanceTimersByTimeAsync(1);
    expect(read().pendingPaths).toEqual([path]);
    engine.execute([
      { type: CommandType.RemoveItem, path: 'items', index: 0 },
      { type: CommandType.AppendItem, path: 'items' },
    ]);
    expect(engine.getCollectionRowKey('items', 0)).not.toEqual(saved.rowKeys.items?.[0]?.key);
    expect(read()).toMatchObject({ valid: true, ready: false, pendingPaths: [] });
    const revision = validation.getValidationStatusRevision();
    late?.();
    await request;
    await vi.runAllTimersAsync();
    expect(validation.getValidationStatusRevision()).toBe(revision);
    expect(read().ready).toBe(false);
    const timeout = service.validateAsync(path, 1);
    await vi.runAllTimersAsync();
    await timeout;
    expect(read()).toMatchObject({
      valid: false,
      ready: false,
      errorsByPath: { [path]: ['Async validation timed out'] },
    });
    late?.();
    engine.compile({ items: rows({ qty: { value: 1 } }) });
    engine.appendItem('items');
    expect(read()).toMatchObject({ valid: true, ready: false });
  } finally {
    engine.destroy();
    vi.useRealTimers();
  }
});

it('checks the captured array value even when the caller or validator changes its own copy', async () => {
  const engine = setup({ tags: { value: ['X'] } });
  const validation = new WtValidation(engine);
  const service = new AsyncValidationService(validation, { debounceMs: 0 });
  const list = ['X'];
  service.registerAsyncValidator('tags', async ({ path, value }) => {
    if (Array.isArray(value)) value.length = 0;
    return { path, valid: true };
  });
  service.registerAsyncValidator('tags', async ({ path, value }) => ({
    path,
    valid: Array.isArray(value) && value[0] === 'X',
  }));
  const request = service.validateAsync('tags', list);
  list[0] = 'Y';
  await request;
  expect(validation.getValidationStatus({}).ready).toBe(true);
  expect(engine.exportState().values.tags).toEqual(['X']);
  engine.destroy();
});

it('deduplicates missing non-row scopes for the same absent path', () => {
  const engine = setup({ a: { value: 1 } });
  const validation = new WtValidation(engine);
  const status = validation.getValidationStatus({
    scopes: [
      { kind: 'field', path: 'missing' },
      { kind: 'object', path: 'missing' },
      { kind: 'collection', path: 'missing' },
    ],
  });
  expect(status.results).toHaveLength(1);
  expect(status.errorsByPath.missing).toHaveLength(1);
  expect(status.issues).toHaveLength(1);
  engine.destroy();
});
