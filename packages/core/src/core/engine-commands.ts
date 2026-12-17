import { CommandType, EvalPhase, ErrorCode, FieldMetadataKey } from '../constants';
import { INDEXED_DEPENDENCIES } from '../graph/dependency-graph';
import { isDecimalInput, normalizeDecimalInput } from '../precision/decimal-input';
import { EngineCompiler } from './engine-compiler';
import type { EngineEvaluation } from './engine-evaluation';
import { EngineEvents } from './engine-events';
import { resolveWildcardTemplateField } from './engine-precision';
import { EngineSchema } from './engine-schema';
import { importEngineState, type EngineStateIoHost } from './engine-state-io';
import { WtProtocolError } from './errors';
import {
  WtSchema,
  WtField,
  ActionCommand,
  ChangeSet,
  CollectionRowEntry,
  ImportStateOptions,
  ValueNode,
  SetValueCommand,
  DeleteCommand,
  ResetCommand,
  PatchMetadataCommand,
  AppendItemCommand,
  RemoveItemCommand,
  ExportedEngineState,
} from './model';
import {
  innermostRowOwner,
  normalizeToWildcard,
  rowSegments,
  type RowSegment,
  ROW_WILDCARD,
} from './path';
import { cloneField, validateCommand } from './schema-validator';
import { setOwnProperty, cloneValue, nodeEquals, valuesEqual } from './transaction';
import { TransactionSession } from './transaction-session';

export class EngineCommands {
  constructor(
    private readonly model: EngineSchema,
    private readonly tx: Pick<
      TransactionSession,
      'activeTrace' | 'blackboard' | 'frameManager' | 'inPreview' | 'transactionCoordinator'
    >,
    private readonly compiler: EngineCompiler,
    private readonly evaluation: Pick<
      EngineEvaluation,
      | 'enrichEvalError'
      | 'flushDirty'
      | 'hasDecimalEvaluator'
      | 'markCollectionDependentsDirty'
      | 'markDirty'
      | 'precision'
      | 'readRawNode'
      | 'stagePendingDeletion'
      | 'stagePendingValue'
    >,
    private readonly events: Pick<EngineEvents, 'lifecycleObservers' | 'hasPlugins'>,
  ) {}

  applyValidatedCommand(command: ActionCommand): ActionCommand {
    this.assertValidCommand(command);
    if (
      command.type === CommandType.SetValue &&
      isDecimalInput(this.model.schema[command.path], this.model.defaultPrecision)
    ) {
      command = {
        ...command,
        payload: normalizeDecimalInput(
          command.payload,
          this.model.decimalArithmetic,
          ErrorCode.InvalidCommand,
        ),
      };
    }
    return this.applyCommand(command);
  }

  private readonly commandHandlers: {
    readonly [K in CommandType]: (
      command: Extract<ActionCommand, { type: K }>,
    ) => ActionCommand | void;
  } = {
    [CommandType.SetValue]: (command) => this.applySetValueCommand(command),
    [CommandType.Delete]: (command) => this.applyDeleteCommand(command),
    [CommandType.Reset]: (command) => this.applyResetCommand(command),
    [CommandType.PatchMetadata]: (command) => this.applyPatchMetadataCommand(command),
    [CommandType.AppendItem]: (command) => this.applyAppendItemCommand(command),
    [CommandType.RemoveItem]: (command) => this.applyRemoveItemCommand(command),
  };

  private applyCommand(command: ActionCommand): ActionCommand {
    if (!Object.hasOwn(this.commandHandlers, command.type)) {
      throw new WtProtocolError(
        ErrorCode.InvalidCommand,
        `Unknown command type: ${String(command.type)}`,
      );
    }
    const handler = this.commandHandlers[command.type] as (
      target: ActionCommand,
    ) => ActionCommand | void;
    return handler(command) ?? command;
  }

  private applySetValueCommand(command: SetValueCommand): void {
    if (this.isNoOpSetValue(command)) {
      this.tx.transactionCoordinator.recordUnchangedWrite(command.path);
      if (this.tx.activeTrace !== null) {
        this.tx.activeTrace.triggeredPaths.add(command.path);
        this.tx.activeTrace.skippedNoOpCount += 1;
      }
      return;
    }
    if (this.tx.activeTrace !== null) {
      this.tx.activeTrace.triggeredPaths.add(command.path);
    }
    this.evaluation.stagePendingValue(command.path, {
      kind: 'value',
      value: cloneValue(command.payload),
    });
    this.tx.transactionCoordinator.applyCommand(command);
    if (this.model.visibilityStore.isResetPath(command.path)) {
      this.tx.frameManager.markAffectedVisibility(command.path);
    }
    this.markDependentsDirty(command.path);
  }

  private applyPatchMetadataCommand(command: PatchMetadataCommand): PatchMetadataCommand {
    if (this.tx.activeTrace !== null) {
      this.tx.activeTrace.triggeredPaths.add(command.path);
    }
    this.tx.frameManager.ensureFullBackup(() => this.model.createStateBackup());
    const fieldExists = Object.hasOwn(this.model.schema, command.path);
    const rows = rowSegments(command.path);
    const previousPrecision =
      !fieldExists ||
      rows.some(({ collectionPath }) => !Object.hasOwn(this.model.schema, collectionPath)) ||
      Object.hasOwn(command.payload, FieldMetadataKey.Rule) ||
      Object.hasOwn(command.payload, FieldMetadataKey.Precision)
        ? this.evaluation.precision.captureIndexedPrecision(this.events.lifecycleObservers)
        : undefined;
    const template =
      !fieldExists && rows.length > 0
        ? resolveWildcardTemplateField(this.model.schema, command.path, {
            stopAtNearestAncestor: true,
          })
        : undefined;
    if (
      (template?.collection || template?.group) &&
      (command.payload.value !== undefined || command.payload.rule !== undefined)
    ) {
      throw new WtProtocolError(
        ErrorCode.InvalidCommand,
        `Cannot define a value or rule on container "${command.path}".`,
      );
    }
    const addedPaths = this.enforceAndTrackPatchedCollectionPath(command.path, rows, template);
    this.tx.frameManager.markAffectedVisibility(command.path);
    const newField = cloneField((fieldExists ? this.model.schema[command.path] : template) ?? {});
    for (const [key, entry] of Object.entries(command.payload)) {
      if (entry === undefined) {
        delete (newField as Record<string, unknown>)[key];
      } else {
        (newField as Record<string, unknown>)[key] = entry;
      }
    }
    const decimal = isDecimalInput(newField, this.model.defaultPrecision);
    if (decimal && newField.value !== undefined) {
      newField.value = normalizeDecimalInput(
        newField.value,
        this.model.decimalArithmetic,
        ErrorCode.InvalidCommand,
      );
    }
    if (decimal && command.payload.value !== undefined) {
      command = { ...command, payload: { ...command.payload, value: newField.value } };
    } else if (newField.rule === undefined && command.payload.value === undefined) {
      this.evaluation.flushDirty(command.path);
      const current = this.evaluation.readRawNode(command.path);
      if (current?.kind === 'error') {
        if (newField.value === undefined) {
          this.evaluation.stagePendingDeletion(command.path);
          this.tx.transactionCoordinator.stageDeletion(command.path);
        } else {
          const node: ValueNode = { kind: 'value', value: cloneValue(newField.value) };
          this.evaluation.stagePendingValue(command.path, node);
          this.tx.transactionCoordinator.stageNode(command.path, node);
        }
      } else if (current?.kind === 'value') {
        const value = decimal
          ? normalizeDecimalInput(
              current.value,
              this.model.decimalArithmetic,
              ErrorCode.InvalidCommand,
            )
          : current.value;
        if (value !== current.value || current.decimal !== undefined) {
          const node: ValueNode = { kind: 'value', value };
          this.evaluation.stagePendingValue(command.path, node);
          this.tx.transactionCoordinator.stageNode(command.path, node);
        }
      }
    }
    const clonedField = cloneField(newField);
    setOwnProperty(this.model.schema, command.path, clonedField);
    if (
      command.path.includes('[') &&
      (Object.hasOwn(command.payload, FieldMetadataKey.Precision) ||
        Object.hasOwn(command.payload, FieldMetadataKey.Rule))
    ) {
      this.model.overriddenWildcardPaths.add(normalizeToWildcard(command.path));
    }
    this.model.bumpSchemaRevision();
    this.compiler.recompileField(command.path, clonedField);
    const declared = !fieldExists || addedPaths.length > 0;
    const reboundPaths = declared ? this.compiler.rebindAfterFieldDeclaration(command.path) : [];
    if (declared && rows.length > 0) {
      const targets = new Set<string>();
      const collectMembership = (path: string) => {
        for (const target of this.model.dependencyGraph.getDependents(path + ROW_WILDCARD)) {
          targets.add(target);
        }
      };
      for (const { collectionPath } of rows) {
        collectMembership(collectionPath);
        const normalized = normalizeToWildcard(collectionPath);
        if (normalized !== collectionPath) collectMembership(normalized);
      }
      for (const target of targets) reboundPaths.push(target);
    }
    for (const added of addedPaths) {
      if (added !== command.path) reboundPaths.push(added);
    }

    this.model.assertAcyclic();

    if (
      Object.hasOwn(command.payload, FieldMetadataKey.Value) &&
      command.payload.value !== undefined &&
      clonedField.rule === undefined
    ) {
      this.evaluation.stagePendingValue(command.path, {
        kind: 'value',
        value: cloneValue(command.payload.value),
      });
    }
    this.tx.transactionCoordinator.applyCommand(command);
    this.collectPrecisionChanges(previousPrecision, reboundPaths);
    const affected = [command.path, ...reboundPaths];
    this.evaluation.markDirty(affected);
    if (previousPrecision) {
      this.notifyPrecisionChanged(this.model.dependencyGraph.getExecutionPlan(affected));
    }
    return command;
  }

  private enforceAndTrackPatchedCollectionPath(
    path: string,
    rows: readonly RowSegment[],
    template?: WtField,
  ): string[] {
    const addedPaths: string[] = [];
    for (const { collectionPath, index } of rows) {
      this.model.assertCollectionIndex(collectionPath, index);
      let collectionField = Object.hasOwn(this.model.schema, collectionPath)
        ? this.model.schema[collectionPath]
        : undefined;
      if (!collectionField && collectionPath.includes('[')) {
        const template = resolveWildcardTemplateField(this.model.schema, collectionPath, {
          stopAtNearestAncestor: true,
        });
        if (template?.collection) {
          // A patch may be the first declaration in a sparse nested row. Materialize the
          // collection itself so key assignment, limits and later removal agree with append.
          collectionField = cloneField(template);
          setOwnProperty(this.model.schema, collectionPath, collectionField);
          this.compiler.recompileField(collectionPath, collectionField);
          addedPaths.push(collectionPath);
          if (collectionField.visibility)
            this.tx.frameManager.markAffectedVisibility(collectionPath);
        }
      }
      if (!collectionField?.collection?.itemSchema) continue;
      if (template !== undefined) {
        // Container visibility and child rules need the same row inputs as scalar rules.
        const added = this.compiler.handleAppendItem(
          { type: CommandType.AppendItem, path: collectionPath },
          index,
        );
        for (const item of added) addedPaths.push(item);
        continue;
      }
      if (this.model.rowRegistry.getRowKey(collectionPath, index) === undefined) {
        this.model.assertRowCapacity(collectionPath);
        const addedKey = this.model.rowRegistry.registerRow(collectionPath, index);
        if (addedKey !== undefined) {
          this.tx.frameManager.recordRowBaseline(collectionPath, addedKey, undefined);
        }
      }
      const rowPrefix = `${collectionPath}[${index}].`;
      this.model.rowRegistry.trackAdHocRowField(
        path,
        rowPrefix,
        collectionField.collection.itemSchema,
      );
    }
    return addedPaths;
  }

  private captureCollectionPrecision(): Map<string, boolean> | undefined {
    return this.evaluation.hasDecimalEvaluator
      ? this.evaluation.precision.captureIndexedPrecision(this.events.lifecycleObservers)
      : undefined;
  }

  private collectPrecisionChanges(
    previous: ReadonlyMap<string, boolean> | undefined,
    affected: string[],
  ): void {
    if (!previous) return;
    for (const [path, decimal] of previous) {
      if (this.evaluation.precision.isEffectiveDecimalPath(path) !== decimal) affected.push(path);
    }
  }

  private notifyPrecisionChanged(plan: readonly string[]): void {
    if (this.tx.inPreview) return;
    // A null intermediate can keep its value while its consumers switch to Decimal.
    for (const observer of Array.from(this.events.lifecycleObservers))
      observer.onPrecisionChanged?.(plan);
  }

  private applyAppendItemCommand(command: AppendItemCommand): AppendItemCommand {
    const previous = this.captureCollectionPrecision();
    const addedPaths = this.compiler.handleAppendItem(command);
    if (this.tx.activeTrace !== null) {
      this.tx.activeTrace.triggeredPaths.add(command.path);
      for (const added of addedPaths) this.tx.activeTrace.triggeredPaths.add(added);
    }
    this.recomputeCollectionDependents(command.path, addedPaths, previous);
    if (!command.payload || !this.events.hasPlugins) return command;
    const entries = { ...command.payload };
    for (const path of addedPaths) {
      const rowEnd = path.indexOf('].', command.path.length);
      if (rowEnd < 0) continue;
      const relative = path.slice(rowEnd + 2);
      if (!Object.hasOwn(entries, relative) || !this.model.isDecimalInput(path)) continue;
      const node = this.evaluation.readRawNode(path);
      if (node?.kind === 'value') setOwnProperty(entries, relative, cloneValue(node.value));
    }
    return { ...command, payload: entries };
  }

  private applyRemoveItemCommand(command: RemoveItemCommand): void {
    const hadRowKey = this.model.rowRegistry.getRowKey(command.path, command.index) !== undefined;
    const previous = this.captureCollectionPrecision();
    const removedPaths = this.compiler.handleRemoveItem(
      command,
      previous
        ? (rowPaths) => {
            for (const path of rowPaths) {
              if (!previous.has(path)) {
                previous.set(path, this.evaluation.precision.isEffectiveDecimalPath(path));
              }
            }
          }
        : undefined,
    );
    if (removedPaths.length > 0 || hadRowKey) {
      if (this.tx.activeTrace !== null) {
        this.tx.activeTrace.triggeredPaths.add(command.path);
        for (const removed of removedPaths) this.tx.activeTrace.triggeredPaths.add(removed);
      }
      this.recomputeCollectionDependents(command.path, removedPaths, previous);
    } else if (this.tx.activeTrace !== null) {
      this.tx.activeTrace.triggeredPaths.add(command.path);
      this.tx.activeTrace.skippedNoOpCount += 1;
    }
  }

  private applyDeleteCommand(command: DeleteCommand): void {
    if (this.tx.activeTrace !== null) {
      this.tx.activeTrace.triggeredPaths.add(command.path);
    }
    this.tx.transactionCoordinator.applyCommand(command);
    this.evaluation.stagePendingDeletion(command.path);
    if (this.model.compiledFields.get(command.path)?.visibilityAST?.ok) {
      this.tx.frameManager.markAffectedVisibility(command.path);
    }
    this.markDependentsDirty(command.path);
  }

  private applyResetCommand(command: ResetCommand): void {
    this.tx.transactionCoordinator.applyCommand(command);
    for (const path of this.syncPendingTransactionState()) {
      if (this.tx.activeTrace !== null) {
        this.tx.activeTrace.triggeredPaths.add(path);
      }
      if (this.model.visibilityStore.isResetPath(path)) {
        this.tx.frameManager.markAffectedVisibility(path);
      }
      this.markDependentsDirty(path);
    }
  }

  private markDependentsDirty(changedPath: string): void {
    if (this.model.compiledFields.get(changedPath)?.visibilityAST?.ok) {
      this.tx.frameManager.markAffectedVisibility(changedPath);
    }
    this.evaluation.markDirty(this.model.dependencyGraph.getDependents(changedPath));
  }

  private recomputeCollectionDependents(
    collectionPath: string,
    touchedPaths: readonly string[] | undefined,
    previous: ReadonlyMap<string, boolean> | undefined,
  ): void {
    if (touchedPaths?.length) {
      const rebound = this.compiler.rebindImplicitAncestors(collectionPath, touchedPaths);
      if (rebound) this.refreshReboundFields(rebound, touchedPaths);
    }
    const changed: string[] = [];
    this.collectPrecisionChanges(previous, changed);
    if (changed.length > 0 && this.events.lifecycleObservers.size > 0) {
      this.notifyPrecisionChanged(this.model.dependencyGraph.getExecutionPlan(changed));
    }
    this.evaluation.markCollectionDependentsDirty(
      collectionPath,
      changed.length === 0 ? touchedPaths : [...(touchedPaths ?? []), ...changed],
    );
  }

  private syncPendingTransactionState(): string[] {
    const affectedPaths = new Set<string>();
    for (const [path, node] of this.tx.transactionCoordinator.getPendingChanges()) {
      if (
        !nodeEquals(this.tx.frameManager.readPendingNode(path), node) ||
        this.tx.frameManager.isPendingDeleted(path)
      ) {
        this.evaluation.stagePendingValue(path, node);
      }
      affectedPaths.add(path);
    }
    for (const path of this.tx.transactionCoordinator.getDeletedPaths()) {
      if (
        !this.tx.frameManager.isPendingDeleted(path) ||
        this.tx.frameManager.hasPendingValue(path)
      ) {
        this.evaluation.stagePendingDeletion(path);
      }
      affectedPaths.add(path);
    }
    return Array.from(affectedPaths);
  }

  private assertValidCommand(command: ActionCommand): void {
    validateCommand(command, this.model.schema, this.model.parser);
  }

  private isNoOpSetValue(
    command: Extract<ActionCommand, { type: typeof CommandType.SetValue }>,
  ): boolean {
    if (this.tx.frameManager.isPendingDeleted(command.path)) return false;
    const staged = this.tx.frameManager.readPendingNode(command.path);
    const current = staged ?? this.tx.blackboard.get(command.path);
    return current?.kind === 'value' && valuesEqual(current.value, command.payload);
  }

  restoreState(
    host: EngineStateIoHost,
    state: ExportedEngineState,
    options?: ImportStateOptions,
    checkpoint?: { readonly schema: Readonly<WtSchema> | undefined },
  ): ChangeSet {
    const runtimeSchema = checkpoint?.schema;
    const rebuild = runtimeSchema !== undefined && !valuesEqual(runtimeSchema, this.model.schema);
    let previous: ReadonlyMap<string, boolean> | undefined;
    const partialRows = new Set<string>();
    return importEngineState(
      host,
      {
        // A checkpoint includes the results of plugin derivations, even after migration.
        ...(checkpoint
          ? { replayCommand: (cmd: ActionCommand) => this.applyValidatedCommand(cmd) }
          : {}),
        getReadonlySchema: () => this.model.schema,
        restoreRuntimeSchema: (schema) => {
          if (rebuild) this.restoreRuntimeSchema(schema);
        },
        materializeItem: (collectionPath, index, { existingRow, applyDefaults }) => {
          if (existingRow) {
            // Rollback must restore the original dependency and validation indexes too.
            if (partialRows.size === 0)
              this.tx.frameManager.ensureFullBackup(() => this.model.createStateBackup());
            partialRows.add(`${collectionPath}[${index}].`);
          }
          previous ??= this.captureCollectionPrecision();
          return this.compiler.handleAppendItem(
            { type: CommandType.AppendItem, path: collectionPath, payload: {} },
            index,
            applyDefaults,
          );
        },
        recomputeCollectionDependents: (collectionPath, touchedPaths) => {
          this.recomputeCollectionDependents(collectionPath, touchedPaths, previous);
          previous = undefined;
        },
        restoreCollectionRows: (rows) => {
          this.restoreCollectionRows(rows);
          if (partialRows.size > 0) this.rebindRestoredRows(partialRows);
        },
        markStateImported: () => {
          if (rebuild) {
            this.model.visibilityStore.clearTxCache();
            this.compiler.initializeComputedValues();
            this.model.visibilityStore.clearTxCache();
          }
          this.tx.frameManager.markImportedState();
        },
        hasCurrentValue: (path) => this.evaluation.readRawNode(path) !== undefined,
      },
      state,
      options,
      runtimeSchema,
    );
  }

  /** A restored sibling can shadow a root input. Rebind once after all rows have their keys. */
  private rebindRestoredRows(prefixes: ReadonlySet<string>): void {
    const changed = this.compiler.rebindFieldDependencies((path) => {
      const row = innermostRowOwner(path);
      const prefix = row && path.slice(0, row.end + 1);
      return prefix !== undefined && prefixes.has(prefix);
    });
    this.refreshReboundFields(changed);
  }

  private refreshReboundFields(changed: string[], touchedPaths?: readonly string[]): void {
    if (changed.length === 0) return;
    const plan = this.model.planReboundFields(changed, touchedPaths);
    this.evaluation.precision.clear();
    this.model.visibilityStore.clearTxCache();
    this.evaluation.markDirty(plan);
    this.notifyPrecisionChanged(plan);
  }

  /** Rebuild derived indexes inside the import frame without firing compile or resetting history. */
  private restoreRuntimeSchema(target: Readonly<WtSchema>): void {
    this.tx.frameManager.ensureFullBackup(() => this.model.createStateBackup());
    const previous = this.model.replaceRuntimeSchema(target);
    for (const [path, field] of Object.entries(previous)) {
      const removed = !Object.hasOwn(target, path);
      if (removed || (field.rule !== undefined && target[path]?.rule === undefined)) {
        this.evaluation.stagePendingDeletion(path);
        this.tx.transactionCoordinator.stageDeletion(path);
      }
      if (removed) {
        for (const observer of Array.from(this.events.lifecycleObservers))
          observer.onFieldRemoved?.(path);
      } else if (field.visibility) {
        this.tx.frameManager.markAffectedVisibility(path);
      }
    }
    this.compiler.compileSchemaFields(false);
    for (const [path, compiled] of this.model.compiledFields) {
      if (compiled.visibilityAST?.ok) this.tx.frameManager.markAffectedVisibility(path);
    }
  }

  /** Restores exported row identity inside an importState() transaction, preventing phantom rows. */
  private restoreCollectionRows(
    rows?: Readonly<Record<string, readonly CollectionRowEntry[]>>,
  ): void {
    const before = this.model.rowRegistry.cloneRowsMap();
    this.tx.frameManager.ensureFullBackup(() => this.model.createStateBackup());
    this.model.rowRegistry.restoreRows(this.model.schema, rows);
    if (this.model.rowRegistry.hasSnapshotChanged(before)) {
      this.model.visibilityStore.clearTxCache();
      const rowDeps = Array.from(this.model.dependencyGraph[INDEXED_DEPENDENCIES]()).filter((dep) =>
        dep.endsWith(ROW_WILDCARD),
      );
      if (rowDeps.length > 0) {
        this.evaluation.markDirty(rowDeps);
      }
      for (const [path, field] of this.model.compiledFields) {
        if (field.visibilityAST?.ok) this.tx.frameManager.markAffectedVisibility(path);
        if (!field.ruleAST?.ok || !path.includes('[')) continue;
        // Materialization can evaluate even constant rules before saved row keys are bound.
        const current = this.evaluation.readRawNode(path);
        if (current?.kind !== 'error') continue;
        const error = this.evaluation.enrichEvalError(path, current.error, EvalPhase.Evaluate);
        if (error.rowKey === current.error.rowKey) continue;
        const node: ValueNode = { kind: 'error', error };
        this.evaluation.stagePendingValue(path, node);
        this.tx.transactionCoordinator.stageNode(path, node);
      }
    }
    for (const [collectionPath, keyMap] of before) {
      for (const [rowKey, prevIndex] of keyMap) {
        this.tx.frameManager.recordRowBaseline(collectionPath, rowKey, prevIndex);
      }
    }
    for (const [collectionPath, entries] of Object.entries(this.model.rowRegistry.exportRows())) {
      const prevMap = before.get(collectionPath);
      for (const entry of entries) {
        this.tx.frameManager.recordRowBaseline(collectionPath, entry.key, prevMap?.get(entry.key));
      }
    }
  }
}
