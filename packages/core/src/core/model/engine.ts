import type { DecimalOptions } from '../../precision/big-decimal';
import type { EngineOptions } from '../engine';
import type { ActionCommand } from './command';
import type { FunctionArity, FunctionCallback, FunctionRegistrationOptions, IFunctionRegistryView } from './function';
import type {
  ChangeSet,
  CollectionRowEntry,
  CompileOptions,
  ExportedEngineState,
  FieldExplanation,
  ImportStateOptions,
  ReadonlyEngineView,
  WtPlugin,
} from './state';
import type { WtSchema, EngineValue, EvalError, ReadonlyBlackboard } from './value';

type SynchronousResult<Result> = Result & (Extract<Result, PromiseLike<unknown>> extends never ? unknown : never);

/** The dispatcher is valid only during this synchronous callback. */
export type BatchCallback<Result = unknown> = (dispatch: (command: ActionCommand) => void) => SynchronousResult<Result>;

/** Staged reads are valid only during the synchronous projection callback. */
export interface PreviewView extends ReadonlyEngineView {
  getPresentationRows(collectionPath: string): readonly CollectionRowEntry[];
  getCollectionRows(collectionPath: string): readonly CollectionRowEntry[];
}

export type PreviewCallback<Result> = (view: PreviewView, changeSet: ChangeSet) => SynchronousResult<Result>;

export interface IExecutionEngine {
  execute(commands: ActionCommand[]): ChangeSet;
  withPreview?<Result>(commands: ActionCommand[], project: PreviewCallback<Result>): Result;
}

export interface IWtEngine extends IExecutionEngine {
  registerFunction(
    name: string,
    arity: FunctionArity,
    evaluate: FunctionCallback,
    options?: FunctionRegistrationOptions,
  ): void;
  compile(schema: WtSchema, options?: CompileOptions): void;
  /** Advanced wrappers can forward this counter so detached history detects same-version recompilation. */
  getCompileRevision?(): number;
  getSchemaRevision(): number;
  getSchemaVersion(): string | undefined;
  registerPlugin(plugin: WtPlugin): void;
  updateRuntimeCallbacks(
    options?: Pick<EngineOptions, 'clock' | 'idGenerator' | 'onTrace' | 'onQueuedDispatchError' | 'logger'>,
  ): void;
  /** During commit notifications, queues the command and returns an empty ChangeSet. */
  dispatch(command: ActionCommand): ChangeSet;
  batch<Result>(fn: BatchCallback<Result>): ChangeSet;
  preview(commands: ActionCommand[]): ChangeSet;
  subscribe(listener: (cs: ChangeSet) => void): () => void;
  subscribeToCompiles(listener: () => void): () => void;
  destroy(): void;
  getBlackboard(): ReadonlyBlackboard;
  getCollectionLimits(): {
    readonly maxCollectionRows: number;
    readonly maxTotalCollectionRows: number;
    readonly maxCollectionIndex: number;
  };
  getSchema(): WtSchema;
  getFunctionRegistry(): IFunctionRegistryView;
  isCompiled(): boolean;
  isInTransaction(): boolean;
  isEmitting(): boolean;
  evaluateVisibility(): Record<string, boolean>;
  isFieldVisible(path: string): boolean;
  isComputedField(path: string): boolean;
  isDecimalInput(path: string): boolean;
  isDecimalResult(path: string): boolean;
  getDecimalOptions(): DecimalOptions;
  getVisibilityError(path: string): Readonly<EvalError> | undefined;
  appendItem(collectionPath: string, overrides?: Record<string, EngineValue>): ChangeSet;
  removeItem(collectionPath: string, index: number): ChangeSet;
  moveItemByKey?(collectionPath: string, rowKey: string, toPosition: number): ChangeSet;
  getPresentationRows?(collectionPath: string): readonly CollectionRowEntry[];
  removeItemByKey(collectionPath: string, rowKey: string): ChangeSet;
  getCollectionRows(collectionPath: string): readonly CollectionRowEntry[];
  getCollectionRowKey(collectionPath: string, index: number): string | undefined;
  resolveCollectionPath(collectionPath: string, rowKey: string, fieldName: string): string;
  explain(path: string): FieldExplanation;
  exportCollectionRows?(): Record<string, readonly CollectionRowEntry[]>;
  exportState(): ExportedEngineState;
  importState(state: ExportedEngineState, options?: ImportStateOptions): ChangeSet;
}
