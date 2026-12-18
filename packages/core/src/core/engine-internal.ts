import type { AdapterCompileOptions } from '../adapter';
import type { ASTNode, ParseResult } from '../parser/ast';
import type { CollectionRowRegistry } from './collection-runtime';
import type {
  ActionCommand,
  ChangeSet,
  StructuredData,
  StructuredImportOptions,
  StructuredExportOptions,
  ExportedEngineState,
  ImportStateOptions,
  WtField,
  WtSchema,
  EngineLogger,
  EngineValue,
  EvalResult,
  EvalError,
  ValueNode,
} from './model';
import type { BindingChange } from './relative-binding-index';
import type { StructuredShape } from './structured-shape';
import type { RowMove } from './transaction';

/**
 * Internal symbol seam for composed core runtimes (such as `WtValidation`) to observe engine
 * lifecycle events and run read-only field expression queries without subclassing `WtEngine`. Not
 * exported from the public package entrypoint.
 */
const ENGINE_INTERNAL_HOST_KEY = 'welltaut.internalHost.v1';
const ENGINE_INTERNAL_HOST_BRAND = Symbol('wt.internalHost.brand');

export const ENGINE_INTERNAL_HOST: typeof ENGINE_INTERNAL_HOST_BRAND = Symbol.for(
  ENGINE_INTERNAL_HOST_KEY,
) as typeof ENGINE_INTERNAL_HOST_BRAND;

export interface MoveDelta {
  readonly moves: readonly RowMove[];
  readonly before: ReadonlyMap<string, ValueNode | undefined>;
}

export interface CommitDetails {
  readonly positionValidations: ReadonlySet<string> | undefined;
  readonly moveDelta: MoveDelta | undefined;
}

export interface EngineLifecycleObserver {
  readonly recordMoves?: boolean;
  onCompile?(schema: Readonly<WtSchema>): void;
  onFieldCompiled?(path: string, field: WtField): void;
  onFieldsDeclared?(affected: BindingChange): void;
  onFieldRemoved?(path: string): void;
  getValidationIndexedDependencies?(): Iterable<string>;
  captureNestedRollback?(): () => void;
  onPrecisionChanged?(paths: readonly string[]): void;
  onSchemaRestored?(schema: Readonly<WtSchema>, rollback?: boolean): void;
  onRollback?(): void;
  onAfterImportCommit?(): void;
  onBeforeEmit?(
    changeSet: ChangeSet,
    resetPaths?: ReadonlySet<string>,
    unchangedWrites?: ReadonlySet<string>,
    valueOnly?: boolean,
    details?: CommitDetails,
  ): void;
  onAfterSilentCommit?(
    changeSet: ChangeSet,
    resetPaths?: ReadonlySet<string>,
    unchangedWrites?: ReadonlySet<string>,
    schemaChanged?: boolean,
  ): void;
  onDestroy?(): void;
}

export interface ValidationIndex {
  readonly shape: Pick<StructuredShape, 'root' | 'issue'>;
  readonly rows: Pick<CollectionRowRegistry, 'getConcreteIndex' | 'order' | 'getRowKey'>;
}

export interface EngineInternalHost {
  readonly validationIndex: ValidationIndex;
  toStructuredData(options?: StructuredExportOptions): StructuredData;
  importStructuredData(data: unknown, options: StructuredImportOptions): ChangeSet;
  compileWithExtensions(
    schema: WtSchema,
    options: AdapterCompileOptions,
    installValidators: () => void,
  ): void;
  isInPreview?(): boolean;
  isProjectingValidation(): boolean;
  beginValidationProjection(): ReadonlySet<string>;
  attachLifecycleObserver(observer: EngineLifecycleObserver): () => void;
  parseExpression(expression: string): ParseResult;
  evaluateFieldExpression(
    path: string,
    ast: ASTNode,
    rawDependencies: readonly string[],
    valueOverride?: EngineValue,
  ): EvalResult<EngineValue>;
  positionBindingsEnabled?(): boolean;
  getRawBlackboardNode(path: string): ValueNode | undefined;
  getVisibilityError(path: string): EvalError | undefined;
  getVisibilityErrors(): Iterable<readonly [string, EvalError]>;
  getReadonlySchema(): Readonly<WtSchema>;
  captureRuntimeSchema?(): Readonly<WtSchema>;
  replayHistoryCommands?(commands: readonly ActionCommand[]): void;
  restoreHistoryCheckpoint?(
    state: ExportedEngineState,
    runtimeSchema: Readonly<WtSchema> | undefined,
    options?: ImportStateOptions,
  ): ChangeSet;
  getCompileRevision(): number;
  getLogger(): EngineLogger;
}

export interface EngineWithInternalHost {
  readonly [ENGINE_INTERNAL_HOST]: EngineInternalHost;
}

export function getEngineInternalHost(engine: object): EngineInternalHost {
  const host = (engine as Partial<EngineWithInternalHost>)[ENGINE_INTERNAL_HOST];
  if (!host) {
    throw new Error('Expected a WtEngine instance with internal host support');
  }
  return host;
}

/** Non-throwing diagnostic error logger so custom loggers cannot break post-commit isolation. */
export function safeLogError(
  logger: EngineLogger | undefined,
  message: string,
  error: unknown,
): void {
  try {
    logger?.error?.(message, error);
  } catch {
    // Isolate throwing custom diagnostic loggers from engine and validation control flow.
  }
}

/** Non-throwing diagnostic warning logger so custom loggers cannot abort registration calls. */
export function safeLogWarn(logger: EngineLogger | undefined, message: string): void {
  try {
    logger?.warn?.(message);
  } catch {
    // Isolate throwing custom diagnostic loggers from engine control flow.
  }
}
