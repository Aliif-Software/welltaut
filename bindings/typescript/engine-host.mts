import { captureAction, encodeAction } from './commands.mts';
import type { ChangeSet, EngineOptions } from './engine-options.mjs';
import type { Engine } from './engine.mjs';
import { createExpressionTools } from './expressions.mts';
import { immutable } from './immutable.mts';
import type { Lifecycle, LifecycleQueries } from './lifecycle.mjs';
import type { Runtime, Updates } from './protocol.mjs';
import { request } from './request.mts';
import type { RowIndex } from './rows.mjs';
import { expressionSource } from './syntax.mts';

export type InternalHost = LifecycleQueries & Pick<Lifecycle, 'adapters' | 'attachLifecycleObserver'>;

// Expose the narrow read and restore operations shared by history, validation and adapters.
export function createInternalHost(
  engine: Engine,
  runtime: Pick<Runtime, 'createSession'>,
  lifecycle: Lifecycle,
  rows: RowIndex,
  logger: () => EngineOptions['logger'],
  publish: (commit: () => Updates, imported?: boolean) => ChangeSet,
): InternalHost {
  const schema = () => (engine.isCompiled() ? request(engine.session, { schema: null }).schema : {});
  return {
    adapters: lifecycle.adapters,
    parseExpression: (source) => new (createExpressionTools(runtime).Parser)().parse(source),
    evaluateFieldExpression: (path, node, _dependencies, value) =>
      request(engine.readSession, {
        fieldExpression: { path, source: expressionSource(node), ...(value !== undefined && { value }) },
      }).result,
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
      return node ? Object.freeze(node) : engine.getBlackboard().get(path);
    },
    isInPreview: () => engine.inPreview(),
    getReadonlySchema: () => (engine.isInTransaction() ? schema() : engine.getSchema()),
    captureRuntimeSchema: schema,
    restoreHistoryCheckpoint: (state, schema, options, sourceRows) => {
      engine.assertWritable();
      return publish(
        () =>
          request(engine.session, {
            restore: {
              state,
              ...(schema && { schema }),
              ...(options && { options }),
              ...(sourceRows && { sourceRows }),
            },
          }),
        true,
      );
    },
    replayHistoryCommands: (commands) => {
      engine.assertWritable();
      publish(() => request(engine.session, { batch: commands.map(captureAction).map(encodeAction) }));
    },
  };
}
