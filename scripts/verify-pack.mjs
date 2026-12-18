import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

const packageDirs = ['packages/core', 'packages/json-schema', 'packages/angular', 'packages/react', 'packages/welltaut'];
const expectedRepositoryUrl = 'https://github.com/Aliif-Software/welltaut';
const consumerTempPrefix = 'wt-consumer-';
const consumerSmokeOk = 'PASS';

const consumerPeerPackages = [
  'react@19.3.1',
  'react-dom@19.3.1',
  '@types/react@19.3.3',
  '@types/react-dom@19.3.0',
  '@angular/core@22.3.0',
  '@angular/common@22.3.0',
  '@angular/compiler@22.3.0',
  '@angular/forms@22.3.0',
  'rxjs@7.8.2',
  'typescript@6.0.3',
  'jsdom@31.0.1',
];

// M6 keeps the published helpers. The old React bookkeeping and Core's
// implementation symbols must remain unreachable through all public entries.
const privateObservation = [
  'bumpEngineVersion', 'registerEngineNotifier', 'notifyEngineListeners', 'subscribeSchemaChanges',
  'publishEngineStoreSnapshot', 'publishValidationStoreSnapshot', 'publishIfUnpublishedChange',
  'subscribeEngineStructure', 'getEngineStoreSnapshot', 'EngineStoreSnapshot',
  'registerEngineValidation', 'subscribeEngineField', 'subscribeCollection', 'EngineSignals',
  'AdapterPublisher', 'ENGINE_INTERNAL_HOST', 'NOTIFY_VALIDATION_STATUS', 'STAGE_ASYNC',
];
const observationEntries = [
  '@welltaut/core', 'welltaut', '@welltaut/core/adapter', 'welltaut/adapter',
  '@welltaut/react', '@welltaut/angular', '@welltaut/angular/runtime',
];
const adapterOnly = ['AdapterSnapshot', 'AdapterEvent', 'getAdapterSnapshot', 'subscribeAdapter'];
const forbiddenImports = observationEntries.flatMap((entry) =>
  [...privateObservation, ...(entry.endsWith('/adapter') ? [] : adapterOnly)]
    .map((name) => ({ entry, name })),
);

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

const consumerEsmSmokeScript = [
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

const consumerCjsSmokeScript = [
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

const oldLabels = `{
  [CommandType.SetValue]: 'write', [CommandType.Delete]: 'delete',
  [CommandType.Reset]: 'reset', [CommandType.PatchMetadata]: 'patch',
  [CommandType.AppendItem]: 'append', [CommandType.RemoveItem]: 'remove',
}`;

const legacySource = `
import { CommandType, type PreviewView, type ReadonlyEngineView, type ExportedEngineState } from '@welltaut/core';
const labels: Record<CommandType, string> = ${oldLabels};
declare const previous: ReadonlyEngineView & Pick<PreviewView, 'getCollectionRows'>;
const mock: PreviewView = previous;
interface LegacyFile extends ExportedEngineState { savedAt: number }
`;

const hiddenSource = forbiddenImports.map(({ entry, name }, index) =>
  "import type { " + name + " as Hidden" + index + " } from '" + entry + "';",
).join('\n');

function verifyMigrationDiagnostics(tempDir, tscBin, env) {
  const files = ['legacy.mts', 'legacy.cts'];
  const hidden = ['private.mts', 'private.cts'];
  for (const file of files) fs.writeFileSync(path.join(tempDir, file), legacySource);
  for (const file of hidden) fs.writeFileSync(path.join(tempDir, file), hiddenSource);
  const result = spawnSync(process.execPath, [
    tscBin, '--ignoreConfig', '--noEmit', '--pretty', 'false', '--strict', '--skipLibCheck',
    '--module', 'NodeNext', '--target', 'ES2022', ...files, ...hidden,
  ], { cwd: tempDir, env, encoding: 'utf8' });
  const errors = result.stdout?.split('\n').filter(line => line.includes('error TS')) ?? [];
  const installed = createRequire(path.join(tempDir, 'package.json'))('@welltaut/core');
  const expected = [installed.CommandType.MoveItem, 'getPresentationRows', 'TS2312'];
  if ((result.status !== 2 && result.status !== 1) || errors.length !== files.length * expected.length + hidden.length * forbiddenImports.length ||
      hidden.some(file => forbiddenImports.some(({ name }, i) =>
        !errors.some(line => line.startsWith(file + '(' + (i + 1) + ',') &&
          /TS(2305|2459|2724)/.test(line) && line.includes(name)))) ||
      files.some(file => expected.some(fragment => !errors.some(line => line.startsWith(file) && line.includes(fragment))))) {
    throw new Error('Unexpected legacy consumer diagnostics.\n' + (result.error ?? result.stdout + result.stderr));
  }
}

const orderedConsumer = `
import type { ActionCommand, MoveItemCommand, PreviewView, EngineStateV1, EngineStateV2, ExportedEngineState } from '@welltaut/core';
import type { MoveItemCommand as Move, EngineStateV1 as Legacy, EngineStateV2 as Ordered } from 'welltaut';
const labels: Record<CommandType, string> = { ...${oldLabels}, [CommandType.MoveItem]: 'move' };
function label(command: ActionCommand): string {
  switch (command.type) {
    case CommandType.SetValue:
    case CommandType.Delete:
    case CommandType.Reset:
    case CommandType.PatchMetadata:
    case CommandType.AppendItem:
    case CommandType.RemoveItem:
    case CommandType.MoveItem: return labels[command.type];
    default: { const exhausted: never = command; return exhausted; }
  }
}
declare const oldEngine: Omit<IWtEngine, 'getPresentationRows' | 'moveItemByKey'>;
const optional: IWtEngine = oldEngine;
if (optional.getPresentationRows && optional.moveItemByKey) {
  const key = optional.getPresentationRows('items')[0]?.key;
  if (key) optional.moveItemByKey('items', key, 0);
}
const file: Legacy = { version: 1, values: {}, errors: {} };
export function restore(candidate: ExportedEngineState = file): Ordered {
  const older: EngineStateV1 | undefined = candidate.version === 1 ? candidate : undefined;
  engine.importState(candidate, { applyDefaults: !!older });
  const next: EngineStateV2 = engine.exportState();
  return next;
}
const move: MoveItemCommand & Move = { type: CommandType.MoveItem, path: 'items', rowKey: 'c', toPosition: 0 };
const original = [{key: 'a', index: 0}, {key: 'c', index: 8}];
export const stagedKeys = engine.withPreview([move], (view, change) => {
  const mock: PreviewView = { ...view, getCollectionRows: () => original, getPresentationRows: () => [...original].reverse() };
  return change.orderChangedPaths?.map(path => mock.getPresentationRows(path)[0]?.key);
});
const angularOptions: Parameters<WtEngineService['compile']>[1] = { positionBindings: true };
const reactOptions: Parameters<typeof useWtEngine>[1] = { positionBindings: true };
void label(move); void reactOptions; void angularOptions;
`;

const structuredConsumer = `
import { toStructuredData, importStructuredData, type ChangeSet, type Primitive,
  type StructuredData, type StructuredValue, type StructuredExportOptions, type StructuredImportOptions } from '@welltaut/core';
import * as umbrella from 'welltaut';
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Check<T extends true> = T;
type StructuredContracts = [
  Check<Equal<StructuredData, { readonly [key: string]: StructuredValue }>>,
  Check<Equal<StructuredValue, Primitive | readonly StructuredValue[] | StructuredData>>,
  Check<Equal<StructuredImportOptions, { readonly mode: 'replace' | 'patch'; readonly applyDefaults?: boolean }>>,
  Check<Equal<StructuredExportOptions, { readonly includeComputed?: boolean }>>,
  Check<Equal<typeof importStructuredData, (engine: WtEngine, data: unknown, options: StructuredImportOptions) => ChangeSet>>,
  Check<Equal<typeof toStructuredData, (engine: WtEngine, options?: StructuredExportOptions) => StructuredData>>,
  Check<Equal<Pick<ChangeSet, 'presenceChangedPaths'>, { readonly presenceChangedPaths?: readonly string[] }>>,
  Check<Equal<Extract<keyof IWtEngine, 'importStructuredData' | 'toStructuredData'>, never>>,
  Check<Equal<StructuredData, umbrella.StructuredData>>,
  Check<Equal<StructuredValue, umbrella.StructuredValue>>,
  Check<Equal<StructuredImportOptions, umbrella.StructuredImportOptions>>,
  Check<Equal<StructuredExportOptions, umbrella.StructuredExportOptions>>,
  Check<Equal<typeof importStructuredData, typeof umbrella.importStructuredData>>,
  Check<Equal<typeof toStructuredData, typeof umbrella.toStructuredData>>
];
export function domain(engine: WtEngine, options: umbrella.StructuredImportOptions) {
  const data: StructuredData = toStructuredData(engine, { includeComputed: false });
  return umbrella.importStructuredData(engine, data, options).presenceChangedPaths;
}
`;

const scopeConsumer = `
import type { ValidationScope, ValidationQuery, ValidationStatus, ValidationPreviewView,
  ValidationPreviewCallback, ScopedValidationStatus } from '@welltaut/core';
type ScopeContracts = [
  Check<Equal<ValidationScope,
    | { readonly kind: 'field'; readonly path: string }
    | { readonly kind: 'object'; readonly path: string }
    | { readonly kind: 'collection'; readonly path: string }
    | { readonly kind: 'row'; readonly path: string; readonly rowKey: string }>>,
  Check<Equal<ValidationQuery, { readonly scopes?: readonly ValidationScope[] }>>,
  Check<Equal<Pick<ValidationStatus, 'unverifiedPaths'>, { readonly unverifiedPaths?: readonly string[] }>>,
  Check<Equal<ValidationScope, umbrella.ValidationScope>>,
  Check<Equal<ValidationQuery, umbrella.ValidationQuery>>,
  Check<Equal<ValidationStatus, umbrella.ValidationStatus>>,
  Check<Equal<ScopedValidationStatus, umbrella.ScopedValidationStatus>>,
  Check<Equal<ValidationPreviewView, umbrella.ValidationPreviewView>>,
  Check<Equal<ValidationPreviewCallback<number>, umbrella.ValidationPreviewCallback<number>>>,
  Check<Equal<Parameters<ValidationPreviewCallback<number>>, [ValidationPreviewView, ChangeSet]>>,
  Check<Equal<ReturnType<ValidationPreviewCallback<Promise<number>>>, never>>,
  Check<Equal<ReturnType<ValidationPreviewCallback<number | PromiseLike<number>>>, never>>,
  Check<Equal<WtValidation['withPreview'], umbrella.WtValidation['withPreview']>>
];
export function stagedStatus(validation: WtValidation, query: ValidationQuery): ScopedValidationStatus {
  return validation.withPreview([], (view, changes) => {
    const engineView: PreviewView = view;
    const paths = Object.keys(changes.changes);
    if (!engineView.isCompiled) return view.getValidationStatus();
    return paths.length ? view.getValidationStatus(paths) : view.getValidationStatus(query);
  });
}
export function statuses(validation: WtValidation, query: umbrella.ValidationQuery,
  paths?: readonly string[]): readonly ValidationStatus[] {
  return [validation.getValidationStatus(), validation.getValidationStatus(paths),
    validation.getValidationStatus(query)];
}
`;

const patternConsumer = `
import { checkPattern, testPattern, type PatternProblem, type PatternCheck,
  type EvalError, type EvalResult } from '@welltaut/core';
type PatternContracts = [
  Check<Equal<PatternProblem, 'syntax' | 'unsupported' | 'length' | 'depth' | 'repeat'
    | 'expansion' | 'states' | 'input' | 'steps' | 'storage'>>,
  Check<Equal<PatternCheck, {readonly ok: true} |
    {readonly ok: false; readonly reason: PatternProblem; readonly offset: number}>>,
  Check<Equal<typeof checkPattern, (pattern: string) => PatternCheck>>,
  Check<Equal<typeof testPattern, (input: string, pattern: string) => EvalResult<boolean>>>,
  Check<Equal<Pick<EvalError, 'patternProblem'>, {patternProblem?: PatternProblem}>>,
  Check<Equal<umbrella.PatternProblem, PatternProblem>>,
  Check<Equal<umbrella.PatternCheck, PatternCheck>>,
  Check<Equal<typeof umbrella.checkPattern, typeof checkPattern>>,
  Check<Equal<typeof umbrella.testPattern, typeof testPattern>>
];
`;

const compilerConsumer = `
import {
  compileJsonSchema, type CompiledJsonSchema, type JsonSchemaCompilation,
  type JsonSchemaAnnotations, type JsonSchemaCode, type JsonSchemaIssue
} from '@welltaut/json-schema';
export const compiled: JsonSchemaCompilation = compileJsonSchema({
  type: 'object', properties: {}, additionalProperties: false,
});
if (compiled.ok) {
  const program: CompiledJsonSchema = compiled.value;
  const info: JsonSchemaAnnotations | undefined = program.annotations[''];
  const findings: readonly JsonSchemaIssue[] = program.check({});
  const code: JsonSchemaCode | undefined = findings[0]?.code;
  new WtEngine().compile(program.coreSchema);
  void info; void code;
}
`;

const observationConsumer = `
import { getAdapterSnapshot, subscribeAdapter, type AdapterSnapshot, type AdapterEvent } from '@welltaut/core/adapter';
import { getAdapterSnapshot as mirroredRead, subscribeAdapter as mirroredSubscribe,
  type AdapterSnapshot as MirrorSnapshot, type AdapterEvent as MirrorEvent } from 'welltaut/adapter';
import { subscribeEngine, getEngineSnapshot, useWtCollection } from '@welltaut/react';
import type { Signal } from '@angular/core';
const bare: AdapterSnapshot = mirroredRead(engine);
const pair: MirrorSnapshot = getAdapterSnapshot(engine, validation);
const onEvent = (event: AdapterEvent) => {
  const other: MirrorEvent = event;
  const clocks: readonly number[] = [bare.version, pair.state, pair.schema, other.snapshot.validation, event.snapshot.draft];
  const reset: FieldDraftChange | undefined = event.draftChange;
  void clocks; void reset; void event.changeSet?.changes; void event.compiled;
};
subscribeAdapter(engine, onEvent, validation)();
mirroredSubscribe(engine, onEvent)();
subscribeEngine(engine, () => { const v: number = getEngineSnapshot(engine); void v; })();
export const displayRows = () => useWtCollection(engine, 'items', 'presentation').rows;
export const slots = () => useWtCollection(engine, 'items').rows;
export function orderRows(service: WtEngineService, key: string): Signal<readonly string[]> {
  service.moveItemByKey('items', key, 0);
  service.collectionRowKeys('items', 'numeric');
  return service.collectionRowKeys('items', 'presentation');
}
`;

const consumerTsSource = [
  compilerConsumer,
  'import {',
  '  CommandOrigin,',
  '  CommandType,',
  '  WtEngine,',
  '  WtValidation,',
  '  EngineHistory, Evaluator, FunctionRegistry, type IWtEngine,',
  '  canonicalDecimal, migrateLegacyDecimalState, type DecimalOptions,',
  '  ErrorCode,',
  '  type ReadonlyBlackboard,',
  "} from '@welltaut/core';",
  "import { attachRestoredPlugins, compileWithExtensions, restoreOwnedState, subscribeToDraftChanges, type FieldDraftChange } from '@welltaut/core/adapter';",
  "import { WtEngine as UnscopedWtEngine } from 'welltaut';",
  "import { hasValidationRule as unscopedHasValidationRule } from 'welltaut/adapter';",
  "import { WtField, WtForm, useWtEngine, useWtField } from '@welltaut/react';",
  "import { SchemaTransform, type NgWtSchema } from '@welltaut/angular';",
  "import { SchemaTransform as SubpathSchemaTransform } from '@welltaut/angular/schema-transform';",
  "import { WtEngineService, WtFormService, provideWtForm } from '@welltaut/angular/runtime';",
  "import '@welltaut/react/styles.css';",
  "import '@welltaut/angular/styles.css';",
  '',
  "type AssertNoSet = 'set' extends keyof ReadonlyBlackboard ? never : true;",
  "type AssertEngineReadonly = 'set' extends keyof ReturnType<WtEngine['getBlackboard']> ? never : true;",
  "type AssertNgReadonly = 'set' extends keyof NonNullable<ReturnType<WtEngineService['getBlackboard']>> ? never : true;",
  'const _checks: readonly [AssertNoSet, AssertEngineReadonly, AssertNgReadonly] = [true, true, true];',
  '',
  'const engine = new UnscopedWtEngine();',
  orderedConsumer,
  structuredConsumer,
  patternConsumer,
  scopeConsumer,
  'const validation = new WtValidation(engine);',
  observationConsumer,
  'const publicEngine: IWtEngine = engine;',
  "export const projectedRows = engine.withPreview([], (view) => view.getCollectionRows('items'));",
  'publicEngine.updateRuntimeCallbacks({ clock: Date.now });',
  "publicEngine.isComputedField('b');",
  "validation.registerValidators([['accepted', value => value === true]]);",
  'subscribeToDraftChanges(validation, (event: FieldDraftChange) => void event.kind)();',
  "const hasRule: boolean = unscopedHasValidationRule(validation, 'a', 'accepted'); void hasRule;",
  "type HiddenNames = 'hasValidationRule' | 'subscribeToDraftChanges' | 'subscribeToEditReset' | 'notifyValidationStatusListeners' | 'migrateToEngine' | 'rebindOwnedEngine' | 'observeEditReset';",
  'type ClassKeys = keyof WtValidation | keyof EngineHistory | keyof WtEngineService;',
  'const hidden: Extract<ClassKeys, HiddenNames> extends never ? true : never = true;',
  'const decimal: DecimalOptions = { maxScale: 6 };',
  'export const evaluator = new Evaluator(FunctionRegistry.createWithBuiltins(), undefined, undefined, decimal);',
  "const canonical: string = canonicalDecimal('1.00', decimal);",
  'const migrate: typeof migrateLegacyDecimalState = migrateLegacyDecimalState;',
  'void canonical; void migrate;',
  "compileWithExtensions(validation, { a: { value: 1 }, b: { rule: 'a + 1' } }, { validators: [['positive', value => Number(value) > 0]] });",
  'restoreOwnedState(engine, engine.exportState());',
  'attachRestoredPlugins(engine, []);',
  'engine.dispatch({ type: CommandType.SetValue, path: "a", payload: 2, origin: CommandOrigin.User });',
  'const bb: ReadonlyBlackboard = engine.getBlackboard();',
  'const schema: NgWtSchema = { version: "1.0", fields: { x: { type: "number", value: 1 } } };',
  'const transformed = new SchemaTransform().transform(schema);',
  'const transformed2 = new SubpathSchemaTransform().transform(schema);',
  'export { _checks, bb, validation, transformed, transformed2, ErrorCode, WtField, WtForm, useWtEngine, useWtField, WtEngineService, WtFormService, provideWtForm };',
].join('\n');

function assertFileExists(pkgName, label, relPath, pkgDir) {
  const fullPath = path.resolve(pkgDir, relPath);
  if (!fs.existsSync(fullPath)) {
    throw new Error(`[verify-pack] ${pkgName}: missing ${label} target "${relPath}" (${fullPath})`);
  }
}

function packWorkspacePackage(relPkgDir, destDir) {
  const pkgDir = path.resolve(rootDir, relPkgDir);
  const output = execFileSync(
    'pnpm',
    ['--config.verify-deps-before-run=false', 'pack', '--pack-destination', destDir],
    {
      cwd: pkgDir,
      encoding: 'utf8',
    },
  );
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const lastLine = lines[lines.length - 1];
  if (!lastLine) {
    throw new Error(`[verify-pack] Failed to locate packed tarball for ${relPkgDir}`);
  }
  return path.isAbsolute(lastLine) ? lastLine : path.resolve(pkgDir, lastLine);
}

function packAndLint(tempDir, env) {
  const tarballs = packageDirs.map((relPkgDir) => packWorkspacePackage(relPkgDir, tempDir));
  // Check exactly what will be installed, including pnpm's rewritten workspace dependencies.
  const binDir = path.join(rootDir, 'node_modules', '.bin');
  for (const tarball of tarballs) {
    const options = { cwd: rootDir, env, stdio: 'inherit' };
    execFileSync(path.join(binDir, 'publint'), [tarball, '--strict', '--level', 'warning'], options);
    execFileSync(path.join(binDir, 'attw'), [tarball, '--profile', 'strict'], options);
  }
  return tarballs;
}

function checkIsolatedConsumerInstall(packed) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), consumerTempPrefix));
  const cleanEnv = { ...process.env };
  delete cleanEnv.NODE_PATH;
  try {
    const tarballs = packed ?? packAndLint(tempDir, cleanEnv);
    fs.writeFileSync(
      path.join(tempDir, 'package.json'),
      JSON.stringify({ name: 'wt-isolated-consumer', version: '0.0.0', private: true }, null, 2),
      'utf8',
    );

    execFileSync(
      'npm',
      [
        'install',
        '--prefix',
        tempDir,
        ...consumerPeerPackages,
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
      ],
      { cwd: tempDir, stdio: 'pipe', env: cleanEnv },
    );

    execFileSync(
      'npm',
      ['install', '--prefix', tempDir, ...tarballs, '--ignore-scripts', '--no-audit', '--no-fund'],
      { cwd: tempDir, stdio: 'pipe', env: cleanEnv },
    );

    const consumer = createRequire(path.join(tempDir, 'package.json'));
    const compiler = consumer.resolve('@welltaut/json-schema/package.json');
    const coreId = '@welltaut/core/package.json';
    if (createRequire(compiler).resolve(coreId) !== consumer.resolve(coreId) ||
        consumer('@welltaut/json-schema/package.json').dependencies?.['@welltaut/core'] !== consumer(coreId).version) {
      throw new Error('[verify-pack] The compiler must resolve the same exact Core package');
    }
    for (const name of ['@welltaut/core', '@welltaut/json-schema', '@welltaut/react', '@welltaut/angular', 'welltaut']) {
      const installedPath = path.join(tempDir, 'node_modules', name);
      if (fs.lstatSync(installedPath).isSymbolicLink()) {
        throw new Error(`[verify-pack] Unexpected symlink for ${name}`);
      }
      checkPackageTargets(installedPath);
      // Package builds exclude sources and disable declaration maps in both formats.
      for (const file of fs.readdirSync(installedPath, { recursive: true })) {
        if (/^node_modules[\\/]/.test(file)) continue;
        if (name === '@welltaut/json-schema' && /(?:^|[\\/])(?:tests|benchmarks|src)(?:[\\/]|$)/.test(file)) {
          throw new Error('[verify-pack] Compiler test or source leakage: ' + file);
        }
        if ((name === '@welltaut/core' || name === '@welltaut/json-schema') && /\.[cm]?js$/.test(file)) {
          const code = fs.readFileSync(path.join(installedPath, file), 'utf8');
          if (/\bRegExp\s*\(/.test(code)) {
            throw new Error(`[verify-pack] Unexpected RegExp constructor in ${file}`);
          }
        }
        if (/\.d\.[cm]?ts\.map$/.test(file)) {
          throw new Error(`[verify-pack] ${name} ships an unexpected declaration map: ${file}`);
        }
        if (/\.d\.[cm]?ts$/.test(file)) {
          const declaration = fs.readFileSync(path.join(installedPath, file), 'utf8');
          if (/^\s*\/\/[#@]\s*sourceMappingURL=/m.test(declaration)) {
            throw new Error(
              `[verify-pack] ${name} ships a dangling declaration map reference: ${file}`,
            );
          }
        }
      }
    }

    // Force declaration emit in each resolution mode so leaked private types fail the build.
    const tscBin = path.join(tempDir, 'node_modules', 'typescript', 'bin', 'tsc');
    for (const [resolution, module, extensions] of [
      ['bundler', 'ESNext', ['ts']],
      ['NodeNext', 'NodeNext', ['mts', 'cts']],
    ]) {
      const files = extensions.map((ext) => 'consumer-check.' + ext);
      for (const file of files) fs.writeFileSync(path.join(tempDir, file), consumerTsSource);
      const config = path.join(tempDir, 'tsconfig.' + resolution + '.json');
      const outDir = resolution + '-types';
      fs.writeFileSync(
        config,
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module,
            moduleResolution: resolution,
            jsx: 'react-jsx',
            strict: true,
            skipLibCheck: false,
            noUncheckedSideEffectImports: true,
            declaration: true,
            emitDeclarationOnly: true,
            outDir,
          },
          files,
        }),
      );
      execFileSync(process.execPath, [tscBin, '-p', config], {
        cwd: tempDir,
        stdio: 'inherit',
        env: cleanEnv,
      });
      for (const ext of extensions) {
        assertFileExists(
          resolution,
          'declaration',
          'consumer-check.d.' + ext,
          path.join(tempDir, outDir),
        );
      }
    }

    verifyMigrationDiagnostics(tempDir, tscBin, cleanEnv);

    // Run ESM smoke strictly inside tempDir with zero NODE_PATH fallback.
    const esmScriptPath = path.join(tempDir, 'smoke-esm.mjs');
    fs.writeFileSync(esmScriptPath, consumerEsmSmokeScript, 'utf8');
    const esmResult = execFileSync('node', [esmScriptPath], {
      cwd: tempDir,
      encoding: 'utf8',
      env: cleanEnv,
    }).trim();
    if (esmResult !== consumerSmokeOk) {
      throw new Error(`[verify-pack] isolated ESM consumer smoke returned "${esmResult}"`);
    }

    // Run CJS smoke strictly inside tempDir with zero NODE_PATH fallback.
    const cjsScriptPath = path.join(tempDir, 'smoke-cjs.cjs');
    fs.writeFileSync(cjsScriptPath, consumerCjsSmokeScript, 'utf8');
    const cjsResult = execFileSync('node', [cjsScriptPath], {
      cwd: tempDir,
      encoding: 'utf8',
      env: cleanEnv,
    }).trim();
    if (cjsResult !== consumerSmokeOk) {
      throw new Error(`[verify-pack] isolated CJS consumer smoke returned "${cjsResult}"`);
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function checkPackageTargets(pkgDir) {
  const pkgJsonPath = path.join(pkgDir, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));

  if (pkg.repository?.url !== expectedRepositoryUrl) {
    throw new Error(
      `[verify-pack] ${pkg.name}: repository.url must be "${expectedRepositoryUrl}" for npm provenance`,
    );
  }

  if (pkg.name === '@welltaut/json-schema') {
    for (const ext of ['mjs', 'js']) {
      const entry = path.join(pkgDir, 'dist', 'index.' + ext);
      const code = fs.readFileSync(entry, 'utf8');
      const { sources } = JSON.parse(fs.readFileSync(entry + '.map', 'utf8'));
      const external = ext === 'mjs'
        ? /from\s*["']@welltaut\/core["']/
        : /require\(\s*["']@welltaut\/core["']\s*\)/;
      if (!external.test(code) || sources.length === 0 ||
          sources.some((source) => !/^\.\.\/src\/[\w/-]+\.ts$/.test(source)) ||
          /\b(?:ajv|vitest|fast-check|decimal\.js|@jsonforms)\b/i.test(code)) {
        throw new Error('[verify-pack] Compiler must externalize Core and contain only production sources: ' + entry);
      }
    }
  }

  if (pkg.main) assertFileExists(pkg.name, 'main', pkg.main, pkgDir);
  if (pkg.module) assertFileExists(pkg.name, 'module', pkg.module, pkgDir);
  if (pkg.types) assertFileExists(pkg.name, 'types', pkg.types, pkgDir);

  if (pkg.exports?.['./package.json'] !== './package.json') {
    throw new Error(
      `[verify-pack] ${pkg.name}: exports["./package.json"] must be "./package.json"`,
    );
  }

  const verifyExportTarget = (label, target) => {
    if (typeof target === 'string') {
      assertFileExists(pkg.name, label, target, pkgDir);
      return;
    }
    if (target && typeof target === 'object') {
      for (const [condition, condTarget] of Object.entries(target)) {
        verifyExportTarget(`${label}.${condition}`, condTarget);
      }
    }
  };

  if (pkg.exports && typeof pkg.exports === 'object') {
    for (const [subpath, target] of Object.entries(pkg.exports)) {
      verifyExportTarget(`exports["${subpath}"]`, target);
    }
  }
}

async function main() {
  if (process.argv[2] === '--consumer') {
    const packed = process.argv.slice(3).map((file) => path.resolve(file));
    if (packed.length !== packageDirs.length) throw new Error('Expected all five package tarballs');
    checkIsolatedConsumerInstall(packed);
    process.stdout.write(`[verify-pack] Node ${process.version} isolated ESM and CJS consumer checks passed.\n`);
    return;
  }
  for (const relPkgDir of packageDirs) {
    checkPackageTargets(path.resolve(rootDir, relPkgDir));
  }

  // React styles are self-contained and exported for isolated consumers.
  const reactPkg = JSON.parse(
    fs.readFileSync(path.resolve(rootDir, 'packages/react/package.json'), 'utf8'),
  );
  if (!reactPkg.exports?.['./styles.css']) {
    throw new Error('[verify-pack] @welltaut/react does not export ./styles.css');
  }
  const stylesPath = path.resolve(rootDir, 'packages/react/styles.css');
  if (!fs.existsSync(stylesPath)) {
    throw new Error('[verify-pack] @welltaut/react styles.css is missing');
  }
  const styles = fs.readFileSync(stylesPath, 'utf8');
  if (!styles.includes('--wt-color-danger')) {
    throw new Error('[verify-pack] styles.css does not define --wt-* tokens');
  }
  const angularPkg = JSON.parse(
    fs.readFileSync(path.resolve(rootDir, 'packages/angular/package.json'), 'utf8'),
  );
  if (!angularPkg.exports?.['./styles.css']) {
    throw new Error('[verify-pack] @welltaut/angular does not export ./styles.css');
  }
  const angularStylesPath = path.resolve(rootDir, 'packages/angular/styles.css');
  if (!fs.existsSync(angularStylesPath)) {
    throw new Error('[verify-pack] @welltaut/angular styles.css is missing');
  }
  const angularStyles = fs.readFileSync(angularStylesPath, 'utf8');
  if (
    !angularStyles.includes('.wt-input') ||
    !angularStyles.includes('.wt-node-root') ||
    angularStyles.includes('.wt-collection-table')
  ) {
    throw new Error('[verify-pack] @welltaut/angular styles.css is missing component classes or retains removed collection table styles');
  }
  const reactUiDir = path.resolve(rootDir, 'packages/react/src/ui');
  for (const file of fs.readdirSync(reactUiDir)) {
    if (!file.endsWith('.tsx')) continue;
    const source = fs.readFileSync(path.join(reactUiDir, file), 'utf8');
    if (source.includes('var(--color-')) {
      throw new Error(`[verify-pack] ${file} references unshipped --color-* tokens`);
    }
  }

  // Smoke check @welltaut/core CJS + ESM
  const coreCjs = require(path.resolve(rootDir, 'packages/core/dist/index.js'));
  const coreEsm = await import(
    pathToFileURL(path.resolve(rootDir, 'packages/core/dist/index.mjs')).href
  );
  for (const [format, mod] of [
    ['CJS', coreCjs],
    ['ESM', coreEsm],
  ]) {
    const engine = new mod.WtEngine();
    const validation = new mod.WtValidation(engine);
    engine.compile({
      a: { value: 2 },
      b: { value: 3 },
      sum: { rule: 'a + b', validations: [{ rule: 'value > 0', message: 'positive' }] },
    });
    const node = engine.getBlackboard().get('sum');
    if (
      !node ||
      node.kind !== 'value' ||
      node.value !== 5 ||
      !validation.validateField('sum').valid
    ) {
      throw new Error(`[verify-pack] @welltaut/core ${format} smoke evaluation failed`);
    }
    validation.destroy();
    engine.destroy();
  }

  // Smoke check unscoped welltaut re-exports CJS + ESM
  const unscopedCjs = require(path.resolve(rootDir, 'packages/welltaut/index.js'));
  const unscopedEsm = await import(
    pathToFileURL(path.resolve(rootDir, 'packages/welltaut/index.mjs')).href
  );
  const unscopedAdapterCjs = require(path.resolve(rootDir, 'packages/welltaut/adapter.js'));
  const unscopedAdapterEsm = await import(
    pathToFileURL(path.resolve(rootDir, 'packages/welltaut/adapter.mjs')).href
  );
  for (const [format, mod] of [
    ['CJS', unscopedCjs],
    ['ESM', unscopedEsm],
  ]) {
    if (typeof mod.WtEngine !== 'function' || typeof mod.WtValidation !== 'function') {
      throw new Error(`[verify-pack] welltaut ${format} missing expected re-exports`);
    }
  }
  for (const [format, mod] of [
    ['CJS (adapter)', unscopedAdapterCjs],
    ['ESM (adapter)', unscopedAdapterEsm],
  ]) {
    if (
      typeof mod.subscribeToDraftChanges !== 'function' ||
      typeof mod.compileWithExtensions !== 'function' ||
      typeof mod.hasValidationRule !== 'function'
    ) {
      throw new Error(`[verify-pack] welltaut ${format} missing expected adapter re-exports`);
    }
  }

  // Smoke check @welltaut/react CJS + ESM
  const reactCjs = require(path.resolve(rootDir, 'packages/react/dist/index.js'));
  const reactEsm = await import(
    pathToFileURL(path.resolve(rootDir, 'packages/react/dist/index.mjs')).href
  );
  for (const [format, mod] of [
    ['CJS', reactCjs],
    ['ESM', reactEsm],
  ]) {
    for (const exportName of ['useWtEngine', 'useWtField', 'WtForm', 'WtField']) {
      if (typeof mod[exportName] !== 'function') {
        throw new Error(`[verify-pack] @welltaut/react ${format} missing export "${exportName}"`);
      }
    }
  }

  // Smoke check @welltaut/angular default + schema-transform + runtime CJS + ESM
  const ngCjs = require(path.resolve(rootDir, 'packages/angular/dist/index.js'));
  const ngEsm = await import(
    pathToFileURL(path.resolve(rootDir, 'packages/angular/dist/index.mjs')).href
  );
  const ngTransformCjs = require(
    path.resolve(rootDir, 'packages/angular/dist/schema-transform.js'),
  );
  const ngTransformEsm = await import(
    pathToFileURL(path.resolve(rootDir, 'packages/angular/dist/schema-transform.mjs')).href
  );
  for (const [format, mod] of [
    ['CJS (default)', ngCjs],
    ['ESM (default)', ngEsm],
    ['CJS (schema-transform)', ngTransformCjs],
    ['ESM (schema-transform)', ngTransformEsm],
  ]) {
    if (typeof mod.SchemaTransform !== 'function') {
      throw new Error(`[verify-pack] @welltaut/angular ${format} missing SchemaTransform export`);
    }
    const tx = new mod.SchemaTransform();
    const res = tx.transform({
      version: '1.0',
      fields: { x: { type: 'number', value: 1, visibility: { rule: 'x > 0' } } },
    });
    if (!res.coreSchema.x?.visibility) {
      throw new Error(
        `[verify-pack] @welltaut/angular ${format} SchemaTransform dropped visibility`,
      );
    }
  }

  await import('@angular/compiler');
  const ngRuntimeEsm = await import(
    pathToFileURL(path.resolve(rootDir, 'packages/angular/dist/runtime.mjs')).href
  );
  for (const exportName of ['WtEngineService', 'WtFormService', 'provideWtForm']) {
    if (typeof ngRuntimeEsm[exportName] !== 'function') {
      throw new Error(
        `[verify-pack] @welltaut/angular ESM (runtime) missing export "${exportName}"`,
      );
    }
  }
  execFileSync(
    'node',
    [
      '-e',
      "require('@angular/compiler'); const m = require('./dist/runtime.js'); for (const k of ['WtEngineService', 'WtFormService', 'provideWtForm']) { if (typeof m[k] !== 'function') process.exit(1); }",
    ],
    { cwd: path.resolve(rootDir, 'packages/angular'), stdio: 'pipe' },
  );

  // Smoke check dual-package CJS/ESM interop for WtValidation(WtEngine) via shared Symbol.for key.
  const coreCjsInterop = require(path.resolve(rootDir, 'packages/core/dist/index.js'));
  const coreEsmInterop = await import(
    pathToFileURL(path.resolve(rootDir, 'packages/core/dist/index.mjs')).href
  );
  const wtCjsInterop = require(path.resolve(rootDir, 'packages/welltaut/index.js'));
  const wtEsmInterop = await import(
    pathToFileURL(path.resolve(rootDir, 'packages/welltaut/index.mjs')).href
  );
  for (const [label, EngineCtor, ValidationCtor] of [
    ['core CJS validation + ESM engine', coreEsmInterop.WtEngine, coreCjsInterop.WtValidation],
    ['core ESM validation + CJS engine', coreCjsInterop.WtEngine, coreEsmInterop.WtValidation],
    ['welltaut CJS validation + ESM engine', wtEsmInterop.WtEngine, wtCjsInterop.WtValidation],
    ['welltaut ESM validation + CJS engine', wtCjsInterop.WtEngine, wtEsmInterop.WtValidation],
  ]) {
    const engine = new EngineCtor();
    const validation = new ValidationCtor(engine);
    engine.compile({
      x: {
        value: '',
        validations: [{ rule: coreEsmInterop.ValidationRuleName.Required, message: 'req' }],
      },
    });
    if (validation.validateField('x').valid !== false) {
      throw new Error(`[verify-pack] Dual-package interop failed for ${label}`);
    }
    validation.destroy();
    engine.destroy();
  }

  for (const [label, Left, Right] of [
    ['core ESM vs CJS', coreEsmInterop, coreCjsInterop],
    ['core CJS vs ESM', coreCjsInterop, coreEsmInterop],
    ['welltaut ESM vs CJS', wtEsmInterop, wtCjsInterop],
    ['welltaut CJS vs ESM', wtCjsInterop, wtEsmInterop],
  ]) {
    const proto = new Right.WtProtocolError(Right.ErrorCode.InvalidCommand, 'bad');
    const dec = new Right.DecimalError(Right.ErrorCode.EvalNumericOverflow, 'overflow');
    if (!(proto instanceof Left.WtProtocolError)) {
      throw new Error(`[verify-pack] Cross-format WtProtocolError instanceof failed for ${label}`);
    }
    if (dec.name !== 'DecimalError' || !(dec instanceof Left.DecimalError)) {
      throw new Error(`[verify-pack] Cross-format DecimalError instanceof failed for ${label}`);
    }
  }

  checkIsolatedConsumerInstall();

  console.log(
    '[verify-pack] All tarball lint, export, CJS/ESM smoke and isolated consumer checks passed.',
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
