import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import { forbiddenImports } from './consumer-exports.mjs';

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

const hiddenSource = forbiddenImports
  .map(({ entry, name }, index) => 'import type { ' + name + ' as Hidden' + index + " } from '" + entry + "';")
  .join('\n');

export function verifyMigrationDiagnostics(tempDir, tscBin, env) {
  const files = ['legacy.mts', 'legacy.cts'];
  const hidden = ['private.mts', 'private.cts'];
  for (const file of files) fs.writeFileSync(path.join(tempDir, file), legacySource);
  for (const file of hidden) fs.writeFileSync(path.join(tempDir, file), hiddenSource);
  const result = spawnSync(
    process.execPath,
    [
      tscBin,
      '--ignoreConfig',
      '--noEmit',
      '--pretty',
      'false',
      '--strict',
      '--skipLibCheck',
      '--module',
      'NodeNext',
      '--target',
      'ES2022',
      ...files,
      ...hidden,
    ],
    { cwd: tempDir, env, encoding: 'utf8' },
  );
  const errors = result.stdout?.split('\n').filter((line) => line.includes('error TS')) ?? [];
  const installed = createRequire(path.join(tempDir, 'package.json'))('@welltaut/core');
  const expected = [installed.CommandType.MoveItem, 'getPresentationRows', 'TS2312'];
  if (
    (result.status !== 2 && result.status !== 1) ||
    errors.length !== files.length * expected.length + hidden.length * forbiddenImports.length ||
    hidden.some((file) =>
      forbiddenImports.some(
        ({ name }, i) =>
          !errors.some(
            (line) =>
              line.startsWith(file + '(' + (i + 1) + ',') && /TS(2305|2459|2724)/.test(line) && line.includes(name),
          ),
      ),
    ) ||
    files.some((file) =>
      expected.some((fragment) => !errors.some((line) => line.startsWith(file) && line.includes(fragment))),
    )
  ) {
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
import { captureFunctionRegistryRollback, getAdapterSnapshot, subscribeAdapter, type AdapterSnapshot, type AdapterEvent } from '@welltaut/core/adapter';
import { captureFunctionRegistryRollback as mirroredRollback, getAdapterSnapshot as mirroredRead, subscribeAdapter as mirroredSubscribe,
  type AdapterSnapshot as MirrorSnapshot, type AdapterEvent as MirrorEvent } from 'welltaut/adapter';
import { subscribeEngine, getEngineSnapshot, useWtCollection } from '@welltaut/react';
import type { Signal } from '@angular/core';
const undo: (() => void) | undefined = captureFunctionRegistryRollback(engine);
const mirroredUndo: typeof undo = mirroredRollback(engine);
void mirroredUndo;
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

export const consumerTsSource = [
  compilerConsumer,
  'import {',
  '  CommandOrigin,',
  '  CommandType,',
  '  WtEngine,',
  '  WtValidation,',
  '  EngineHistory, Evaluator, FunctionRegistry, type IWtEngine,',
  '  canonicalDecimal, compareDecimal, migrateLegacyDecimalState, type DecimalOptions,',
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
  "const comparison: -1 | 0 | 1 = compareDecimal(canonical, '2.00', decimal);",
  'const migrate: typeof migrateLegacyDecimalState = migrateLegacyDecimalState;',
  'void comparison; void migrate;',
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
