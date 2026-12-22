import type { NestedLifecycleHandle } from '../core/engine-internal';
import { type CustomValidatorFn, type FieldDraft } from './validation-results';
const ABSENT_DRAFT = Symbol();
type DraftUndoEntry = FieldDraft | undefined | typeof ABSENT_DRAFT;

interface PendingValidationState {
  status: boolean;
  results: boolean;
  allPaths: boolean;
  paths: Set<string>;
}

interface ValidationSavepoint {
  readonly hasPendingValidationChange: boolean;
  readonly stagedAsyncMark: number;
  readonly hadStagedDrafts: boolean;
  draftsUndo?: Map<string, DraftUndoEntry>;
  dirtyUndo?: Map<string, boolean>;
  candidateUndo?: Map<string, boolean>;
  impureUndo?: Map<string, boolean>;
  pendingValidationReset?: { readonly previous: PendingValidationState | undefined };
  pendingValidationPrevStatus?: boolean;
  pendingValidationPrevResults?: boolean;
  pendingValidationPrevAllPaths?: boolean;
  pendingValidationPathsUndo?: Map<string, boolean>;
}

function mergeFirstTouch<K, V>(target: Map<K, V>, source: ReadonlyMap<K, V>): void {
  for (const [key, value] of source) {
    if (!target.has(key)) target.set(key, value);
  }
}

/** Tracks draft, async and validation changes until the owning transaction finishes. */
export class ValidationBatch {
  stagedDrafts: Map<string, FieldDraft | undefined> | undefined;
  readonly stagedAsync: { commit: () => void; discard: (() => void) | undefined }[] = [];
  pendingValidation: PendingValidationState | undefined;
  private readonly nestedSavepoints: ValidationSavepoint[] = [];
  private outerImpureUndo: Map<string, boolean> | undefined;
  private onRestoreImpure: ((undo: ReadonlyMap<string, boolean>) => void) | undefined;
  validatorsBeforeBatch: ReadonlyMap<string, CustomValidatorFn> | undefined;
  readonly pendingDirtyPaths = new Set<string>();
  readonly pendingCandidatePaths = new Set<string>();
  hasPendingValidationChange = false;

  setImpureRestorer(restore: (undo: ReadonlyMap<string, boolean>) => void): void {
    this.onRestoreImpure = restore;
  }

  recordImpure(path: string, wasImpure: boolean): void {
    const frame = this.currentSavepoint();
    if (frame) {
      const undo = (frame.impureUndo ??= new Map());
      if (!undo.has(path)) undo.set(path, wasImpure);
      return;
    }
    const undo = (this.outerImpureUndo ??= new Map());
    if (!undo.has(path)) undo.set(path, wasImpure);
  }

  getImpureUndo(): ReadonlyMap<string, boolean> | undefined {
    if (!this.outerImpureUndo?.size && this.nestedSavepoints.length === 0) return undefined;
    let merged: Map<string, boolean> | undefined;
    const include = (map: ReadonlyMap<string, boolean> | undefined) => {
      if (!map?.size) return;
      merged ??= new Map();
      mergeFirstTouch(merged, map);
    };
    include(this.outerImpureUndo);
    for (const frame of this.nestedSavepoints) include(frame.impureUndo);
    return merged;
  }

  clearImpureUndo(): void {
    this.outerImpureUndo = undefined;
  }

  rollbackOuter(): void {
    if (this.outerImpureUndo?.size) this.onRestoreImpure?.(this.outerImpureUndo);
    this.discard();
  }

  beginNested(): NestedLifecycleHandle {
    const frame: ValidationSavepoint = {
      hasPendingValidationChange: this.hasPendingValidationChange,
      stagedAsyncMark: this.stagedAsync.length,
      hadStagedDrafts: this.stagedDrafts !== undefined,
    };
    this.nestedSavepoints.push(frame);
    return {
      commit: () => {
        if (this.nestedSavepoints[this.nestedSavepoints.length - 1] !== frame) {
          return;
        }
        this.nestedSavepoints.pop();
        const parent = this.nestedSavepoints[this.nestedSavepoints.length - 1];
        if (parent) this.mergeValidationSavepoint(parent, frame);
        else if (frame.impureUndo?.size) {
          if (!this.outerImpureUndo) this.outerImpureUndo = frame.impureUndo;
          else mergeFirstTouch(this.outerImpureUndo, frame.impureUndo);
        }
      },
      rollback: () => {
        if (this.nestedSavepoints[this.nestedSavepoints.length - 1] !== frame) {
          return;
        }
        this.nestedSavepoints.pop();
        this.rollbackValidationSavepoint(frame);
      },
    };
  }

  discard(): void {
    this.nestedSavepoints.length = 0;
    this.outerImpureUndo = undefined;
    this.stagedDrafts = undefined;
    this.discardAsync();
    this.pendingValidation = undefined;
    this.pendingDirtyPaths.clear();
    this.pendingCandidatePaths.clear();
    this.hasPendingValidationChange = false;
  }

  private discardAsync(mark = 0): void {
    while (this.stagedAsync.length > mark) this.stagedAsync.pop()?.discard?.();
  }

  private currentSavepoint(): ValidationSavepoint | undefined {
    return this.nestedSavepoints.length > 0 ? this.nestedSavepoints[this.nestedSavepoints.length - 1] : undefined;
  }

  stageDraft(path: string, next: FieldDraft | undefined): void {
    const frame = this.currentSavepoint();
    if (frame && frame.hadStagedDrafts) {
      const undo = (frame.draftsUndo ??= new Map());
      if (!undo.has(path)) {
        const map = this.stagedDrafts;
        undo.set(path, map && map.has(path) ? map.get(path) : ABSENT_DRAFT);
      }
    }
    (this.stagedDrafts ??= new Map()).set(path, next);
  }

  addPendingDirty(path: string): void {
    if (this.pendingDirtyPaths.has(path)) return;
    const frame = this.currentSavepoint();
    if (frame) {
      const undo = (frame.dirtyUndo ??= new Map());
      if (!undo.has(path)) undo.set(path, false);
    }
    this.pendingDirtyPaths.add(path);
  }

  addPendingCandidate(path: string): void {
    if (this.pendingCandidatePaths.has(path)) return;
    const frame = this.currentSavepoint();
    if (frame) {
      const undo = (frame.candidateUndo ??= new Map());
      if (!undo.has(path)) undo.set(path, false);
    }
    this.pendingCandidatePaths.add(path);
  }

  deletePendingCandidate(path: string): void {
    if (!this.pendingCandidatePaths.has(path)) return;
    const frame = this.currentSavepoint();
    if (frame) {
      const undo = (frame.candidateUndo ??= new Map());
      if (!undo.has(path)) undo.set(path, true);
    }
    this.pendingCandidatePaths.delete(path);
  }

  stagePendingValidation(status: boolean, results: boolean, paths?: Iterable<string>): void {
    const frame = this.currentSavepoint();
    let pending = this.pendingValidation;
    if (!pending) {
      if (frame && !frame.pendingValidationReset) {
        frame.pendingValidationReset = { previous: undefined };
      }
      pending = {
        status: false,
        results: false,
        allPaths: false,
        paths: new Set<string>(),
      };
      this.pendingValidation = pending;
    }
    const trackDelta = frame !== undefined && frame.pendingValidationReset === undefined;
    if (status && !pending.status) {
      if (trackDelta && frame.pendingValidationPrevStatus === undefined) {
        frame.pendingValidationPrevStatus = false;
      }
      pending.status = true;
    }
    if (results && !pending.results) {
      if (trackDelta && frame.pendingValidationPrevResults === undefined) {
        frame.pendingValidationPrevResults = false;
      }
      pending.results = true;
    }
    if (!paths) {
      if (!pending.allPaths) {
        if (trackDelta && frame.pendingValidationPrevAllPaths === undefined) {
          frame.pendingValidationPrevAllPaths = false;
        }
        pending.allPaths = true;
      }
      return;
    }
    if (pending.allPaths) return;
    for (const path of paths) {
      if (pending.paths.has(path)) continue;
      if (trackDelta) {
        const undo = (frame.pendingValidationPathsUndo ??= new Map());
        if (!undo.has(path)) undo.set(path, false);
      }
      pending.paths.add(path);
    }
  }

  private mergeValidationSavepoint(parent: ValidationSavepoint, child: ValidationSavepoint): void {
    if (parent.hadStagedDrafts && child.draftsUndo?.size) {
      if (!parent.draftsUndo) parent.draftsUndo = child.draftsUndo;
      else mergeFirstTouch(parent.draftsUndo, child.draftsUndo);
    }
    if (child.dirtyUndo?.size) {
      if (!parent.dirtyUndo) parent.dirtyUndo = child.dirtyUndo;
      else mergeFirstTouch(parent.dirtyUndo, child.dirtyUndo);
    }
    if (child.candidateUndo?.size) {
      if (!parent.candidateUndo) parent.candidateUndo = child.candidateUndo;
      else mergeFirstTouch(parent.candidateUndo, child.candidateUndo);
    }
    if (child.impureUndo?.size) {
      if (!parent.impureUndo) parent.impureUndo = child.impureUndo;
      else mergeFirstTouch(parent.impureUndo, child.impureUndo);
    }
    if (child.pendingValidationReset) {
      if (!parent.pendingValidationReset) {
        parent.pendingValidationReset = child.pendingValidationReset;
        delete parent.pendingValidationPathsUndo;
      }
    } else if (!parent.pendingValidationReset) {
      if (parent.pendingValidationPrevStatus === undefined && child.pendingValidationPrevStatus !== undefined) {
        parent.pendingValidationPrevStatus = child.pendingValidationPrevStatus;
      }
      if (parent.pendingValidationPrevResults === undefined && child.pendingValidationPrevResults !== undefined) {
        parent.pendingValidationPrevResults = child.pendingValidationPrevResults;
      }
      if (parent.pendingValidationPrevAllPaths === undefined && child.pendingValidationPrevAllPaths !== undefined) {
        parent.pendingValidationPrevAllPaths = child.pendingValidationPrevAllPaths;
      }
      if (child.pendingValidationPathsUndo?.size) {
        if (!parent.pendingValidationPathsUndo) {
          parent.pendingValidationPathsUndo = child.pendingValidationPathsUndo;
        } else {
          mergeFirstTouch(parent.pendingValidationPathsUndo, child.pendingValidationPathsUndo);
        }
      }
    }
  }

  private rollbackValidationSavepoint(frame: ValidationSavepoint): void {
    if (!frame.hadStagedDrafts) {
      this.stagedDrafts = undefined;
    } else if (frame.draftsUndo && this.stagedDrafts) {
      for (const [path, prev] of frame.draftsUndo) {
        if (prev === ABSENT_DRAFT) this.stagedDrafts.delete(path);
        else this.stagedDrafts.set(path, prev);
      }
    }
    this.discardAsync(frame.stagedAsyncMark);
    if (frame.pendingValidationReset) {
      this.pendingValidation = frame.pendingValidationReset.previous;
    } else if (this.pendingValidation) {
      if (frame.pendingValidationPrevStatus !== undefined) {
        this.pendingValidation.status = frame.pendingValidationPrevStatus;
      }
      if (frame.pendingValidationPrevResults !== undefined) {
        this.pendingValidation.results = frame.pendingValidationPrevResults;
      }
      if (frame.pendingValidationPrevAllPaths !== undefined) {
        this.pendingValidation.allPaths = frame.pendingValidationPrevAllPaths;
      }
      if (frame.pendingValidationPathsUndo) {
        for (const [path, wasPresent] of frame.pendingValidationPathsUndo) {
          if (!wasPresent) this.pendingValidation.paths.delete(path);
        }
      }
    }
    this.hasPendingValidationChange = frame.hasPendingValidationChange;
    if (frame.dirtyUndo) {
      for (const [path, wasPresent] of frame.dirtyUndo) {
        if (wasPresent) this.pendingDirtyPaths.add(path);
        else this.pendingDirtyPaths.delete(path);
      }
    }
    if (frame.candidateUndo) {
      for (const [path, wasPresent] of frame.candidateUndo) {
        if (wasPresent) this.pendingCandidatePaths.add(path);
        else this.pendingCandidatePaths.delete(path);
      }
    }
    if (frame.impureUndo?.size) this.onRestoreImpure?.(frame.impureUndo);
  }
}
