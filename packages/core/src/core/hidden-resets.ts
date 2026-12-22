import { ErrorCode } from '../constants';
import { WtProtocolError } from './errors';
import type { ValueNode } from './model';
import type { TransactionSession } from './transaction-session';
import type { VisibilityEvaluation, VisibilityStateStore } from './visibility-runtime';

export interface HiddenResetContext {
  readonly visibilityStore: VisibilityStateStore;
  readonly tx: Pick<TransactionSession, 'blackboard' | 'frameManager' | 'transactionCoordinator'>;
  readonly maxHiddenResetPasses: number;
  resolveFieldVisibilityLive(path: string): VisibilityEvaluation;
  invalidateTxVisibilityCacheFor(path: string): void;
  recomputeDependents(path: string): readonly string[];
  stagePendingValue(path: string, node: ValueNode): void;
}

export function applyCompileHiddenResets(context: HiddenResetContext): void {
  const { visibilityStore, tx, maxHiddenResetPasses } = context;
  if (!visibilityStore.hasResetPaths()) return;
  visibilityStore.withTemporaryTxCache(() => {
    let changed = false;
    for (let pass = 0; pass < maxHiddenResetPasses; pass++) {
      changed = false;
      for (const path of visibilityStore.getResetPaths()) {
        const visibility = context.resolveFieldVisibilityLive(path);
        if (visibility.visible || visibility.error) continue;
        const node = tx.blackboard.get(path);
        if (node?.kind === 'value' && node.value !== null) {
          tx.blackboard.set(path, { kind: 'value', value: null });
          context.invalidateTxVisibilityCacheFor(path);
          context.recomputeDependents(path);
          changed = true;
        }
      }
      if (!changed) break;
    }
    if (changed) assertHiddenResetsConverged(context, visibilityStore.getResetPaths(), true);
  });
}

export function applyHiddenResets(context: HiddenResetContext): void {
  const { visibilityStore, tx, maxHiddenResetPasses } = context;
  if (!visibilityStore.hasResetPaths()) return;
  const frame = tx.frameManager.currentFrame();
  let changed = false;
  for (let pass = 0; pass < maxHiddenResetPasses; pass++) {
    changed = false;
    const candidates = visibilityStore.collectResetCandidates(
      frame?.affectedVisibilityPaths,
      tx.frameManager.pendingValuePaths(),
    );
    for (const path of candidates) {
      if (tx.frameManager.isPendingDeleted(path)) continue;
      const visibility = context.resolveFieldVisibilityLive(path);
      if (visibility.visible || visibility.error) continue;
      const current = tx.frameManager.readPendingNode(path) ?? tx.blackboard.get(path);
      if (!current || current.kind !== 'value' || current.value === null) continue;
      const nullNode: ValueNode = { kind: 'value', value: null };
      context.stagePendingValue(path, nullNode);
      tx.transactionCoordinator.stageNode(path, nullNode);
      context.recomputeDependents(path);
      changed = true;
    }
    if (!changed) break;
  }
  if (changed) {
    const candidates = visibilityStore.collectResetCandidates(
      frame?.affectedVisibilityPaths,
      tx.frameManager.pendingValuePaths(),
    );
    assertHiddenResetsConverged(context, candidates, false);
  }
}

function assertHiddenResetsConverged(
  context: HiddenResetContext,
  candidates: Iterable<string>,
  compileTime: boolean,
): void {
  const { tx, maxHiddenResetPasses } = context;
  for (const path of candidates) {
    if (!compileTime && tx.frameManager.isPendingDeleted(path)) continue;
    const visibility = context.resolveFieldVisibilityLive(path);
    if (visibility.visible || visibility.error) continue;
    const current = compileTime
      ? tx.blackboard.get(path)
      : (tx.frameManager.readPendingNode(path) ?? tx.blackboard.get(path));
    if (current?.kind === 'value' && current.value !== null) {
      throw new WtProtocolError(
        ErrorCode.MaxHiddenResetPassesExceeded,
        `Hidden reset pass limit (${maxHiddenResetPasses}) exceeded at "${path}"`,
      );
    }
  }
}
