import { forbiddenImports } from './consumer-exports.mjs';

const adapterSmokeScript = `
function checkObservation(core, other, react, entries) {
  for (const [entry, mod] of Object.entries(entries)) {
    for (const { entry: from, name } of ${JSON.stringify(forbiddenImports)}) {
      if (from === entry && name in mod) throw new Error(entry + ' leaks ' + name);
    }
  }
  const adapters = [entries['@welltaut/core/adapter'], entries['welltaut/adapter']];
  const engine = new core.WtEngine();
  const validation = new other.WtValidation(engine);
  for (const adapter of adapters) {
    const undo = adapter.captureFunctionRegistryRollback(engine);
    if (typeof undo !== 'function') throw new Error('Missing registry rollback');
    undo();
  }
  const bare = [];
  const paired = [];
  const values = [];
  const stops = adapters.map(adapter =>
    adapter.subscribeAdapter(engine, event => paired.push(event), validation));
  stops.push(react.subscribeEngine(engine, () => bare.push(react.getEngineSnapshot(engine))));
  stops.push(engine.subscribe(change => values.push(change)));
  const read = () => adapters[0].getAdapterSnapshot(engine, validation);
  if (read().version !== 0 || react.getEngineSnapshot(engine) !== 0) throw new Error('Initial clock');
  engine.compile({ qty: { value: 2 }, total: { value: 4 } });
  const initial = read();
  if (!Object.isFrozen(initial) || read() !== initial || !paired[0].compiled ||
      initial !== adapters[1].getAdapterSnapshot(engine, validation)) throw new Error('Unstable adapter snapshot');
  engine.dispatch({ type: core.CommandType.PatchMetadata, path: 'total', payload: { rule: 'qty * 2' } });
  if (bare.join() !== '1,2' || values.length || paired.length !== 4 || paired[2] !== paired[3] ||
      paired[2].snapshot !== read() || paired[2].changeSet || !paired[2].draftChange?.schemaOnly ||
      initial.state !== read().state || initial.schema + 1 !== read().schema) throw new Error('M6 metadata');
  const before = read();
  const command = { type: core.CommandType.SetValue, path: 'qty', payload: 4 };
  engine.withPreview([command], () => {
    if (read() !== before) throw new Error('Preview leaked a snapshot');
    try { stops[0](); } catch (error) {
      if (error.code === core.ErrorCode.InvalidCommand && error.details.reason === 'previewMutation') return;
    }
    throw new Error('Preview detached a listener');
  });
  const change = engine.dispatch(command);
  if (paired.length !== 6 || paired[4].changeSet !== change || values[0] !== change ||
      !Object.isFrozen(paired[4]) || read().version !== 3) throw new Error('Torn value event');
  validation.setDraft('qty', { text: '4.', message: 'Incomplete' });
  if (paired.length !== 8 || bare.length !== 3 || values.length !== 1 ||
      paired[6].draftChange.kind !== 'edit') throw new Error('Draft update');
  for (const stop of stops) { stop(); stop(); }
  engine.dispatch({ ...command, payload: 6 });
  if (paired.length !== 8 || bare.length !== 3 || react.getEngineSnapshot(engine) !== 4)
    throw new Error('Unobserved state or stale registration');
  engine.destroy();
}

function checkAngularOrder(runtime) {
  const service = new runtime.WtEngineService();
  service.compile({ items: { collection: { itemSchema: {} } } });
  service.appendItem('items');
  service.appendItem('items');
  const numeric = service.collectionRowKeys('items');
  const display = service.collectionRowKeys('items', 'presentation');
  const before = numeric();
  const observed = [];
  const stop = service.changes$.subscribe(change => observed.push(change));
  service.moveItemByKey('items', before[1], 0);
  if (numeric() !== before || display()[0] !== before[1] || observed.length !== 1)
    throw new Error('Angular collection observation');
  stop.unsubscribe();
  service.ngOnDestroy();
}


function checkDecimalRegistry(core, other) {
  const registry = other.FunctionRegistry.createWithBuiltins();
  const engine = new core.WtEngine({
    registry, defaultPrecision: core.PrecisionMode.Decimal, decimal: { maxScale: 3, divisionScale: 2 },
  });
  engine.compile({
    total: { rule: 'SUM(0.1, 0.2)' },
    root: { rule: 'ROUND(SQRT(1.552), 1)' },
    choice: { rule: 'IF(true, AVG(0.2, 0.4), 1 / 0)' },
  });
  const { values, errors } = engine.exportState();
  if (values.total !== '0.3' || values.root !== '1.2' || values.choice !== '0.3' || Object.keys(errors).length) {
    throw new Error('Decimal registry interop failed: ' + JSON.stringify({ values, errors }));
  }
  engine.destroy();
}

function checkErrorBranding(core, other) {
  const protocolError = new other.WtProtocolError(other.ErrorCode.InvalidCommand, 'bad command');
  if (!(protocolError instanceof core.WtProtocolError)) {
    throw new Error('Cross-format WtProtocolError instanceof check failed');
  }
  const decimalError = new other.DecimalError(other.ErrorCode.EvalNumericOverflow, 'overflow');
  if (decimalError.name !== 'DecimalError' || !(decimalError instanceof core.DecimalError)) {
    throw new Error('Cross-format DecimalError instanceof check failed');
  }
}

function checkPatterns(core, api) {
  const assert = require('node:assert/strict');
  const registry = api.FunctionRegistry.createWithBuiltins();
  const match = registry.get(api.FunctionName.Match);
  registry.register({ ...match, name: 'RX' });
  const engine = new core.WtEngine({ registry });
  const original = globalThis.RegExp;
  let calls = 0;
  function reject() {
    calls++;
    throw new Error('Unexpected native RegExp while matching');
  }
  try {
    globalThis.RegExp = new Proxy(original, { apply: reject, construct: reject });
    assert.deepEqual(api.checkPattern('['), { ok: false, reason: 'syntax', offset: 1 });
    assert.deepEqual(api.testPattern('aa', 'a*a+'), { ok: true, value: true });
    assert.deepEqual(match.evaluate(['aa', '(a|aa)+b']), { ok: true, value: false });
    assert.equal(api.testPattern('a'.repeat(16385), '').error.patternProblem, 'input');
    const schema = { result: { rule: "true || RX('a', '(?=a)')" } };
    const lint = core.lintSchema(schema, { registry });
    assert(lint.issues.some(issue => issue.code === api.SchemaLintCode.PatternInvalid));
    assert.throws(() => engine.compile(schema), error =>
      error.code === api.ErrorCode.CompileInvalidSyntax && error.details.reason === 'unsupported');
    engine.compile({ p: { value: '[' }, result: { rule: "RX('aa', p)" } });
    assert.equal(engine.exportState().errors.result.patternProblem, 'syntax');
    engine.dispatch({ type: api.CommandType.SetValue, path: 'p', payload: '(a?)*b' });
    assert.equal(engine.exportState().values.result, false);
    assert.equal(calls, 0);
  } finally {
    globalThis.RegExp = original;
    engine.destroy();
  }
}

function checkCompiler(core, compiler) {
  const assert = require('node:assert/strict');
  assert.equal(typeof compiler.compileJsonSchema, 'function');
  assert.equal('compileJsonSchema' in core, false);
  const result = compiler.compileJsonSchema({
    type: 'object', additionalProperties: false, required: ['qty'],
    properties: {
      qty: { type: 'integer' },
      sku: { type: 'string', pattern: '^A+$' },
      double: { type: 'number', 'x-welltaut': { rule: 'qty * 2' } },
    },
  });
  assert.equal(result.ok, true);
  const { coreSchema, check } = result.value;
  assert(Object.isFrozen(coreSchema));
  assert.equal(check({})[0].instancePointer, '/qty');
  assert.equal(check({ qty: 1.2 })[0].code, 'type');
  assert.equal(check({ qty: 1, sku: 'X' })[0].code, 'pattern');
  const engine = new core.WtEngine();
  engine.compile(coreSchema);
  core.importStructuredData(engine, { qty: 3, sku: 'AA' }, { mode: 'replace' });
  const output = core.toStructuredData(engine);
  assert.equal(output.double, 6);
  assert.deepEqual(check(output), []);
  engine.destroy();
}

function checkValidationScopes(core, api) {
  const assert = require('node:assert/strict');
  const engine = new core.WtEngine();
  const validation = new api.WtValidation(engine);
  engine.compile({
    items: { collection: { itemSchema: { qty: { value: 1 } } } },
    'page.title': { value: 'Quote' },
  });
  engine.appendItem('items');
  const key = engine.getCollectionRowKey('items', 0);
  const path = 'items[0].qty';
  const request = { scopes: [
    { kind: 'row', path: 'items', rowKey: key },
    { kind: 'collection', path: 'items' },
    { kind: 'object', path: 'page' },
    { kind: 'field', path },
  ] };
  const status = validation.getValidationStatus(request);
  assert.deepEqual(status.results.map(result => result.path), [path, 'items', 'page.title']);
  assert.equal(status.ready, true);
  assert(Object.isFrozen(status));
  assert.throws(() => validation.getValidationStatus({ scopes: [{}] }),
    error => error instanceof core.WtProtocolError && error.details.reason === 'scope');
  const remote = new core.AsyncValidationService(validation);
  remote.registerAsyncValidator(path, async () => ({ path, valid: true }));
  assert.equal(validation.getValidationStatus(request).ready, false);
  assert.equal(validation.getValidationStatus([path]).ready, true);
  assert.equal(validation.getValidationStatus({ scopes: [{ kind: 'object', path: 'page' }] }).ready, true);
  const before = engine.exportState();
  const revision = validation.getValidationStatusRevision();
  const edit = { type: core.CommandType.SetValue, path, payload: 3 };
  const expired = validation.withPreview([edit], (view, changes) => {
    assert.equal(view.explain(path).value, 3);
    assert.equal(changes.changes[path], 3);
    const staged = view.getValidationStatus(request);
    assert.equal(staged.ready, false);
    assert.equal(staged.valid, true);
    assert.deepEqual(staged.pendingPaths, []);
    assert.deepEqual(staged.unverifiedPaths, [path]);
    assert(Object.isFrozen(staged.unverifiedPaths));
    assert.throws(() => validation.getValidationStatus(request),
      { code: core.ErrorCode.TransactionAlreadyActive, details: { operation: 'getValidationStatus' } });
    assert.throws(() => remote.cancelAllPending(),
      { code: api.ErrorCode.InvalidCommand, details: { reason: 'previewMutation' } });
    return view.getValidationStatus;
  });
  assert.throws(expired, { code: core.ErrorCode.InvalidCommand });
  assert.throws(() => engine.withPreview([], () => validation.registerValidator('late', () => true)),
    error => error instanceof core.WtProtocolError && error.details.reason === 'previewMutation');
  assert.equal(validation.hasValidator('late'), false);
  assert.equal(validation.getValidationStatusRevision(), revision);
  assert.deepEqual(engine.exportState(), before);
  validation.registerValidator('impure', (_, context) => context.engine.isCompiled());
  const patch = { type: core.CommandType.PatchMetadata, path, payload: {
    validations: [{ rule: 'impure', message: 'Unverifiable', severity: 'warning' }],
  } };
  const problem = validation.withPreview([patch], view => view.getValidationStatus([path]));
  assert.equal(problem.results[0].errors[0].code, core.ErrorCode.PreviewValidator);
  engine.destroy();
}

function checkStructured(core, api) {
  const assert = require('node:assert/strict');
  const engine = new core.WtEngine();
  engine.compile({
    'group.name': {},
    items: { collection: { itemSchema: {
      amount: { precision: core.PrecisionMode.Decimal },
      twice: { rule: 'amount * 2' },
    } } },
  });
  const input = { items: [{ amount: '10.50' }, { amount: '2' }] };
  api.importStructuredData(engine, input, { mode: 'replace' });
  const [a, b] = engine.getPresentationRows('items');
  engine.moveItemByKey('items', b.key, 0);
  const full = api.toStructuredData(engine);
  assert.deepEqual(full, { items: [{ amount: '2', twice: '4' }, { amount: '10.5', twice: '21' }] });
  assert(Object.isFrozen(full.items[0]));
  assert.throws(() => api.importStructuredData(engine, full, { mode: 'replace' }),
    error => error instanceof api.WtProtocolError &&
      error.code === core.ErrorCode.ReadOnlyComputedField && error.details.pointer === '/items/0/twice');
  const snapshot = engine.exportState();
  // The planner and the engine's decimal arithmetic can come from different module formats.
  assert.throws(() => api.importStructuredData(engine, { items: [{ amount: '1e-' }] }, { mode: 'patch' }),
    error => error instanceof core.WtProtocolError && error.code === api.ErrorCode.InvalidCommand &&
      error.details.reason === 'decimal' && error.details.pointer === '/items/0/amount');
  assert.deepEqual(engine.exportState(), snapshot);
  const change = api.importStructuredData(engine, { group: {} }, { mode: 'patch' });
  assert.deepEqual(change.presenceChangedPaths, ['group']);
  assert(Object.isFrozen(change.presenceChangedPaths));
  const inputs = core.toStructuredData(engine, { includeComputed: false });
  assert.deepEqual(inputs, { group: {}, items: [{ amount: '2' }, { amount: '10.5' }] });
  api.importStructuredData(engine, inputs, { mode: 'replace' });
  assert(engine.getCollectionRows('items').every(row => row.key !== a.key && row.key !== b.key));
  engine.importState(snapshot);
  assert.deepEqual(api.toStructuredData(engine), full);
  engine.destroy();
}

function checkOrder(core, adapter) {
  const engine = new core.WtEngine();
  const validation = new core.WtValidation(engine);
  adapter.compileWithExtensions(validation, {
    items: { collection: { itemSchema: { rank: { rule: '$position' }, input: { value: 1 } } } },
  }, { positionBindings: true });
  const rows = [{ key: 'a', index: 0 }, { key: 'c', index: 8 }];
  engine.importState({ version: 1, values: {}, errors: {}, rowKeys: { items: rows } });
  const before = engine.getPresentationRows('items');
  const cmd = { type: core.CommandType.MoveItem, path: 'items', rowKey: 'c', toPosition: 0 };
  const keys = engine.withPreview([cmd], view => view.getPresentationRows('items').map(r => r.key));
  if (keys.join() !== 'c,a' || before !== engine.getPresentationRows('items')) throw new Error('Preview leaked row order');
  const result = engine.moveItemByKey('items', 'c', 0);
  if (result.orderChangedPaths?.join() !== 'items') throw new Error('Missing order notification');
  engine.dispatch({ type: core.CommandType.Delete, path: 'items[0].input' });
  const saved = engine.exportState();
  if (saved.version !== 2 || saved.order.items.join() !== 'c,a' || saved.rowKeys.items[0].index !== 0 ||
      saved.presentContainers.join() !== 'items' || saved.values['items[8].rank'] !== 0) throw new Error('Invalid V2 snapshot');
  engine.moveItemByKey('items', 'a', 0);
  engine.importState(saved);
  if (engine.getPresentationRows('items')[0].key !== 'c' || 'items[0].input' in engine.exportState().values)
    throw new Error('V2 restore lost order or refilled a deleted input');
  engine.destroy();
}

function checkAdapter(core, adapter) {
  checkPatterns(core, core);
  checkStructured(core, core);
  checkValidationScopes(core, core);
  checkOrder(core, adapter);
  const schema = { amount: { value: 1, validations: [{ rule: 'positive', message: 'Positive' }] } };
  const engine = new core.WtEngine();
  const validation = new core.WtValidation(engine);
  adapter.compileWithExtensions(validation, schema, {
    validators: [['positive', value => value > 0]],
  });
  if (!validation.validateField('amount').valid) throw new Error('Missing compile validator');
  if (!adapter.hasValidationRule(validation, 'amount', 'positive')) throw new Error('Missing rule');
  const amount = engine.withPreview(
    [{ type: core.CommandType.SetValue, path: 'amount', payload: 3 }],
    (view) => view.explain('amount').value,
  );
  if (amount !== 3 || engine.explain('amount').value !== 1) throw new Error('Preview isolation failed');
  const events = [];
  const offDraft = adapter.subscribeToDraftChanges(validation, change => events.push(change.kind));
  const offReset = adapter.subscribeToEditReset(validation, 'amount', () => events.push('editor'));
  validation.setDraft('amount', { text: '-', message: 'Incomplete' });
  const history = new core.EngineHistory(engine);
  history.attach();
  engine.dispatch({ type: core.CommandType.SetValue, path: 'amount', payload: 2 });
  offDraft();
  offReset();
  if (events.join() !== 'edit,reset,editor') throw new Error('Incorrect adapter draft events');
  const next = new core.WtEngine();
  next.compile(schema);
  adapter.restoreOwnedState(next, engine.exportState());
  if (next.exportState().values.amount !== 2) throw new Error('Adapter state restoration failed');
  let restoredAmount;
  let disposed = 0;
  adapter.attachRestoredPlugins(next, [{
    name: 'observe',
    init() {},
    onCompile(_, view) { restoredAmount = view.getValue('amount')?.value; },
    onDestroy() { disposed++; },
  }]);
  if (restoredAmount !== 2) throw new Error('Adapter plugin restoration failed');
  adapter.rebindOwnedHistory(history, next, 'restore');
  if (!history.undo() || next.exportState().values.amount !== 1) throw new Error('History rebind failed');
  adapter.migrateHistoryToEngine(history, { kind: core.MigrationPolicyKind.Clear }, () => engine);
  if (history.canUndo() || history.canRedo()) throw new Error('History migration failed');
  history.detach();
  next.destroy();
  if (disposed !== 1) throw new Error('Adapter plugin disposal failed');
  engine.destroy();
}

function checkNumericEditor(runtime, service) {
  const price = service.withPreview([], (view) => view.explain('price').value);
  if (price !== 25) throw new Error('Angular preview failed');
  const editor = runtime.createWtNumericEditor(service, 'price');
  editor.input('25.00');
  if (editor.text() !== '25.00') throw new Error('Numeric editor formatting failed');
  service.setValue('price', 25);
  if (editor.text() !== '25') throw new Error('Numeric editor reset failed');
}
`;

export const consumerEsmSmokeScript = [
  "import '@angular/compiler';",
  "import { createRequire } from 'node:module';",
  "import fs from 'node:fs';",
  "import path from 'node:path';",
  "import { Injector, runInInjectionContext } from '@angular/core';",
  "import { JSDOM } from 'jsdom';",
  "import React from 'react';",
  "import ReactDOM from 'react-dom';",
  "import { createRoot } from 'react-dom/client';",
  "import * as coreEsm from '@welltaut/core';",
  "import * as compilerEsm from '@welltaut/json-schema';",
  "import * as adapterEsm from '@welltaut/core/adapter';",
  "import * as unscopedEsm from 'welltaut';",
  "import * as unscopedAdapterEsm from 'welltaut/adapter';",
  "import * as reactEsm from '@welltaut/react';",
  "import * as ngEsm from '@welltaut/angular';",
  "import * as ngTransformEsm from '@welltaut/angular/schema-transform';",
  "import * as ngRuntimeEsm from '@welltaut/angular/runtime';",
  '',
  'const require = createRequire(import.meta.url);',
  adapterSmokeScript,
  `for (const api of [coreEsm, unscopedEsm, require('@welltaut/core'), require('welltaut')]) {
    if (api.compareDecimal('9007199254740993', '9007199254740992') !== 1) throw new Error('Inexact decimal comparison');
  }`,
  'checkCompiler(coreEsm, compilerEsm);',
  "checkCompiler(require('welltaut'), compilerEsm);",
  "checkCompiler(coreEsm, require('@welltaut/json-schema'));",
  "checkPatterns(coreEsm, require('welltaut'));",
  "checkPatterns(require('@welltaut/core'), unscopedEsm);",
  "checkValidationScopes(coreEsm, require('welltaut'));",
  "checkValidationScopes(require('@welltaut/core'), unscopedEsm);",
  "checkStructured(coreEsm, require('welltaut'));",
  "checkStructured(require('@welltaut/core'), unscopedEsm);",
  `const publicEsm = {
    '@welltaut/core': coreEsm, welltaut: unscopedEsm,
    '@welltaut/core/adapter': adapterEsm, 'welltaut/adapter': unscopedAdapterEsm,
    '@welltaut/react': reactEsm, '@welltaut/angular': ngEsm, '@welltaut/angular/runtime': ngRuntimeEsm,
  };
  const mixed = {
    ...publicEsm, '@welltaut/core/adapter': require('@welltaut/core/adapter'), 'welltaut/adapter': require('welltaut/adapter'),
  };
  for (const core of [coreEsm, require('welltaut')]) {
    for (const entries of [publicEsm, mixed]) checkObservation(core, require('@welltaut/core'), reactEsm, entries);
  }
  checkObservation(require('@welltaut/core'), unscopedEsm, require('@welltaut/react'), publicEsm);
  checkAngularOrder(ngRuntimeEsm);`,
  'checkAdapter(coreEsm, adapterEsm);',
  'checkAdapter(unscopedEsm, unscopedAdapterEsm);',
  "checkAdapter(unscopedEsm, require('welltaut/adapter'));",
  "checkAdapter(coreEsm, require('@welltaut/core/adapter'));",
  "checkAdapter(require('@welltaut/core'), adapterEsm);",
  "checkDecimalRegistry(coreEsm, require('@welltaut/core'));",
  "checkDecimalRegistry(require('@welltaut/core'), coreEsm);",
  "checkErrorBranding(coreEsm, require('@welltaut/core'));",
  "checkErrorBranding(require('@welltaut/core'), coreEsm);",
  'const realCwd = fs.realpathSync(process.cwd());',
  "for (const id of ['@welltaut/core/package.json', '@welltaut/json-schema/package.json', 'welltaut/package.json', '@welltaut/react/package.json', '@welltaut/angular/package.json', '@welltaut/angular/runtime']) {",
  '  const resolved = fs.realpathSync(require.resolve(id));',
  '  if (!resolved.startsWith(realCwd)) {',
  "    throw new Error('Resolved ' + id + ' outside isolated consumer dir: ' + resolved);",
  '  }',
  '}',
  "const corePkgPath = fs.realpathSync(require.resolve('@welltaut/core/package.json'));",
  "const corePkg = require('@welltaut/core/package.json');",
  "const changelogPath = path.join(path.dirname(corePkgPath), 'CHANGELOG.md');",
  'const hasChangelog = fs.existsSync(changelogPath) && fs.readFileSync(changelogPath, "utf8").includes(corePkg.version);',
  'if (!hasChangelog) throw new Error("Missing packaged CHANGELOG.md entry for " + corePkg.version);',
  '',
  'const engine = new coreEsm.WtEngine();',
  'const validation = new coreEsm.WtValidation(engine);',
  "engine.compile({ a: { value: 2 }, sum: { rule: 'a + 3', validations: [{ rule: 'value > 0', message: 'positive' }] } });",
  "const sumNode = engine.getBlackboard().get('sum');",
  "if (sumNode?.kind !== 'value' || sumNode.value !== 5 || !validation.validateField('sum').valid) {",
  "  throw new Error('Core ESM check failed');",
  '}',
  'validation.destroy();',
  'engine.destroy();',
  '',
  'const unscopedEngine = new unscopedEsm.WtEngine();',
  "unscopedEngine.compile({ a: { value: 2 }, sum: { rule: 'a + 3' } });",
  "if (unscopedEngine.getBlackboard().get('sum')?.kind !== 'value') throw new Error('Unscoped welltaut ESM check failed');",
  'unscopedEngine.destroy();',
  '',
  'for (const mod of [ngEsm, ngTransformEsm]) {',
  '  const tx = new mod.SchemaTransform();',
  "  const res = tx.transform({ version: '1.0', fields: { x: { type: 'number', value: 1, visibility: { rule: 'x > 0' } } } });",
  "  if (!res.coreSchema.x?.visibility) throw new Error('Angular SchemaTransform check failed');",
  '}',
  '',
  'const dom = new JSDOM(\'<!doctype html><html><body><div id="root"></div></body></html>\');',
  'Object.assign(globalThis, { window: dom.window, document: dom.window.document });',
  'const container = document.getElementById("root");',
  'const root = createRoot(container);',
  "const sampleSchema = { version: '1.0', fields: { price: { type: 'number', value: 25 }, qty: { type: 'number', value: 4 }, total: { type: 'computed', rule: 'price * qty' } } };",
  'ReactDOM.flushSync(() => {',
  '  root.render(',
  '    React.createElement(',
  '      reactEsm.WtForm,',
  '      { schema: sampleSchema, onValidSubmit: () => {} },',
  "      React.createElement(reactEsm.WtField, { path: 'price' }),",
  "      React.createElement(reactEsm.WtField, { path: 'total' }),",
  '    ),',
  '  );',
  '});',
  'const renderedTotal = container.querySelector(\'[data-wt-computed="total"]\')?.textContent;',
  "if (renderedTotal !== '100') throw new Error('React ESM runtime check failed: ' + renderedTotal);",
  'root.unmount();',
  '',
  'const injector = Injector.create({',
  '  providers: ngRuntimeEsm.provideWtForm().map((p) => (typeof p === "function" ? { provide: p, useClass: p, deps: [] } : p)),',
  '});',
  'const ngEngine = injector.get(ngRuntimeEsm.WtEngineService);',
  'const ngForm = runInInjectionContext(injector, () => new ngRuntimeEsm.WtFormService());',
  'ngForm.createForm(sampleSchema);',
  "if (ngEngine.getValue('total') !== 100) throw new Error('Angular ESM runtime check failed');",
  'checkNumericEditor(ngRuntimeEsm, ngEngine);',
  "const decimalSchema = { version: '2', fields: { price: { type: 'number', value: '100000000000000000001.25', precision: coreEsm.PrecisionMode.Decimal }, total: { type: 'computed', rule: 'price * 4' } } };",
  'const exact = new coreEsm.WtEngine();',
  'exact.compile(decimalSchema);',
  'const exactState = JSON.parse(JSON.stringify(exact.exportState()));',
  'const restored = new coreEsm.WtEngine();',
  'restored.compile(decimalSchema);',
  'restored.importState(exactState);',
  "if (restored.getBlackboard().get('total')?.value !== '400000000000000000005') throw new Error('Decimal round trip failed');",
  'ngForm.createForm(decimalSchema);',
  "if (ngEngine.getValue('total') !== '400000000000000000005') throw new Error('Angular exact runtime check failed');",
  "const exactContainer = document.createElement('div');",
  'const exactRoot = createRoot(exactContainer);',
  "ReactDOM.flushSync(() => { exactRoot.render(React.createElement(reactEsm.WtForm, { schema: decimalSchema, onValidSubmit: () => {} }, React.createElement(reactEsm.WtField, { path: 'price' }), React.createElement(reactEsm.WtField, { path: 'total' }))); });",
  "if (exactContainer.querySelector('input')?.value !== '100000000000000000001.25' || exactContainer.querySelector('[data-wt-computed]')?.textContent !== '400000000000000000005') throw new Error('React exact runtime check failed');",
  'exactRoot.unmount();',
  'restored.destroy();',
  'exact.destroy();',
  'ngForm.ngOnDestroy();',
  'ngEngine.ngOnDestroy();',
  '',
  "console.log('PASS');",
].join('\n');

export const consumerCjsSmokeScript = [
  "require('@angular/compiler');",
  "const fs = require('node:fs');",
  "const { Injector, runInInjectionContext } = require('@angular/core');",
  "const { JSDOM } = require('jsdom');",
  "const React = require('react');",
  "const ReactDOM = require('react-dom');",
  "const { createRoot } = require('react-dom/client');",
  "const coreCjs = require('@welltaut/core');",
  "const adapterCjs = require('@welltaut/core/adapter');",
  adapterSmokeScript,
  "checkCompiler(coreCjs, require('@welltaut/json-schema'));",
  'checkAdapter(coreCjs, adapterCjs);',
  "const unscopedCjs = require('welltaut');",
  "const unscopedAdapterCjs = require('welltaut/adapter');",
  'checkAdapter(unscopedCjs, unscopedAdapterCjs);',
  "const reactCjs = require('@welltaut/react');",
  "const ngCjs = require('@welltaut/angular');",
  "const ngTransformCjs = require('@welltaut/angular/schema-transform');",
  "const ngRuntimeCjs = require('@welltaut/angular/runtime');",
  `checkObservation(coreCjs, unscopedCjs, reactCjs, {
    '@welltaut/core': coreCjs, welltaut: unscopedCjs,
    '@welltaut/core/adapter': adapterCjs, 'welltaut/adapter': unscopedAdapterCjs,
    '@welltaut/react': reactCjs, '@welltaut/angular': ngCjs, '@welltaut/angular/runtime': ngRuntimeCjs,
  });
  checkAngularOrder(ngRuntimeCjs);`,
  '',
  'const realCwd = fs.realpathSync(process.cwd());',
  "for (const id of ['@welltaut/core', '@welltaut/json-schema', '@welltaut/core/adapter', 'welltaut', 'welltaut/adapter', '@welltaut/react', '@welltaut/angular', '@welltaut/angular/schema-transform', '@welltaut/angular/runtime']) {",
  '  const resolved = fs.realpathSync(require.resolve(id));',
  '  if (!resolved.startsWith(realCwd)) {',
  "    throw new Error('Resolved ' + id + ' outside isolated consumer dir: ' + resolved);",
  '  }',
  '}',
  '',
  'const engine = new coreCjs.WtEngine();',
  'const validation = new coreCjs.WtValidation(engine);',
  "engine.compile({ a: { value: 2 }, sum: { rule: 'a + 3', validations: [{ rule: 'value > 0', message: 'positive' }] } });",
  "const sumNode = engine.getBlackboard().get('sum');",
  "if (sumNode?.kind !== 'value' || sumNode.value !== 5 || !validation.validateField('sum').valid) {",
  "  throw new Error('Core CJS check failed');",
  '}',
  'validation.destroy();',
  'engine.destroy();',
  '',
  'const unscopedEngine = new unscopedCjs.WtEngine();',
  "unscopedEngine.compile({ a: { value: 2 }, sum: { rule: 'a + 3' } });",
  "if (unscopedEngine.getBlackboard().get('sum')?.kind !== 'value') throw new Error('Unscoped welltaut CJS check failed');",
  'unscopedEngine.destroy();',
  '',
  'for (const mod of [ngCjs, ngTransformCjs]) {',
  '  const tx = new mod.SchemaTransform();',
  "  const res = tx.transform({ version: '1.0', fields: { x: { type: 'number', value: 1, visibility: { rule: 'x > 0' } } } });",
  "  if (!res.coreSchema.x?.visibility) throw new Error('Angular CJS SchemaTransform check failed');",
  '}',
  '',
  'const dom = new JSDOM(\'<!doctype html><html><body><div id="root"></div></body></html>\');',
  'Object.assign(globalThis, { window: dom.window, document: dom.window.document });',
  'const container = document.getElementById("root");',
  'const root = createRoot(container);',
  "const sampleSchema = { version: '1.0', fields: { price: { type: 'number', value: 25 }, qty: { type: 'number', value: 4 }, total: { type: 'computed', rule: 'price * qty' } } };",
  'ReactDOM.flushSync(() => {',
  '  root.render(',
  '    React.createElement(',
  '      reactCjs.WtForm,',
  '      { schema: sampleSchema, onValidSubmit: () => {} },',
  "      React.createElement(reactCjs.WtField, { path: 'price' }),",
  "      React.createElement(reactCjs.WtField, { path: 'total' }),",
  '    ),',
  '  );',
  '});',
  'const renderedTotal = container.querySelector(\'[data-wt-computed="total"]\')?.textContent;',
  "if (renderedTotal !== '100') throw new Error('React CJS runtime check failed: ' + renderedTotal);",
  'root.unmount();',
  '',
  'const injector = Injector.create({',
  '  providers: ngRuntimeCjs.provideWtForm().map((p) => (typeof p === "function" ? { provide: p, useClass: p, deps: [] } : p)),',
  '});',
  'const ngEngine = injector.get(ngRuntimeCjs.WtEngineService);',
  'const ngForm = runInInjectionContext(injector, () => new ngRuntimeCjs.WtFormService());',
  'ngForm.createForm(sampleSchema);',
  "if (ngEngine.getValue('total') !== 100) throw new Error('Angular CJS runtime check failed');",
  'checkNumericEditor(ngRuntimeCjs, ngEngine);',
  "const decimalSchema = { version: '2', fields: { price: { type: 'number', value: '100000000000000000001.25', precision: coreCjs.PrecisionMode.Decimal }, total: { type: 'computed', rule: 'price * 4' } } };",
  'const exact = new coreCjs.WtEngine();',
  'exact.compile(decimalSchema);',
  'const exactState = JSON.parse(JSON.stringify(exact.exportState()));',
  'const restored = new coreCjs.WtEngine();',
  'restored.compile(decimalSchema);',
  'restored.importState(exactState);',
  "if (restored.getBlackboard().get('total')?.value !== '400000000000000000005') throw new Error('Decimal round trip failed');",
  'ngForm.createForm(decimalSchema);',
  "if (ngEngine.getValue('total') !== '400000000000000000005') throw new Error('Angular exact runtime check failed');",
  "const exactContainer = document.createElement('div');",
  'const exactRoot = createRoot(exactContainer);',
  "ReactDOM.flushSync(() => { exactRoot.render(React.createElement(reactCjs.WtForm, { schema: decimalSchema, onValidSubmit: () => {} }, React.createElement(reactCjs.WtField, { path: 'price' }), React.createElement(reactCjs.WtField, { path: 'total' }))); });",
  "if (exactContainer.querySelector('input')?.value !== '100000000000000000001.25' || exactContainer.querySelector('[data-wt-computed]')?.textContent !== '400000000000000000005') throw new Error('React exact runtime check failed');",
  'exactRoot.unmount();',
  'restored.destroy();',
  'exact.destroy();',
  'ngForm.ngOnDestroy();',
  'ngEngine.ngOnDestroy();',
  '',
  "console.log('PASS');",
].join('\n');
