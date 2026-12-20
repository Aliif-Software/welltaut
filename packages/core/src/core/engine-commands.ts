import { CommandType, EvalPhase, ErrorCode, FieldMetadataKey } from '../constants';
import { isDecimalInput, normalizeDecimalInput } from '../precision/decimal-input';
import { inferContainers } from './container-presence';
import { EngineCompiler } from './engine-compiler';
import type { EngineEvaluation } from './engine-evaluation';
import { EngineEvents } from './engine-events';
import { resolveWildcardTemplateField } from './engine-precision';
import { EngineSchema } from './engine-schema';
import {
  importEngineState,
  type EngineStateIoHost,
  type RuntimeCheckpoint,
} from './engine-state-io';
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
  MoveItemCommand,
  ExportedEngineState,
} from './model';
import {
  innermostRowOwner,
  normalizeToWildcard,
  rowSegments,
  type RowSegment,
  ROW_WILDCARD,
} from './path';
import { collectFields, type SchemaDiagnostic } from './schema-analyzer';
import { cloneField, validateCommand, rejectDiagnostic } from './schema-validator';
import { StateVersion } from './state-version';
import type { StructuredImport } from './structured-import';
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
      | 'captureCollectionPrecision'
      | 'markCollectionDependentsDirty'
      | 'markDirty'
      | 'positionChanged'
      | 'precision'
      | 'readRawNode'
      | 'stagePendingDeletion'
      | 'stagePendingValue'
    >,
    private readonly events: Pick<EngineEvents, 'lifecycleObservers' | 'hasPlugins'>,
  ) {}

  private structured?: StructuredImport;

  assertCanImport(): void {
    // A restore can replace keys directly, bypassing the normal command checks.
    this.structured?.conflict('');
  }

  runStructured(plan: StructuredImport, send: (command: ActionCommand) => void): void {
    this.structured = plan;
    try {
      plan.apply(send, this.tx.frameManager.currentFrame());
    } finally {
      delete this.structured;
    }
  }

  applyValidatedCommand(command: ActionCommand): ActionCommand {
    const planned = this.structured?.checkCommand(command);
    this.assertValidCommand(command);
    if (planned && command.type === CommandType.AppendItem)
      return this.applyAppendItemCommand(command, false);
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
    [CommandType.MoveItem]: (command) => this.applyMoveItemCommand(command),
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
      // A V2 import may have just restored an absent parent of the same default.
      this.model.containers.include(command.path, this.tx.frameManager.currentFrame());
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
    const previousField = fieldExists ? this.model.schema[command.path] : undefined;
    const rows = rowSegments(command.path);
    const changesPrecision =
      !fieldExists ||
      rows.some(({ collectionPath }) => !Object.hasOwn(this.model.schema, collectionPath)) ||
      Object.hasOwn(command.payload, FieldMetadataKey.Rule) ||
      Object.hasOwn(command.payload, FieldMetadataKey.Precision);
    if (changesPrecision) this.evaluation.captureCollectionPrecision(true);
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
    }
    // Preserve the raw revision per accepted patch. Identical metadata can reset
    // an editor without invalidating the adapter's declaration and binding cache.
    if (previousField && addedPaths.length === 0 && valuesEqual(previousField, newField)) {
      const frame = this.tx.frameManager.currentFrame();
      if (frame) frame.unchangedMetadataWrites++;
      this.model.bumpSchemaRevision();
      if (command.payload.value !== undefined && newField.rule === undefined) {
        this.applySetValueCommand({
          ...command,
          type: CommandType.SetValue,
          payload: command.payload.value,
        });
      } else this.tx.transactionCoordinator.recordUnchangedWrite(command.path);
      // An existing rule may now resolve a previously missing ancestor.
      this.evaluation.markDirty([command.path]);
      return command;
    }
    if (newField.rule === undefined && command.payload.value === undefined) {
      // Removing a formula retains its staged result. Plain inputs already
      // have their latest value and need no calculation or precision flush.
      if (this.model.compiledFields.get(command.path)?.ruleAST?.ok) {
        this.evaluation.flushDirty(command.path);
      }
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
    if (this.model.positionBindings) {
      const report = ({ reason, path, error, message }: SchemaDiagnostic) => {
        if (reason)
          throw new WtProtocolError(error, message, {
            operation: CommandType.PatchMetadata,
            reason,
            path,
          });
      };
      if (!fieldExists) this.model.positionDeclarations.checkDeclaration(command.path, report);
      this.model.positionDeclarations.checkExpressions(
        command.path,
        fieldExists ? command.payload : clonedField,
        this.model.schema,
        report,
        previousField,
      );
    }
    this.model.bumpSchemaRevision();
    this.compiler.recompileField(command.path, clonedField);
    if (!clonedField.rule && this.evaluation.readRawNode(command.path)?.kind === 'value') {
      this.model.containers.include(command.path, this.tx.frameManager.currentFrame());
    }
    const declared = !fieldExists || addedPaths.length > 0;
    const reboundPaths = declared
      ? this.compiler.rebindAfterFieldDeclaration(command.path, addedPaths)
      : [];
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

    // Only a changed reader or a new wildcard member can close a cycle.
    const affected = [command.path, ...reboundPaths];
    const plan = this.model.planReboundFields(affected, []);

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
    this.evaluation.markDirty(affected);
    if (changesPrecision) this.notifyPrecisionChanged(plan);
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
          this.model.containers.include(collectionPath, this.tx.frameManager.currentFrame(), true);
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
          this.model.containers.include(collectionPath, this.tx.frameManager.currentFrame(), true);
          if (this.model.positionBindings) this.model.positions.attach(collectionPath, index);
          this.tx.frameManager.recordNewRow(collectionPath, addedKey);
        }
      }
    }
    return addedPaths;
  }

  private notifyPrecisionChanged(plan: readonly string[]): void {
    if (this.tx.inPreview) return;
    // A null intermediate can keep its value while its consumers switch to Decimal.
    for (const observer of Array.from(this.events.lifecycleObservers))
      observer.onPrecisionChanged?.(plan);
  }

  private applyAppendItemCommand(
    command: AppendItemCommand,
    applyDefaults = true,
  ): AppendItemCommand {
    this.evaluation.captureCollectionPrecision();
    const addedPaths = this.compiler.handleAppendItem(command, undefined, applyDefaults);
    if (this.tx.activeTrace !== null) {
      this.tx.activeTrace.triggeredPaths.add(command.path);
      for (const added of addedPaths) this.tx.activeTrace.triggeredPaths.add(added);
    }
    this.recomputeCollectionDependents(command.path, addedPaths);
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

  private applyMoveItemCommand({ path, rowKey, toPosition }: MoveItemCommand): void {
    const registry = this.model.rowRegistry;
    const order = registry.order(path);
    const operation = 'moveItemByKey';
    if (
      !order ||
      typeof rowKey !== 'string' ||
      !rowKey.trim() ||
      registry.getConcreteIndex(path, rowKey) === undefined
    ) {
      throw new WtProtocolError(
        ErrorCode.InvalidCommand,
        'Expected a live row key in this collection.',
        {
          operation,
          path,
          rowKey,
          reason: 'rowKey',
        },
      );
    }
    if (
      !Number.isSafeInteger(toPosition) ||
      toPosition < 0 ||
      toPosition >= registry.getRowCount(path)
    ) {
      throw new WtProtocolError(ErrorCode.InvalidCommand, 'Expected a valid final row position.', {
        operation,
        path,
        rowKey,
        reason: 'position',
        actual: toPosition,
      });
    }
    const from = order.move(rowKey, toPosition, this.tx.frameManager.rowBaseline(path));
    if (from === undefined || from === toPosition) return;
    registry.invalidateOrder(path);
    this.tx.frameManager.pushStructuralUndoOp({
      kind: 'move',
      collectionPath: path,
      rowKey,
      from,
      to: toPosition,
    });
    this.model.positions.shift(
      path,
      Math.min(from, toPosition),
      Math.max(from, toPosition),
      this.evaluation.positionChanged,
    );
    this.tx.activeTrace?.triggeredPaths.add(path);
  }

  private applyRemoveItemCommand(command: RemoveItemCommand, grouped = false): void {
    const hadRowKey = this.model.rowRegistry.getRowKey(command.path, command.index) !== undefined;
    const previous = this.evaluation.captureCollectionPrecision();
    const removedPaths = this.compiler.handleRemoveItem(
      command,
      previous
        ? (rowPaths) => {
            for (const path of rowPaths) {
              if (!previous.has(path)) {
                const decimal = this.evaluation.precision.isEffectiveDecimalPath(path);
                this.tx.frameManager.recordIndexedPrecisionWrite(previous, path, undefined);
                previous.set(path, decimal);
              }
            }
          }
        : undefined,
      grouped,
    );
    if (removedPaths.length > 0 || hadRowKey) {
      if (this.tx.activeTrace !== null) {
        this.tx.activeTrace.triggeredPaths.add(command.path);
        for (const removed of removedPaths) this.tx.activeTrace.triggeredPaths.add(removed);
      }
      this.recomputeCollectionDependents(command.path, removedPaths);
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
  ): void {
    if (touchedPaths?.length) {
      const rebound = this.compiler.rebindImplicitAncestors(collectionPath, touchedPaths);
      if (rebound) this.refreshReboundFields(rebound, touchedPaths);
    }
    this.evaluation.markCollectionDependentsDirty(collectionPath, touchedPaths);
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
    validateCommand(
      command,
      this.model.schema,
      this.model.parser,
      this.model.registry,
      this.model.positionBindings,
    );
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
    checkpoint?: RuntimeCheckpoint,
  ): ChangeSet {
    this.assertCanImport();
    const runtimeSchema = checkpoint?.schema;
    const rebuild = runtimeSchema !== undefined && !valuesEqual(runtimeSchema, this.model.schema);
    const partialRows = new Set<string>();
    return importEngineState(
      host,
      {
        // A checkpoint includes the results of plugin derivations, even after migration.
        ...(checkpoint
          ? { replayCommand: (cmd: ActionCommand) => this.applyValidatedCommand(cmd) }
          : {}),
        // A derivation can read the rank after each command. Only unobserved
        // import pruning can defer shifted owners until the grouped rebind.
        ...(this.model.positionBindings && (!this.events.hasPlugins || checkpoint)
          ? {
              prune: (command: RemoveItemCommand) => {
                this.assertValidCommand(command);
                this.applyRemoveItemCommand(command, true);
              },
            }
          : {}),
        getReadonlySchema: () => this.model.schema,
        restoreRuntimeSchema: (schema) => {
          if (!rebuild) return;
          this.restoreRuntimeSchema(schema);
          if (checkpoint?.sourceRows) this.restoreCollectionRows(checkpoint.sourceRows);
        },
        materializeItem: (collectionPath, index, { existingRow, applyDefaults }) => {
          if (existingRow) {
            // Rollback must restore the original dependency and validation indexes too.
            if (partialRows.size === 0)
              this.tx.frameManager.ensureFullBackup(() => this.model.createStateBackup());
            partialRows.add(`${collectionPath}[${index}].`);
          }
          this.evaluation.captureCollectionPrecision();
          return this.compiler.handleAppendItem(
            { type: CommandType.AppendItem, path: collectionPath, payload: {} },
            index,
            applyDefaults,
            state.version === StateVersion.Ordered,
          );
        },
        recomputeCollectionDependents: (collectionPath, touchedPaths) => {
          this.recomputeCollectionDependents(collectionPath, touchedPaths);
        },
        restoreCollectionRows: (rows) => {
          this.restoreCollectionRows(
            rows,
            state.version === StateVersion.Ordered ? state.order : undefined,
          );
          if (partialRows.size > 0) this.rebindRestoredRows(partialRows);
        },
        restorePresence: (containers) =>
          this.model.containers.replace(containers, this.tx.frameManager.currentFrame()),
        markStateImported: () => {
          if (state.version === StateVersion.Legacy) {
            this.model.containers.replace(
              inferContainers(
                this.model.schema,
                (path) => this.evaluation.readRawNode(path) !== undefined,
                this.model.rowRegistry.getTrackedCollections().keys(),
              ),
              this.tx.frameManager.currentFrame(),
            );
          }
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
      checkpoint,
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
    collectFields(
      target,
      this.model.parser,
      (issue) => rejectDiagnostic(issue, 'importState'),
      this.model.registry,
    );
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
    order?: Readonly<Record<string, readonly string[]>>,
  ): void {
    const before = this.model.rowRegistry.cloneRowsMap();
    this.tx.frameManager.ensureFullBackup(() => this.model.createStateBackup());
    this.model.rowRegistry.restoreRows(this.model.schema, rows, order);
    this.model.positions.rebuild(this.evaluation.positionChanged);
    if (this.model.rowRegistry.hasSnapshotChanged(before)) {
      this.model.visibilityStore.clearTxCache();
      const rowDeps = Array.from(this.model.indexed.pending).filter((dep) =>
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
    for (const [path, rows] of before) this.tx.frameManager.recordRows(path, rows);
    for (const [path, rows] of this.model.rowRegistry.getTrackedCollections()) {
      const prior = before.get(path);
      for (const key of rows.keys()) {
        if (!prior?.has(key)) this.tx.frameManager.recordNewRow(path, key);
      }
    }
  }
}
