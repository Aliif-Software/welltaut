import { captureAction, encodeAction } from './commands.mts';
import type { ChangeSet, EngineOptions } from './engine-options.mjs';
import { fieldNode, type Board } from './engine-view.mts';
import type { Engine } from './engine.mjs';
import { parseExpression } from './expressions.mts';
import { immutable } from './immutable.mts';
import type { Lifecycle, LifecycleQueries } from './lifecycle.mjs';
import type { Runtime, RestoreRequest, Mutation, TransitionPlan } from './protocol.mjs';
import { request } from './request.mts';
import type { RowIndex } from './rows.mjs';
import { expressionSource } from './syntax.mts';

export type InternalHost = LifecycleQueries & {
  planTransition(plan: TransitionPlan): Extract<Mutation, { type: 'SET_VALUE' }>[] | undefined;
} & Pick<Lifecycle, 'adapters' | 'attachLifecycleObserver'>;

// Expose the narrow read and restore operations shared by history, validation and adapters.
export function createInternalHost(
  engine: Engine,
  board: Board,
  runtime: Pick<Runtime, 'createSession'>,
  lifecycle: Lifecycle,
  rows: RowIndex,
  logger: () => EngineOptions['logger'],
  publish: (operation: { restore: RestoreRequest } | { batch: Mutation[] }) => ChangeSet,
): InternalHost {
  const schema = () => (engine.isCompiled() ? request(engine.session, { schema: null }).schema : {});
  return {
    adapters: lifecycle.adapters,
    planTransition(plan) {
      return request(engine.session, { transitionPlan: plan }).commands;
    },
    parseExpression: (source) => parseExpression(runtime, source),
    evaluateFieldExpression: (path, node, _dependencies, value) =>
      request(engine.readSession, {
        fieldExpression: { path, source: expressionSource(node), ...(value !== undefined && { value }) },
      }).result,
    getVisibilityError: (path) => engine.getVisibilityError(path),
    getVisibilityErrors: () =>
      new Map(Object.entries(request(engine.readSession, { visibility: null }).visibilityErrors)),
    attachLifecycleObserver: lifecycle.attachLifecycleObserver,
    getCompileRevision: () => engine.getCompileRevision(),
    getLogger: logger,
    validationIndex: { rows },
    lookupField: (path) => {
      if (!path || !engine.isCompiled() || engine.isInTransaction() || engine.inPreview()) return undefined;
      const { field } = request(engine.session, { lookup: path });
      if (!field) return undefined;
      for (const ancestor of field.ancestors) {
        rows.getRowKey(ancestor.collectionPath, ancestor.index, ancestor);
      }
      return immutable(field);
    },
    getRawBlackboardNode: (path) => {
      const node = lifecycle.committedValue(path);
      // The published change already owns and deeply freezes this value.
      if (node) return Object.freeze(node);
      if (engine.isCompiled() && (engine.isInTransaction() || engine.inPreview())) {
        const response = engine.readSession.execute({ read: [path] });
        return response.ok ? immutable(fieldNode(response, path)) : undefined;
      }
      return board.get(path);
    },
    isInPreview: () => engine.inPreview(),
    getReadonlySchema: () => (engine.isInTransaction() && !engine.inPreview() ? schema() : engine.getSchema()),
    captureRuntimeSchema: schema,
    restoreHistoryCheckpoint: (state, schema, options, sourceRows) => {
      engine.assertWritable();
      return publish({
        restore: {
          state,
          ...(schema && { schema }),
          ...(options && { options }),
          ...(sourceRows && { sourceRows }),
        },
      });
    },
    replayHistoryCommands: (commands) => {
      engine.assertWritable();
      publish({ batch: commands.map(captureAction).map(encodeAction) });
    },
  };
}
