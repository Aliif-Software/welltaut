import type { ActionCommand } from './command';
import type {
  FunctionArity,
  FunctionCallback,
  FunctionRegistrationOptions,
  IFunctionRegistryView,
} from './function';
import type {
  ChangeSet,
  CollectionRowEntry,
  CompileOptions,
  ExportedEngineState,
  FieldExplanation,
  ImportStateOptions,
} from './state';
import type { WtSchema, EngineValue, ReadonlyBlackboard } from './value';

export interface IWtEngine {
  registerFunction(
    name: string,
    arity: FunctionArity,
    evaluate: FunctionCallback,
    options?: FunctionRegistrationOptions,
  ): void;
  compile(schema: WtSchema, options?: CompileOptions): void;
  getSchemaVersion(): string | undefined;
  dispatch(command: ActionCommand): ChangeSet;
  batch(fn: (dispatch: (cmd: ActionCommand) => void) => void): ChangeSet;
  execute(commands: ActionCommand[]): ChangeSet;
  preview(commands: ActionCommand[]): ChangeSet;
  subscribe(listener: (cs: ChangeSet) => void): () => void;
  subscribeToCompiles(listener: () => void): () => void;
  destroy(): void;
  getBlackboard(): ReadonlyBlackboard;
  getSchema(): WtSchema;
  getFunctionRegistry(): IFunctionRegistryView;
  isCompiled(): boolean;
  isInTransaction(): boolean;
  isEmitting(): boolean;
  evaluateVisibility(): Record<string, boolean>;
  isFieldVisible(path: string): boolean;
  appendItem(collectionPath: string, overrides?: Record<string, EngineValue>): ChangeSet;
  removeItem(collectionPath: string, index: number): ChangeSet;
  removeItemByKey(collectionPath: string, rowKey: string): ChangeSet;
  getCollectionRows(collectionPath: string): readonly CollectionRowEntry[];
  getCollectionRowKey(collectionPath: string, index: number): string | undefined;
  resolveCollectionPath(collectionPath: string, rowKey: string, fieldName: string): string;
  explain(path: string): FieldExplanation;
  exportCollectionRows?(): Record<string, readonly CollectionRowEntry[]>;
  exportState(): ExportedEngineState;
  importState(state: ExportedEngineState, options?: ImportStateOptions): ChangeSet;
}
