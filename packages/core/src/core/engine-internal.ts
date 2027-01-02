import type { AdapterCompileOptions, AdapterFieldLookup } from '../adapter';
import { ENGINE_INTERNAL_HOST } from '../adapter-internal';
import type { EvalPhase } from '../constants';
import type { ASTNode, ParseResult } from '../parser/ast';
import type { AdapterPublisher } from './adapter-publication';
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
import type { projectStructuredData } from './structured-data';
import type { StructuredImport } from './structured-import';
import type { StructuredShape } from './structured-shape';
import type { RowMove } from './transaction';

/**
 * Internal symbol seam for composed core runtimes (such as `WtValidation`) to observe engine lifecycle events and run
 * read-only field expression queries without subclassing `WtEngine`. Not exported from the public package entrypoint.
 */
export { ENGINE_INTERNAL_HOST };

export interface MoveDelta {
  readonly moves: readonly RowMove[];
  readonly before: ReadonlyMap<string, ValueNode | undefined>;
}

export interface CommitDetails {
  readonly positionValidations: ReadonlySet<string> | undefined;
  readonly moveDelta: MoveDelta | undefined;
}

export interface NestedLifecycleHandle {
  commit(): void;
  rollback(): void;
}

export interface EngineLifecycleObserver {
  readonly recordMoves?: boolean;
  onCompile?(schema: Readonly<WtSchema>): void;
  onFieldCompiled?(path: string, field: WtField): void;
  onFieldsDeclared?(affected: BindingChange): void;
  onFieldRemoved?(path: string): void;
  getValidationIndexedDependencies?(): Iterable<string>;
  beginNestedTransaction?(): NestedLifecycleHandle;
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
  planTransition?(plan: {
    updates: Record<string, string>;
    condition?: string;
    validate: string[];
  }): ActionCommand[] | undefined;
  readonly adapters: AdapterPublisher;
  readonly validationIndex: ValidationIndex;
  // The public helpers supply the implementations so engine-only bundles can omit structured I/O.
  toStructuredData(project: typeof projectStructuredData, options?: StructuredExportOptions): StructuredData;
  importStructuredData(ImportPlan: typeof StructuredImport, data: unknown, options: StructuredImportOptions): ChangeSet;
  compileWithExtensions(schema: WtSchema, options: AdapterCompileOptions, installValidators: () => void): void;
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
  getFailureCauses?(path: string, phase?: EvalPhase): readonly string[] | undefined;
  getVisibilityErrors(): Iterable<readonly [string, EvalError]>;
  getReadonlySchema(): Readonly<WtSchema>;
  lookupField(path: string): AdapterFieldLookup | undefined;
  captureRuntimeSchema?(): Readonly<WtSchema>;
  replayHistoryCommands?(commands: readonly ActionCommand[]): void;
  restoreHistoryCheckpoint?(
    state: ExportedEngineState,
    runtimeSchema: Readonly<WtSchema> | undefined,
    options?: ImportStateOptions,
    sourceRows?: ExportedEngineState['rowKeys'],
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
export function safeLogError(logger: EngineLogger | undefined, message: string, error: unknown): void {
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
