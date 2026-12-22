import { CausePathLimit, ErrorCode, EvalPhase, ValidationRuleName } from '../constants';
import type { WtEngine } from '../core/engine';
import { type EngineInternalHost } from '../core/engine-internal';
import { WtProtocolError } from '../core/errors';
import type { ActionCommand, WtField, WtSchema, EvalError } from '../core/model';
import { innermostRowOwner } from '../core/path';
import { setOwnProperty, valuesEqual } from '../core/transaction';
import { type AsyncIndex } from './validation-internal';
import { previewCommands, projectValidation, type ValidationPreviewCallback } from './validation-preview';
import {
  type FieldDraft,
  type ValidationResult,
  type ValidationSummary,
  type ValidationStatus,
  type ValidationIssue,
  type AsyncValidationSource,
  createValidResult,
  freezeValidationResult,
  type ValidationIssueLocation,
  withIssue,
  draftResetPaths,
  freezeEvalError,
  mergeResults,
  appendIssues,
} from './validation-results';
import type { ValidationRules } from './validation-rules';
import { exactPaths, selectDeclarations, type SelectedDeclaration, type ValidationQuery } from './validation-scope';
import type { WtValidation } from './wt-validation';
interface PreviewValidation {
  readonly shadowed: ReadonlySet<string>;
  readonly results: Map<string, ValidationResult | null>;
}

function compareUtf16(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

class CausePathResolver {
  private readonly fieldCache = new Map<string, readonly string[] | null>();
  private readonly visibilityCache = new Map<string, readonly string[] | null>();
  private totalVisits = 0;

  constructor(private readonly host: EngineInternalHost) {}

  resolve(path: string, error: Readonly<EvalError>): readonly string[] | undefined {
    const schema = this.host.getReadonlySchema();
    const isVisibility = error.phase === EvalPhase.Visibility;
    const cache = isVisibility ? this.visibilityCache : this.fieldCache;
    const cached = cache.get(path);
    if (cached !== undefined) return cached ?? undefined;
    const state = {
      visits: 0,
      cycleHit: false,
      issueExhausted: false,
      fieldActive: new Set<string>(),
      visibilityActive: new Set<string>(),
      causes: new Set<string>(),
    };
    const ok = this.visit(path, error, schema, isVisibility, state);
    const result =
      ok && state.causes.size > 0 && state.causes.size <= CausePathLimit.MaxCausesPerIssue
        ? Object.freeze(Array.from(state.causes).sort(compareUtf16))
        : null;
    if (!state.cycleHit && !state.issueExhausted) cache.set(path, result);
    return result ?? undefined;
  }

  private visit(
    path: string,
    error: Readonly<EvalError> | undefined,
    schema: Readonly<WtSchema>,
    isVisibility: boolean,
    state: {
      visits: number;
      cycleHit: boolean;
      issueExhausted: boolean;
      fieldActive: Set<string>;
      visibilityActive: Set<string>;
      causes: Set<string>;
    },
  ): boolean {
    const active = isVisibility ? state.visibilityActive : state.fieldActive;
    const cache = isVisibility ? this.visibilityCache : this.fieldCache;
    if (active.has(path)) {
      state.cycleHit = true;
      return false;
    }
    const cached = cache.get(path);
    if (cached !== undefined) {
      if (cached === null) return false;
      for (const cause of cached) {
        state.causes.add(cause);
        if (state.causes.size > CausePathLimit.MaxCausesPerIssue) return false;
      }
      return true;
    }
    if (state.visits >= CausePathLimit.MaxVisitedNodesPerIssue) {
      state.issueExhausted = true;
      return false;
    }
    if (this.totalVisits >= CausePathLimit.MaxVisitedNodesPerStatus) {
      return false;
    }
    state.visits += 1;
    this.totalVisits += 1;
    active.add(path);
    try {
      const direct = this.host.getFailureCauses?.(path, error?.phase);
      const candidates =
        direct ??
        (error?.dependencyPath !== undefined &&
        Object.hasOwn(schema, error.dependencyPath) &&
        error.dependencyPath !== path &&
        ((error.code === ErrorCode.EvalUndefinedRuntimeValue && !schema[error.dependencyPath]?.rule) ||
          (schema[error.dependencyPath]?.rule !== undefined &&
            this.host.getRawBlackboardNode(error.dependencyPath)?.kind === 'error'))
          ? [error.dependencyPath]
          : undefined);
      if (!candidates || candidates.length === 0) {
        cache.set(path, null);
        return false;
      }
      const localCauses = new Set<string>();
      for (const candidate of candidates) {
        if (!Object.hasOwn(schema, candidate)) {
          cache.set(path, null);
          return false;
        }
        const field = schema[candidate];
        if (!field) {
          cache.set(path, null);
          return false;
        }
        if (field.rule === undefined && !field.group && !field.collection) {
          localCauses.add(candidate);
          if (localCauses.size > CausePathLimit.MaxCausesPerIssue) {
            cache.set(path, null);
            return false;
          }
          continue;
        }
        if (field.rule !== undefined) {
          const upstream = this.host.getRawBlackboardNode(candidate);
          if (upstream?.kind !== 'error') {
            cache.set(path, null);
            return false;
          }
          const nested = {
            visits: state.visits,
            cycleHit: false,
            issueExhausted: false,
            fieldActive: state.fieldActive,
            visibilityActive: state.visibilityActive,
            causes: localCauses,
          };
          const ok = this.visit(candidate, upstream.error, schema, false, nested);
          state.visits = nested.visits;
          if (nested.cycleHit) state.cycleHit = true;
          if (nested.issueExhausted) state.issueExhausted = true;
          if (!ok || localCauses.size > CausePathLimit.MaxCausesPerIssue) {
            if (!nested.cycleHit && !nested.issueExhausted) cache.set(path, null);
            return false;
          }
          continue;
        }
        cache.set(path, null);
        return false;
      }
      if (localCauses.size === 0 || localCauses.size > CausePathLimit.MaxCausesPerIssue) {
        cache.set(path, null);
        return false;
      }
      const frozen = Object.freeze(Array.from(localCauses).sort(compareUtf16));
      if (!state.cycleHit && !state.issueExhausted) cache.set(path, frozen);
      for (const cause of frozen) {
        state.causes.add(cause);
        if (state.causes.size > CausePathLimit.MaxCausesPerIssue) return false;
      }
      return true;
    } finally {
      active.delete(path);
    }
  }
}

export class ValidationInputs {
  readonly drafts = new Map<string, FieldDraft>();
  disposed = false;
  asyncIndex: AsyncIndex | undefined;
  asyncValidationSource: AsyncValidationSource | null = null;
}

/** Reads committed or preview status without owning subscriptions or publishing updates. */
export class ValidationReader {
  constructor(
    private readonly owner: WtValidation,
    private readonly host: EngineInternalHost,
    private readonly rules: ValidationRules,
    private readonly inputs: ValidationInputs,
  ) {}
  private get engine(): WtEngine {
    return this.owner.engine;
  }

  assertCommittedRead(legacyStatus = false): void {
    // Engine-only previews retain their legacy unscoped and exact-path reads.
    if (legacyStatus ? this.host.isProjectingValidation() : this.host.isInPreview?.()) {
      throw new WtProtocolError(ErrorCode.InvalidCommand, 'Use the validation preview view.', {
        reason: 'stagedRead',
      });
    }
  }

  collectValidationResults(paths?: ReadonlySet<string>): readonly ValidationResult[] {
    if (this.inputs.disposed) return Object.freeze([]);
    const asyncResults = this.inputs.asyncValidationSource?.getResolvedResults() ?? [];
    const byPath = new Map<string, ValidationResult>();
    const schema = paths && this.engine.isCompiled() ? this.host.getReadonlySchema() : undefined;
    const syncResults = paths ? this.owner.validatePaths([...paths]) : this.owner.validateAll();
    for (const result of syncResults) {
      byPath.set(
        result.path,
        schema && !Object.hasOwn(schema, result.path)
          ? withIssue(result, ValidationRuleName.Unavailable, 'Field is unavailable')
          : result,
      );
    }
    for (const rawAsyncResult of asyncResults) {
      if (paths && !paths.has(rawAsyncResult.path)) continue;
      if (this.engine.isCompiled() && !this.engine.isFieldVisible(rawAsyncResult.path)) continue;
      const result = freezeValidationResult(rawAsyncResult);
      const existing = byPath.get(result.path);
      if (!existing) {
        byPath.set(result.path, result);
        continue;
      }
      byPath.set(result.path, mergeResults(existing, result));
    }
    for (const [path, draft] of this.inputs.drafts) {
      if (paths && !paths.has(path)) continue;
      if (!this.engine.isCompiled() || !this.engine.isFieldVisible(path)) continue;
      byPath.set(
        path,
        withIssue(byPath.get(path) ?? createValidResult(path), ValidationRuleName.Draft, draft.message, draft.code),
      );
    }
    return Object.freeze([...byPath.values()]);
  }

  async consumeSummary<T>(consume: (summary: ValidationSummary) => T): Promise<T> {
    let source: AsyncValidationSource | null;
    do {
      source = this.inputs.asyncValidationSource;
      await source?.waitForPending();
    } while (source !== this.inputs.asyncValidationSource || (source?.getPendingPaths?.().length ?? 0) > 0);
    return consume(this.buildValidationSummary());
  }

  getValidationStatus(query?: ValidationQuery | readonly string[]): ValidationStatus {
    if (query !== undefined && !Array.isArray(query)) {
      if (this.engine.isInTransaction()) {
        throw new WtProtocolError(
          ErrorCode.TransactionAlreadyActive,
          'Scoped validation queries require committed state.',
          { operation: 'getValidationStatus' },
        );
      }
      const declarations = selectDeclarations(this.host.validationIndex, query as ValidationQuery, true);
      return this.scopedStatus(declarations);
    }
    this.assertCommittedRead(true);
    const scope = query === undefined ? undefined : exactPaths(query);
    const summary = this.buildValidationSummary(scope);
    const pendingPaths = Object.freeze(
      (this.inputs.asyncValidationSource?.getPendingPaths?.() ?? []).filter(
        (path) => (!scope || scope.has(path)) && this.engine.isCompiled() && this.engine.isFieldVisible(path),
      ),
    );
    const issues: ValidationIssue[] = [];
    for (const result of summary.results) {
      if (result.errors.length) appendIssues(issues, this.issueLocation(result.path), result.errors);
    }
    const evaluationEntries = Object.entries(summary.evaluationErrors);
    const causeResolver = evaluationEntries.length > 0 ? new CausePathResolver(this.host) : null;
    for (const [path, error] of evaluationEntries) {
      const causePaths = causeResolver?.resolve(path, error);
      issues.push(
        Object.freeze({
          ...this.issueLocation(path),
          kind: 'evaluation',
          error,
          ...(causePaths ? { causePaths } : {}),
        }),
      );
    }
    for (const path of pendingPaths) {
      issues.push(Object.freeze({ ...this.issueLocation(path), kind: 'pending' }));
    }
    return Object.freeze({
      ...summary,
      ready: summary.ready && pendingPaths.length === 0,
      pendingPaths,
      issues: Object.freeze(issues),
    });
  }

  /** Project synchronous validation in the engine's existing preview frame. */
  withPreview<Result>(commands: ActionCommand[], project: ValidationPreviewCallback<Result>): Result {
    if (this.inputs.disposed) {
      throw new WtProtocolError(ErrorCode.InvalidCommand, 'Validation has been disposed.', {
        reason: 'disposed',
      });
    }
    if (typeof project !== 'function') {
      throw new WtProtocolError(ErrorCode.InvalidCommand, 'withPreview() requires a callback.');
    }
    if (this.engine.isEmitting()) {
      throw new WtProtocolError(
        ErrorCode.ReentrantTransaction,
        'Cannot call withPreview() while commit listeners are emitting.',
      );
    }
    if (this.engine.isInTransaction() || this.host.isInPreview?.()) {
      throw new WtProtocolError(
        ErrorCode.TransactionAlreadyActive,
        'Cannot call withPreview() while inside an active transaction.',
      );
    }
    if (!this.engine.isCompiled()) {
      throw new WtProtocolError(ErrorCode.EngineNotCompiled, 'Engine has not been compiled yet. Call compile() first.');
    }
    return this.engine.withPreview<Result>(previewCommands(commands), (view, changes) => {
      const overlay: PreviewValidation = {
        shadowed: draftResetPaths(changes, this.host.beginValidationProjection()),
        results: new Map(),
      };
      const read = (query: ValidationQuery | readonly string[] = {}) => {
        if (!Array.isArray(query)) {
          const declarations = selectDeclarations(this.host.validationIndex, query as ValidationQuery, false);
          return this.scopedStatus(declarations, overlay);
        }
        const schema = this.host.getReadonlySchema();
        const declarations = Array.from(exactPaths(query), (path) => {
          const field = Object.hasOwn(schema, path) ? schema[path] : undefined;
          return field ? { path, field } : { path };
        });
        return this.scopedStatus(declarations, overlay);
      };
      return projectValidation<Result>({ view, read }, changes, project);
    });
  }

  private previewResult(overlay: PreviewValidation, path: string, field: WtField): ValidationResult {
    const cached = overlay.results.get(path);
    if (cached) return cached;
    if (cached === null) {
      throw new WtProtocolError(ErrorCode.InvalidCommand, 'Recursive staged validation.', {
        reason: 'stagedRead',
      });
    }
    // Preview compilation deliberately skips committed rule and dependency indexes.
    const rules = field.validations?.map((v) => ({
      order: 0,
      path,
      rule: v.rule,
      message: v.message,
      severity: v.severity ?? 'error',
    }));
    if (!rules?.length) return createValidResult(path);
    overlay.results.set(path, null);
    try {
      const result = this.rules.computeSyncValidation(path, rules);
      overlay.results.set(path, result);
      return result;
    } catch (error) {
      overlay.results.delete(path);
      throw error;
    }
  }

  private scopedStatus(declarations: readonly SelectedDeclaration[], overlay?: PreviewValidation): ValidationStatus {
    const results: ValidationResult[] = [];
    const errorsByPath: Record<string, string[]> = {};
    const evaluationErrors: Record<string, Readonly<EvalError>> = {};
    const pendingPaths: string[] = [];
    const unverifiedPaths: string[] = [];
    const issues: ValidationIssue[] = [];
    const live = !this.inputs.disposed && this.engine.isCompiled();
    let ready = live;
    let valid = true;
    let causeResolver: CausePathResolver | null = null;
    for (const { path, field, rowKey } of live ? declarations : []) {
      const location = rowKey === undefined ? this.issueLocation(path) : { path, rowKey };
      const visible = field && this.engine.isFieldVisible(path);
      let pending = false;
      let result: ValidationResult | undefined;
      if (!field) {
        result = withIssue(createValidResult(path), ValidationRuleName.Unavailable, 'Field is unavailable');
      } else if (visible) {
        result = overlay ? this.previewResult(overlay, path, field) : this.owner.validateField(path);
        const remote = this.asyncEvidence(path, field, location.rowKey, overlay !== undefined);
        if (remote === 'unverified') {
          ready = false;
          if (overlay) unverifiedPaths.push(path);
        } else if (remote === 'pending') pending = true;
        else if (remote) result = mergeResults(result, remote);
        const draft = overlay?.shadowed.has(path) ? undefined : this.inputs.drafts.get(path);
        if (draft) result = withIssue(result, ValidationRuleName.Draft, draft.message, draft.code);
      }
      if (result) {
        results.push(result);
        if (!result.valid) {
          valid = false;
          const messages = Object.hasOwn(errorsByPath, path) ? errorsByPath[path] : undefined;
          const list = messages ?? [];
          if (!messages) setOwnProperty(errorsByPath, path, list);
          for (const { message } of result.errors) list.push(message);
          appendIssues(issues, location, result.errors, true);
        }
      }
      const error = field && this.getEvaluationError(path);
      if (error) {
        const frozen = freezeEvalError(error);
        setOwnProperty(evaluationErrors, path, frozen);
        causeResolver ??= new CausePathResolver(this.host);
        const causePaths = causeResolver.resolve(path, frozen);
        issues.push(
          Object.freeze({
            ...location,
            kind: 'evaluation',
            error: frozen,
            ...(causePaths ? { causePaths } : {}),
          }),
        );
        ready = false;
      }
      if (pending) {
        pendingPaths.push(path);
        issues.push(Object.freeze({ ...location, kind: 'pending' }));
        ready = false;
      }
    }
    for (const messages of Object.values(errorsByPath)) Object.freeze(messages);
    return Object.freeze({
      valid,
      ready: ready && valid,
      results: Object.freeze(results),
      errorsByPath: Object.freeze(errorsByPath),
      evaluationErrors: Object.freeze(evaluationErrors),
      pendingPaths: Object.freeze(pendingPaths),
      ...(unverifiedPaths.length ? { unverifiedPaths: Object.freeze(unverifiedPaths) } : {}),
      issues: Object.freeze(issues),
    });
  }

  private asyncEvidence(
    path: string,
    field: WtField,
    rowKey: string | undefined,
    preview: boolean,
  ): ValidationResult | 'pending' | 'unverified' | undefined {
    if (!this.inputs.asyncValidationSource) return undefined;
    const index = this.inputs.asyncIndex;
    if (!index) return field.group || field.collection ? undefined : 'unverified';
    const generation = index.registrations.get(path)?.length;
    if (!generation) return undefined;
    if (preview) return 'unverified';
    const evidence = index.evidence.get(path);
    const node = this.host.getRawBlackboardNode(path);
    if (
      !evidence ||
      generation !== evidence.generation ||
      evidence.epoch !== index.epochs.get(path) ||
      rowKey !== evidence.rowKey ||
      node?.kind !== 'value' ||
      !valuesEqual(node.value, evidence.value)
    )
      return 'unverified';
    return evidence.result ?? 'pending';
  }

  private issueLocation(path: string): ValidationIssueLocation {
    const row = innermostRowOwner(path);
    const rowKey = row && this.engine.getCollectionRowKey(row.collectionPath, row.index);
    return rowKey === undefined ? { path } : { path, rowKey };
  }

  private buildValidationSummary(paths?: ReadonlySet<string>): ValidationSummary {
    const results = this.collectValidationResults(paths);
    const errorsByPath: Record<string, readonly string[]> = {};
    for (const result of results) {
      if (!result.valid) {
        setOwnProperty(errorsByPath, result.path, Object.freeze(result.errors.map((error) => error.message)));
      }
    }
    const evaluationErrors: Record<string, Readonly<EvalError>> = {};
    if (!this.inputs.disposed && this.engine.isCompiled()) {
      if (paths) {
        for (const path of paths) {
          const error = this.getEvaluationError(path);
          if (error) setOwnProperty(evaluationErrors, path, freezeEvalError(error));
        }
      } else {
        for (const [path, node] of Object.entries(this.engine.getBlackboard().snapshot())) {
          if (node.kind === 'error' && this.engine.isFieldVisible(path)) {
            setOwnProperty(evaluationErrors, path, freezeEvalError(node.error));
          }
        }
        for (const [path, error] of this.host.getVisibilityErrors()) {
          setOwnProperty(evaluationErrors, path, freezeEvalError(error));
        }
      }
    }
    const valid = results.every((result) => result.valid);
    const ready =
      !this.inputs.disposed && this.engine.isCompiled() && valid && Object.keys(evaluationErrors).length === 0;
    return Object.freeze({
      valid,
      ready,
      results,
      errorsByPath: Object.freeze(errorsByPath),
      evaluationErrors: Object.freeze(evaluationErrors),
    });
  }

  getEvaluationError(path: string): EvalError | undefined {
    const visibilityError = this.host.getVisibilityError(path);
    if (visibilityError) return visibilityError;
    const node = this.host.getRawBlackboardNode(path);
    return node?.kind === 'error' && this.engine.isFieldVisible(path) ? node.error : undefined;
  }
}
