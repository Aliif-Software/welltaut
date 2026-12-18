import type { AdapterCompileOptions } from '../adapter';
import {
  COMPILE_WITH_EXTENSIONS,
  HAS_RULE,
  SUBSCRIBE_DRAFTS,
  SUBSCRIBE_RESET,
} from '../adapter-internal';
import {
  CausePathLimit,
  ErrorCode,
  EvalPhase,
  FieldMetadataKey,
  ValidationRuleName,
} from '../constants';
import type { WtEngine } from '../core/engine';
import {
  type EngineInternalHost,
  getEngineInternalHost,
  safeLogError,
} from '../core/engine-internal';
import { assertNotPreview, previewMutation, WtProtocolError } from '../core/errors';
import { IndexedDependencies } from '../core/indexed-dependencies';
import type {
  ActionCommand,
  ChangeSet,
  WtField,
  WtSchema,
  EngineValue,
  EvalError,
} from '../core/model';
import {
  normalizeToWildcard,
  PartialWildcards,
  innermostRowOwner,
  rowSegments,
  rowScopeForPath,
  ROW_WILDCARD,
} from '../core/path';
import { RelativeBindingIndex } from '../core/relative-binding-index';
import { RowMap } from '../core/row-index';
import {
  bindsValidationValue,
  bindExpression,
  indexedArrayBase,
  indexedDependencySource,
  isRuntimeScopedBinding,
} from '../core/schema-validator';
import {
  cloneEvalError,
  cloneValue,
  evalErrorsEqual,
  setOwnProperty,
  valuesEqual,
} from '../core/transaction';
import { extractCalledFunctions, extractDependencies } from '../graph/dependency-graph';
import type { ParseResult } from '../parser/ast';
import { DecimalError } from '../precision/big-decimal';
import { canonicalDecimal } from '../precision/decimal-input';
import {
  ATTACH_ASYNC_INDEX,
  type AsyncIndex,
  NOTIFY_VALIDATION_STATUS,
  STAGE_ASYNC,
} from './validation-internal';
import {
  previewCommands,
  previewValidator,
  projectValidation,
  type ValidationPreviewCallback,
} from './validation-preview';
import {
  exactPaths,
  selectDeclarations,
  subtree,
  type SelectedDeclaration,
  type ValidationQuery,
} from './validation-scope';

export type CustomValidatorFn = (
  value: EngineValue | undefined,
  context: { path: string; engine: WtEngine },
) => boolean;

function normalizeValidators(entries: readonly (readonly [string, CustomValidatorFn])[]) {
  const replacements = new Map<string, CustomValidatorFn>();
  for (const [name, validate] of entries) {
    const key = name.trim();
    if (!key) {
      throw new WtProtocolError(ErrorCode.InvalidValidatorName, 'Validator name cannot be empty');
    }
    replacements.set(key, validate);
  }
  return replacements;
}

interface ValidationRule {
  order: number;
  path: string;
  rule: string;
  message: string;
  severity: 'error' | 'warning';
  ast?: ParseResult;
  rawDependencies?: string[];
}

export interface FieldDraft {
  readonly text: string;
  readonly message: string;
  readonly code?: string;
}

/** Editor notifications, including resets for fields recompiled by metadata patches. */
export type FieldDraftChange =
  | { readonly kind: 'edit'; readonly path: string }
  | {
      readonly kind: 'reset';
      /** The compiled schema changed without a corresponding state emission. */
      readonly schemaOnly?: true;
      readonly paths?: ReadonlySet<string>;
      readonly removedPaths?: readonly string[];
    };

type DraftReset = Extract<FieldDraftChange, { kind: 'reset' }>;

interface PreviewValidation {
  readonly shadowed: ReadonlySet<string>;
  readonly results: Map<string, ValidationResult | null>;
}

function draftResetPaths(
  changeSet: ChangeSet,
  compiled: ReadonlySet<string>,
  resets?: ReadonlySet<string>,
  unchangedWrites?: ReadonlySet<string>,
): Set<string> {
  const paths = new Set([
    ...(resets ?? []),
    ...(unchangedWrites ?? []),
    ...compiled,
    ...Object.keys(changeSet.changes),
    ...Object.keys(changeSet.errors),
    ...changeSet.deletedPaths,
  ]);
  for (const [path, visible] of Object.entries(changeSet.visibilityChanges)) {
    if (!visible) paths.add(path);
  }
  return paths;
}

export interface FieldSlice {
  readonly path: string;
  readonly value: EngineValue | undefined;
  readonly visible: boolean;
  readonly validation: ValidationResult | undefined;
  readonly isValid: boolean;
  readonly error: string | undefined;
  readonly evaluationError?: Readonly<EvalError>;
  readonly draft?: FieldDraft;
}

export interface ValidationMessage {
  readonly message: string;
  readonly code?: string;
  readonly rule: string;
}

export interface ValidationResult {
  readonly path: string;
  readonly valid: boolean;
  readonly errors: readonly ValidationMessage[];
  readonly warnings: readonly ValidationMessage[];
}

export interface ValidationSummary {
  readonly valid: boolean;
  readonly ready: boolean;
  readonly results: readonly ValidationResult[];
  readonly errorsByPath: Readonly<Record<string, readonly string[]>>;
  readonly evaluationErrors: Readonly<Record<string, Readonly<EvalError>>>;
}

export interface ValidationStatus extends ValidationSummary {
  readonly unverifiedPaths?: readonly string[];
  readonly pendingPaths: readonly string[];
  readonly issues: readonly ValidationIssue[];
}

type ValidationIssueLocation = { readonly path: string; readonly rowKey?: string };

export type ValidationIssue = ValidationIssueLocation &
  (
    | { readonly kind: 'pending' }
    | {
        readonly kind: 'incomplete' | 'invalid' | 'unavailable';
        readonly messages: readonly ValidationMessage[];
      }
    | {
        readonly kind: 'evaluation';
        readonly error: Readonly<EvalError>;
        readonly causePaths?: readonly string[];
      }
  );

export interface AsyncValidationSource {
  waitForPending(): Promise<readonly ValidationResult[]>;
  getResolvedResults(): readonly ValidationResult[];
  getPendingPaths?(): readonly string[];
  cancelAllPending?(): void;
  destroy?(): void;
  invalidateForChangeSet?(changeSet: ChangeSet): void;
}

function compareUtf16(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

class CausePathResolver {
  private readonly cache = new Map<string, readonly string[] | null>();
  private totalVisits = 0;

  constructor(private readonly host: EngineInternalHost) {}

  resolve(path: string, error: Readonly<EvalError>): readonly string[] | undefined {
    const schema = this.host.getReadonlySchema();
    const isVisibility = error.phase === EvalPhase.Visibility;
    const rootKey = isVisibility ? `\0vis:${path}` : path;
    const cached = this.cache.get(rootKey);
    if (cached !== undefined) return cached ?? undefined;
    const state = {
      visits: 0,
      cycleHit: false,
      issueExhausted: false,
      active: new Set<string>(),
      causes: new Set<string>(),
    };
    const ok = this.visit(path, error, schema, isVisibility, state);
    const result =
      ok && state.causes.size > 0 && state.causes.size <= CausePathLimit.MaxCausesPerIssue
        ? Object.freeze(Array.from(state.causes).sort(compareUtf16))
        : null;
    if (!state.cycleHit && !state.issueExhausted) this.cache.set(rootKey, result);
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
      active: Set<string>;
      causes: Set<string>;
    },
  ): boolean {
    const visitKey = isVisibility ? `\0vis:${path}` : path;
    if (state.active.has(visitKey)) {
      state.cycleHit = true;
      return false;
    }
    const cached = this.cache.get(visitKey);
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
    state.active.add(visitKey);
    try {
      const direct = this.host.getFailureCauses?.(path, error?.phase);
      const candidates =
        direct ??
        (error?.dependencyPath !== undefined &&
        Object.hasOwn(schema, error.dependencyPath) &&
        error.dependencyPath !== path &&
        ((error.code === ErrorCode.EvalUndefinedRuntimeValue &&
          !schema[error.dependencyPath]?.rule) ||
          (schema[error.dependencyPath]?.rule !== undefined &&
            this.host.getRawBlackboardNode(error.dependencyPath)?.kind === 'error'))
          ? [error.dependencyPath]
          : undefined);
      if (!candidates || candidates.length === 0) {
        this.cache.set(visitKey, null);
        return false;
      }
      const localCauses = new Set<string>();
      for (const candidate of candidates) {
        if (!Object.hasOwn(schema, candidate)) {
          this.cache.set(visitKey, null);
          return false;
        }
        const field = schema[candidate];
        if (!field) {
          this.cache.set(visitKey, null);
          return false;
        }
        if (field.rule === undefined && !field.group && !field.collection) {
          localCauses.add(candidate);
          if (localCauses.size > CausePathLimit.MaxCausesPerIssue) {
            this.cache.set(visitKey, null);
            return false;
          }
          continue;
        }
        if (field.rule !== undefined) {
          const upstream = this.host.getRawBlackboardNode(candidate);
          if (upstream?.kind !== 'error') {
            this.cache.set(visitKey, null);
            return false;
          }
          const nested = {
            visits: state.visits,
            cycleHit: false,
            issueExhausted: false,
            active: state.active,
            causes: localCauses,
          };
          const ok = this.visit(candidate, upstream.error, schema, false, nested);
          state.visits = nested.visits;
          if (nested.cycleHit) state.cycleHit = true;
          if (nested.issueExhausted) state.issueExhausted = true;
          if (!ok || localCauses.size > CausePathLimit.MaxCausesPerIssue) {
            if (!nested.cycleHit && !nested.issueExhausted) this.cache.set(visitKey, null);
            return false;
          }
          continue;
        }
        this.cache.set(visitKey, null);
        return false;
      }
      if (localCauses.size === 0 || localCauses.size > CausePathLimit.MaxCausesPerIssue) {
        this.cache.set(visitKey, null);
        return false;
      }
      const frozen = Object.freeze(Array.from(localCauses).sort(compareUtf16));
      if (!state.cycleHit && !state.issueExhausted) this.cache.set(visitKey, frozen);
      for (const cause of frozen) {
        state.causes.add(cause);
        if (state.causes.size > CausePathLimit.MaxCausesPerIssue) return false;
      }
      return true;
    } finally {
      state.active.delete(visitKey);
    }
  }
}

const MAX_EMAIL_LENGTH = 254;
const MAX_EMAIL_LOCAL_LENGTH = 64;
const WHITESPACE_CHAR_REGEX = /\s/;

function isValidEmailAddress(value: string): boolean {
  if (value.length === 0 || value.length > MAX_EMAIL_LENGTH) return false;
  if (WHITESPACE_CHAR_REGEX.test(value)) return false;
  const atIndex = value.indexOf('@');
  if (atIndex <= 0 || atIndex !== value.lastIndexOf('@')) return false;
  const local = value.slice(0, atIndex);
  const domain = value.slice(atIndex + 1);
  if (local.length > MAX_EMAIL_LOCAL_LENGTH || domain.length === 0) return false;
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;
  const labels = domain.split('.');
  if (labels.length < 2) return false;
  return labels.every((label) => label.length > 0);
}

const EMPTY_VALIDATION_MESSAGES: readonly ValidationMessage[] = Object.freeze([]);

function freezeMessages(messages: readonly ValidationMessage[]): readonly ValidationMessage[] {
  if (messages.length === 0) return EMPTY_VALIDATION_MESSAGES;
  return Object.freeze(
    messages.map(({ message, rule, code }) =>
      Object.freeze({ message, rule, ...(code === undefined ? {} : { code }) }),
    ),
  );
}

function freezeEngineValue(value: EngineValue): EngineValue {
  if (!Array.isArray(value)) return value;
  return Object.freeze(value.map((item) => freezeEngineValue(item))) as EngineValue;
}

function freezeEvalError(error: EvalError): Readonly<EvalError> {
  const cloned = cloneEvalError(error);
  if (cloned.dependencyChain) {
    Object.freeze(cloned.dependencyChain);
  }
  return Object.freeze(cloned);
}

/** Creates a deeply frozen valid ValidationResult for a path with no issues. */
export function createValidResult(path: string): ValidationResult {
  return Object.freeze({
    path,
    valid: true,
    errors: EMPTY_VALIDATION_MESSAGES,
    warnings: EMPTY_VALIDATION_MESSAGES,
  });
}

/** Returns a deeply frozen, caller-isolated ValidationResult snapshot. */
export function freezeValidationResult(result: ValidationResult): ValidationResult {
  return Object.freeze({
    path: result.path,
    valid: result.valid,
    errors: freezeMessages(result.errors),
    warnings: freezeMessages(result.warnings),
  });
}

function mergeResults(sync: ValidationResult, async: ValidationResult): ValidationResult {
  return freezeValidationResult({
    path: sync.path,
    valid: sync.valid && async.valid,
    errors: [...sync.errors, ...async.errors],
    warnings: [...sync.warnings, ...async.warnings],
  });
}

const issueOrder = ['incomplete', 'invalid', ValidationRuleName.Unavailable] as const;

function appendIssues(
  issues: ValidationIssue[],
  location: ValidationIssueLocation,
  errors: readonly ValidationMessage[],
  ordered = false,
): void {
  const byKind = new Map<(typeof issueOrder)[number], ValidationMessage[]>();
  for (const message of errors) {
    const rule = message.rule.trim();
    const kind =
      rule === ValidationRuleName.Required || rule === ValidationRuleName.RequiredTrue
        ? 'incomplete'
        : message.rule === ValidationRuleName.Unavailable
          ? ValidationRuleName.Unavailable
          : 'invalid';
    const bucket = byKind.get(kind);
    if (bucket) bucket.push(message);
    else byKind.set(kind, [message]);
  }
  for (const kind of ordered ? issueOrder : byKind.keys()) {
    const messages = byKind.get(kind);
    if (messages)
      issues.push(Object.freeze({ ...location, kind, messages: Object.freeze(messages) }));
  }
}

function validationMessagesEqual(
  left: readonly ValidationMessage[],
  right: readonly ValidationMessage[],
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    const a = left[i];
    const b = right[i];
    if (!a || !b || a.message !== b.message || a.rule !== b.rule || a.code !== b.code) return false;
  }
  return true;
}

function validationResultEqual(
  left: ValidationResult | undefined,
  right: ValidationResult | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.path === right.path &&
    left.valid === right.valid &&
    validationMessagesEqual(left.errors, right.errors) &&
    validationMessagesEqual(left.warnings, right.warnings)
  );
}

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
  pendingValidationReset?: { readonly previous: PendingValidationState | undefined };
  pendingValidationPrevStatus?: boolean;
  pendingValidationPrevResults?: boolean;
  pendingValidationPrevAllPaths?: boolean;
  pendingValidationPathsUndo?: Map<string, boolean>;
}

function mergeFirstTouch<K, V>(target: Map<K, V>, source: Map<K, V>): void {
  for (const [key, value] of source) {
    if (!target.has(key)) target.set(key, value);
  }
}

/**
 * Composed validation runtime that attaches to any `WtEngine` via its internal lifecycle seam.
 * Evaluates synchronous validation rules, merges async validation results, and exposes cached
 * per-field slices without subclassing `WtEngine`.
 */
export class WtValidation {
  readonly engine: WtEngine;
  private readonly host: EngineInternalHost;
  private ruleOrder = 0;
  private readonly validationRules = new RowMap<string, ValidationRule[]>();
  private readonly validationListeners: Set<(results: readonly ValidationResult[]) => void> =
    new Set();
  private readonly drafts = new Map<string, FieldDraft>();
  private stagedDrafts: Map<string, FieldDraft | undefined> | undefined;
  private readonly stagedAsync: { commit: () => void; discard: (() => void) | undefined }[] = [];
  private applyingAsync = false;
  private pendingValidation: PendingValidationState | undefined;
  private readonly nestedSavepoints: ValidationSavepoint[] = [];
  private readonly draftListeners = new Set<(change: FieldDraftChange) => void>();
  private readonly editResetListeners = new Map<string, Set<() => void>>();
  private readonly statusListeners = new Set<() => void>();
  private statusRevision = 0;
  private suppressValidationNotifications = false;
  private disposed = false;
  private importedDraftReset = false;
  private readonly customValidators: Map<string, CustomValidatorFn> = new Map();
  private validatorsBeforeBatch: ReadonlyMap<string, CustomValidatorFn> | undefined;
  private readonly fieldSliceCache = new Map<string, FieldSlice>();
  private readonly syncResultCache = new Map<string, ValidationResult>();
  private readonly impureValidationPaths = new Set<string>();
  private readonly relativeBindings = new RelativeBindingIndex();
  private readonly indexed = new IndexedDependencies();
  private readonly validationReverseDeps = new RowMap<string, Set<string>>();
  private readonly validationWildcardReverseDeps = new RowMap<string, Set<string>>();
  private readonly partials = new PartialWildcards();
  private readonly validationDepsByTarget = new RowMap<string, ReadonlySet<string>>();
  private readonly pendingDirtyPaths = new Set<string>();
  private readonly pendingCandidatePaths = new Set<string>();
  private hasPendingValidationChange = false;
  private asyncIndex: AsyncIndex | undefined;
  private asyncValidationSource: AsyncValidationSource | null = null;
  private detachObserver: (() => void) | null = null;

  constructor(engine: WtEngine) {
    this.engine = engine;
    this.host = getEngineInternalHost(engine);

    this.registerValidator(
      ValidationRuleName.Required,
      (value) => value !== undefined && value !== null && value !== '',
    );
    this.registerValidator(ValidationRuleName.RequiredTrue, (value) => value === true);
    this.registerValidator(ValidationRuleName.Email, (value) => {
      if (value === undefined || value === null || value === '') return true;
      if (typeof value !== 'string') return false;
      return isValidEmailAddress(value);
    });

    this.detachObserver = this.host.attachLifecycleObserver({
      onCompile: (schema) => {
        this.withoutValidationNotifications(() => this.asyncValidationSource?.cancelAllPending?.());
        this.fieldSliceCache.clear();
        this.hasPendingValidationChange = false;
        this.initializeValidationRules(schema);
        this.drafts.clear();
        this.publish(false, true, { kind: 'reset' });
      },
      onFieldCompiled: (path, field) => {
        this.indexed.materialize(path);
        const hadRules = this.validationRules.has(path);
        this.updateValidationRulesForPath(path, field, this.host.getReadonlySchema());
        const hasRules = this.validationRules.has(path);
        // Keep committed results until the frame is accepted. A rollback can
        // rebuild rule membership without losing unaffected cached values.
        this.addPendingCandidate(path);
        if (hadRules || hasRules) {
          this.addPendingDirty(path);
          this.hasPendingValidationChange = true;
        }
      },
      onFieldsDeclared: (affected) => {
        // A scoped status can now resolve this field, even without a value or validators.
        this.hasPendingValidationChange = true;
        const schema = this.host.getReadonlySchema();
        for (const [path, rules] of this.relativeBindings.affected(
          this.validationRules,
          affected,
          (path) => this.validationReverseDeps.get(path) ?? [],
        )) {
          const field = schema[path];
          if (field && this.updateValidationDependenciesForField(path, field, schema, rules)) {
            this.addPendingDirty(path);
          }
        }
      },
      getValidationIndexedDependencies: () => this.indexed.pending,
      beginNestedTransaction: () => {
        const frame: ValidationSavepoint = {
          hasPendingValidationChange: this.hasPendingValidationChange,
          stagedAsyncMark: this.stagedAsync.length,
          hadStagedDrafts: this.stagedDrafts !== undefined,
        };
        this.nestedSavepoints.push(frame);
        return {
          commit: () => {
            if (
              this.disposed ||
              this.nestedSavepoints[this.nestedSavepoints.length - 1] !== frame
            ) {
              return;
            }
            this.nestedSavepoints.pop();
            const parent = this.nestedSavepoints[this.nestedSavepoints.length - 1];
            if (parent) this.mergeValidationSavepoint(parent, frame);
          },
          rollback: () => {
            if (
              this.disposed ||
              this.nestedSavepoints[this.nestedSavepoints.length - 1] !== frame
            ) {
              return;
            }
            this.nestedSavepoints.pop();
            this.rollbackValidationSavepoint(frame);
          },
        };
      },
      onPrecisionChanged: (paths) => {
        for (const path of paths) {
          if (!path.includes(ROW_WILDCARD)) {
            this.collectAffectedValidationPaths(path, this.pendingDirtyPaths, (target) =>
              this.addPendingDirty(target),
            );
            continue;
          }
          for (const target of this.validationWildcardReverseDeps.get(path) ?? [])
            this.addPendingDirty(target);
        }
      },
      onFieldRemoved: (path) => {
        this.indexed.dematerialize(path);
        const hadRules = this.validationRules.has(path);
        this.relativeBindings.delete(path);
        this.validationRules.delete(path);
        this.unregisterValidationDependencies(path);
        this.impureValidationPaths.delete(path);
        if (hadRules || this.fieldSliceCache.has(path)) this.addPendingDirty(path);
        this.deletePendingCandidate(path);
        if (hadRules) {
          this.hasPendingValidationChange = true;
        }
      },
      onSchemaRestored: (schema, rollback) => {
        this.initializeValidationRules(schema, rollback === true);
        if (rollback !== true) {
          this.hasPendingValidationChange = false;
        }
      },
      onRollback: () => {
        this.nestedSavepoints.length = 0;
        this.stagedDrafts = undefined;
        this.discardAsync();
        this.pendingValidation = undefined;
        this.pendingDirtyPaths.clear();
        this.pendingCandidatePaths.clear();
        this.hasPendingValidationChange = false;
        const previous = this.validatorsBeforeBatch;
        this.validatorsBeforeBatch = undefined;
        const changed = !!previous && this.validatorResultsChanged(previous);
        this.publish(changed, changed);
      },
      onAfterImportCommit: () => {
        const hadDrafts = this.drafts.size > 0;
        const source = this.asyncValidationSource;
        const hadResolvedResults = (source?.getResolvedResults().length ?? 0) > 0;
        const hadPending = (source?.getPendingPaths?.().length ?? 0) > 0;
        this.drafts.clear();
        this.importedDraftReset = true;
        this.hasPendingValidationChange ||= hadDrafts || hadResolvedResults || hadPending;
        this.withoutValidationNotifications(() => source?.cancelAllPending?.());
      },
      onBeforeEmit: (changeSet, resetPaths, unchangedWrites, valueOnly, details) => {
        if (details?.positionValidations)
          for (const path of details.positionValidations) this.pendingDirtyPaths.add(path);
        const replaced = this.validatorsBeforeBatch !== undefined;
        this.validatorsBeforeBatch = undefined;
        this.hasPendingValidationChange = false;
        const { reset } = this.clearCommittedDrafts(changeSet, resetPaths, unchangedWrites);
        this.withoutValidationNotifications(() =>
          this.asyncValidationSource?.invalidateForChangeSet?.(changeSet),
        );
        // An empty row template can change membership without changing a single field.
        if (valueOnly !== true) {
          for (const [pattern, targets] of this.validationWildcardReverseDeps) {
            if (pattern.endsWith(ROW_WILDCARD)) {
              for (const target of targets.keys()) this.pendingDirtyPaths.add(target);
            }
          }
        }
        const paths = this.refreshDirtyValidations(
          changeSet,
          valueOnly === true && !details?.positionValidations,
        );
        this.publish(
          true,
          true,
          reset,
          replaced || (this.asyncValidationSource && !this.asyncIndex) ? undefined : paths,
        );
      },
      onAfterSilentCommit: (changeSet, resetPaths, unchangedWrites, schemaChanged) => {
        const previous = this.validatorsBeforeBatch;
        this.validatorsBeforeBatch = undefined;
        const restoredSchema = schemaChanged && this.importedDraftReset;
        const { reset, removedDraft } = this.clearCommittedDrafts(
          changeSet,
          resetPaths,
          unchangedWrites,
        );
        const paths = this.refreshDirtyValidations(changeSet);
        const resultsChanged =
          this.hasPendingValidationChange ||
          removedDraft ||
          paths.size > 0 ||
          (!!previous && this.validatorResultsChanged(previous));
        this.hasPendingValidationChange = false;
        this.publish(
          resultsChanged,
          resultsChanged || !!restoredSchema,
          reset && schemaChanged ? { ...reset, schemaOnly: true } : reset,
          previous ? undefined : paths,
        );
      },
      onDestroy: () => {
        this.disposeInternal();
      },
    });

    this.host.adapters.attach(this);
    if (engine.isCompiled()) {
      this.initializeValidationRules(this.host.getReadonlySchema());
    }
  }

  private assertWritable(): void {
    assertNotPreview(this.host.isInPreview?.());
  }

  private assertCanMutate(): void {
    this.assertWritable();
    this.host.adapters.assertWritable(this);
  }

  private assertCommittedRead(legacyStatus = false): void {
    // Engine-only previews retain their legacy unscoped and exact-path reads.
    if (legacyStatus ? this.host.isProjectingValidation() : this.host.isInPreview?.()) {
      throw new WtProtocolError(ErrorCode.InvalidCommand, 'Use the validation preview view.', {
        reason: 'stagedRead',
      });
    }
  }

  [COMPILE_WITH_EXTENSIONS](schema: WtSchema, options: AdapterCompileOptions): void {
    this.assertWritable();
    const replacements = normalizeValidators(options.validators ?? []);
    // onCompile rebuilds the validation rules. Never run new callbacks against the old schema.
    this.host.compileWithExtensions(schema, options, () => {
      for (const [name, validate] of replacements) this.customValidators.set(name, validate);
    });
  }

  /** Register a named pluggable validator (e.g. 'phone', 'iban', 'uuid'). */
  registerValidator(name: string, validate: CustomValidatorFn): void {
    this.registerValidators([[name, validate]]);
  }

  /**
   * Register named validators atomically. Names are trimmed and the last entry wins for a repeated
   * name. A blank name rejects the entire group before installation. Observers receive at most one
   * update for changed results at the transaction boundary.
   */
  registerValidators(entries: readonly (readonly [string, CustomValidatorFn])[]): void {
    this.assertCanMutate();
    if (entries.length === 0) return;
    const replacements = normalizeValidators(entries);
    if (!this.engine.isCompiled() || this.disposed) {
      for (const [key, validate] of replacements) this.customValidators.set(key, validate);
      return;
    }
    const schema = this.host.getReadonlySchema();
    const defer = this.engine.isInTransaction();
    // Keep registrations separate from structural changes that always require a refresh.
    if (defer) this.validatorsBeforeBatch ??= new Map(this.customValidators);
    const previous = new Map<string, ValidationResult | undefined>();
    for (const [path, field] of Object.entries(schema)) {
      if (field.validations?.some((rule) => replacements.has(rule.rule.trim()))) {
        previous.set(path, defer ? undefined : this.validateField(path));
      }
    }
    for (const [key, validate] of replacements) this.customValidators.set(key, validate);
    let changed = false;
    for (const [path, before] of previous) {
      const field = schema[path];
      if (!field) continue;
      this.updateValidationRulesForPath(path, field, schema);
      this.syncResultCache.delete(path);
      if (!defer && !validationResultEqual(before, this.validateField(path))) changed = true;
    }
    if (changed) this.publish(true, true, undefined, previous.keys());
  }

  private validatorResultsChanged(previous: ReadonlyMap<string, CustomValidatorFn>): boolean {
    // Registrations survive nested rollbacks. Compare both registries on the final state.
    for (const [path, rules] of this.validationRules) {
      const replaced = rules.some(({ rule }) => {
        const key = rule.trim();
        return this.customValidators.get(key) !== previous.get(key);
      });
      if (!replaced) continue;
      const before = this.computeSyncValidation(path, rules, previous);
      if (!validationResultEqual(before, this.validateField(path))) return true;
    }
    return false;
  }

  hasValidator(name: string): boolean {
    return this.customValidators.has(name.trim());
  }

  /** Read live rule membership without cloning the schema or evaluating the field. */
  [HAS_RULE](path: string, name: string): boolean {
    const key = name.trim();
    return this.validationRules.get(path)?.some((rule) => rule.rule.trim() === key) ?? false;
  }

  validateField(path: string): ValidationResult {
    this.assertCommittedRead(true);
    const rules = this.validationRules.get(path);
    if (!rules || rules.length === 0) {
      return createValidResult(path);
    }
    if (!this.impureValidationPaths.has(path) && !this.engine.isInTransaction()) {
      const cached = this.syncResultCache.get(path);
      if (cached) {
        return cached;
      }
    }

    const result = this.computeSyncValidation(path, rules);
    if (
      this.engine.isCompiled() &&
      !this.engine.isInTransaction() &&
      !this.impureValidationPaths.has(path)
    ) {
      this.syncResultCache.set(path, result);
    }
    return result;
  }

  validateFieldValue(path: string, value: EngineValue): ValidationResult {
    this.assertCommittedRead();
    if (value !== null && this.engine.isDecimalInput(path)) {
      if (typeof value !== 'string') {
        return this.withIssue(
          createValidResult(path),
          ValidationRuleName.Numeric,
          'Decimal inputs require a decimal string or null',
        );
      }
      try {
        value = canonicalDecimal(value, this.engine.getDecimalOptions());
      } catch (error) {
        if (!(error instanceof DecimalError)) throw error;
        return this.withIssue(createValidResult(path), ValidationRuleName.Numeric, error.message);
      }
    }
    const rules = this.validationRules.get(path);
    if (!rules || rules.length === 0) {
      return createValidResult(path);
    }

    return this.evaluateRules(path, value, rules);
  }

  validateAll(): readonly ValidationResult[] {
    this.assertCommittedRead(true);
    const results: ValidationResult[] = [];
    for (const path of this.validationRules.keys()) {
      results.push(this.validateField(path));
    }
    return Object.freeze(results);
  }

  validatePaths(paths: readonly string[]): readonly ValidationResult[] {
    this.assertCommittedRead(true);
    const seen = new Set<string>();
    const results: ValidationResult[] = [];
    for (const path of paths) {
      if (seen.has(path)) continue;
      seen.add(path);
      results.push(this.validateField(path));
    }
    return Object.freeze(results);
  }

  validateSubtree(prefix: string): readonly ValidationResult[] {
    this.assertCommittedRead();
    // The legacy API uses rule insertion order, including after a move.
    const matches: ValidationRule[] = [];
    for (const { path } of subtree(this.host.validationIndex, prefix)) {
      const rule = this.validationRules.get(path)?.[0];
      if (rule) matches.push(rule);
    }
    matches.sort((a, b) => a.order - b.order);
    return Object.freeze(matches.map(({ path }) => this.validateField(path)));
  }

  setAsyncValidationSource(source: AsyncValidationSource | null): void {
    this.replaceAsyncSource(source);
  }

  [ATTACH_ASYNC_INDEX](source: AsyncValidationSource, index: AsyncIndex): void {
    this.replaceAsyncSource(source, index);
  }

  [STAGE_ASYNC](commit: () => void, discard?: () => void): void {
    if (this.disposed) discard?.();
    else this.stagedAsync.push({ commit, discard });
  }

  private discardAsync(mark = 0): void {
    while (this.stagedAsync.length > mark) this.stagedAsync.pop()?.discard?.();
  }

  private replaceAsyncSource(source: AsyncValidationSource | null, index?: AsyncIndex): void {
    this.assertCanMutate();
    if (this.disposed) {
      this.destroyAsyncSource(source);
      return;
    }
    if (this.engine.isInTransaction()) {
      this[STAGE_ASYNC](
        () => this.replaceAsyncSource(source, index),
        index ? () => this.destroyAsyncSource(source) : undefined,
      );
      return;
    }
    if (this.asyncValidationSource === source) return;
    const previous = this.asyncValidationSource;
    this.asyncValidationSource = source;
    this.asyncIndex = index;
    this.destroyAsyncSource(previous);
    this.publish(this.validationListeners.size > 0, true);
  }

  clearAsyncValidationSource(source: AsyncValidationSource): void {
    this.assertWritable();
    if (this.asyncValidationSource === source) {
      this.setAsyncValidationSource(null);
    }
  }

  getValidationResults(): readonly ValidationResult[] {
    this.assertCommittedRead();
    return this.collectValidationResults();
  }

  private collectValidationResults(paths?: ReadonlySet<string>): readonly ValidationResult[] {
    if (this.disposed) return Object.freeze([]);
    const asyncResults = this.asyncValidationSource?.getResolvedResults() ?? [];
    const byPath = new Map<string, ValidationResult>();
    const schema = paths && this.engine.isCompiled() ? this.host.getReadonlySchema() : undefined;
    const syncResults = paths ? this.validatePaths([...paths]) : this.validateAll();
    for (const result of syncResults) {
      byPath.set(
        result.path,
        schema && !Object.hasOwn(schema, result.path)
          ? this.withIssue(result, ValidationRuleName.Unavailable, 'Field is unavailable')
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
    for (const [path, draft] of this.drafts) {
      if (paths && !paths.has(path)) continue;
      if (!this.engine.isCompiled() || !this.engine.isFieldVisible(path)) continue;
      byPath.set(
        path,
        this.withIssue(
          byPath.get(path) ?? createValidResult(path),
          ValidationRuleName.Draft,
          draft.message,
          draft.code,
        ),
      );
    }
    return Object.freeze([...byPath.values()]);
  }

  getValidationSummary(): Promise<ValidationSummary> {
    return this.withValidationSummary((summary) => summary);
  }

  /** Deliver the current summary in the same turn it is read, after pending validation settles. */
  withValidationSummary<T>(consume: (summary: ValidationSummary) => T): Promise<T> {
    this.assertCommittedRead();
    return this.consumeSummary(consume);
  }

  private async consumeSummary<T>(consume: (summary: ValidationSummary) => T): Promise<T> {
    let source: AsyncValidationSource | null;
    do {
      source = this.asyncValidationSource;
      await source?.waitForPending();
    } while (
      source !== this.asyncValidationSource ||
      (source?.getPendingPaths?.().length ?? 0) > 0
    );
    return consume(this.buildValidationSummary());
  }

  /** Query declarations by scope, or retain the original exact-path summary. */
  getValidationStatus(query: ValidationQuery): ValidationStatus;
  getValidationStatus(paths?: readonly string[]): ValidationStatus;
  getValidationStatus(query?: ValidationQuery | readonly string[]): ValidationStatus {
    if (query !== undefined && !Array.isArray(query)) {
      if (this.engine.isInTransaction()) {
        throw new WtProtocolError(
          ErrorCode.TransactionAlreadyActive,
          'Scoped validation queries require committed state.',
          { operation: 'getValidationStatus' },
        );
      }
      const declarations = selectDeclarations(
        this.host.validationIndex,
        query as ValidationQuery,
        true,
      );
      return this.scopedStatus(declarations);
    }
    this.assertCommittedRead(true);
    const scope = query === undefined ? undefined : exactPaths(query);
    const summary = this.buildValidationSummary(scope);
    const pendingPaths = Object.freeze(
      (this.asyncValidationSource?.getPendingPaths?.() ?? []).filter(
        (path) =>
          (!scope || scope.has(path)) &&
          this.engine.isCompiled() &&
          this.engine.isFieldVisible(path),
      ),
    );
    const issues: ValidationIssue[] = [];
    for (const result of summary.results) {
      if (result.errors.length)
        appendIssues(issues, this.issueLocation(result.path), result.errors);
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
  withPreview<Result>(
    commands: ActionCommand[],
    project: ValidationPreviewCallback<Result>,
  ): Result {
    if (this.disposed) {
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
      throw new WtProtocolError(
        ErrorCode.EngineNotCompiled,
        'Engine has not been compiled yet. Call compile() first.',
      );
    }
    return this.engine.withPreview<Result>(previewCommands(commands), (view, changes) => {
      const overlay: PreviewValidation = {
        shadowed: draftResetPaths(changes, this.host.beginValidationProjection()),
        results: new Map(),
      };
      const read = (query: ValidationQuery | readonly string[] = {}) => {
        if (!Array.isArray(query)) {
          const declarations = selectDeclarations(
            this.host.validationIndex,
            query as ValidationQuery,
            false,
          );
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

  private previewResult(
    overlay: PreviewValidation,
    path: string,
    field: WtField,
  ): ValidationResult {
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
      const result = this.computeSyncValidation(path, rules);
      overlay.results.set(path, result);
      return result;
    } catch (error) {
      overlay.results.delete(path);
      throw error;
    }
  }

  private scopedStatus(
    declarations: readonly SelectedDeclaration[],
    overlay?: PreviewValidation,
  ): ValidationStatus {
    const results: ValidationResult[] = [];
    const errorsByPath: Record<string, string[]> = {};
    const evaluationErrors: Record<string, Readonly<EvalError>> = {};
    const pendingPaths: string[] = [];
    const unverifiedPaths: string[] = [];
    const issues: ValidationIssue[] = [];
    const live = !this.disposed && this.engine.isCompiled();
    let ready = live;
    let valid = true;
    let causeResolver: CausePathResolver | null = null;
    for (const { path, field, rowKey } of live ? declarations : []) {
      const location = rowKey === undefined ? this.issueLocation(path) : { path, rowKey };
      const visible = field && this.engine.isFieldVisible(path);
      let pending = false;
      let result: ValidationResult | undefined;
      if (!field) {
        result = this.withIssue(
          createValidResult(path),
          ValidationRuleName.Unavailable,
          'Field is unavailable',
        );
      } else if (visible) {
        result = overlay ? this.previewResult(overlay, path, field) : this.validateField(path);
        const remote = this.asyncEvidence(path, field, location.rowKey, overlay !== undefined);
        if (remote === 'unverified') {
          ready = false;
          if (overlay) unverifiedPaths.push(path);
        } else if (remote === 'pending') pending = true;
        else if (remote) result = mergeResults(result, remote);
        const draft = overlay?.shadowed.has(path) ? undefined : this.drafts.get(path);
        if (draft)
          result = this.withIssue(result, ValidationRuleName.Draft, draft.message, draft.code);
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
    if (!this.asyncValidationSource) return undefined;
    const index = this.asyncIndex;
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
        setOwnProperty(
          errorsByPath,
          result.path,
          Object.freeze(result.errors.map((error) => error.message)),
        );
      }
    }
    const evaluationErrors: Record<string, Readonly<EvalError>> = {};
    if (!this.disposed && this.engine.isCompiled()) {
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
      !this.disposed &&
      this.engine.isCompiled() &&
      valid &&
      Object.keys(evaluationErrors).length === 0;
    return Object.freeze({
      valid,
      ready,
      results,
      errorsByPath: Object.freeze(errorsByPath),
      evaluationErrors: Object.freeze(evaluationErrors),
    });
  }

  private getEvaluationError(path: string): EvalError | undefined {
    const visibilityError = this.host.getVisibilityError(path);
    if (visibilityError) return visibilityError;
    const node = this.host.getRawBlackboardNode(path);
    return node?.kind === 'error' && this.engine.isFieldVisible(path) ? node.error : undefined;
  }

  private clearCommittedDrafts(
    changeSet: ChangeSet,
    resetPaths?: ReadonlySet<string>,
    unchangedWrites?: ReadonlySet<string>,
  ): { readonly reset?: DraftReset; readonly removedDraft: boolean } {
    const schema = this.host.getReadonlySchema();
    const removedPaths = changeSet.deletedPaths.filter((path) => !Object.hasOwn(schema, path));
    const removed = removedPaths.length > 0 ? { removedPaths } : {};
    if (this.importedDraftReset) {
      this.importedDraftReset = false;
      this.drafts.clear();
      return { reset: { kind: 'reset', ...removed }, removedDraft: false };
    }

    const paths = draftResetPaths(
      changeSet,
      this.pendingCandidatePaths,
      resetPaths,
      unchangedWrites,
    );
    let removedDraft = false;
    for (const path of paths) {
      if (this.drafts.delete(path)) removedDraft = true;
    }
    return {
      ...(paths.size > 0 ? { reset: { kind: 'reset', paths, ...removed } } : {}),
      removedDraft,
    };
  }

  private withoutValidationNotifications<T>(action: () => T): T {
    const previous = this.suppressValidationNotifications;
    this.suppressValidationNotifications = true;
    try {
      return action();
    } finally {
      this.suppressValidationNotifications = previous;
    }
  }

  /** Store rejected edit text and its issue without changing committed engine state. */
  setDraft(path: string, draft: FieldDraft | undefined): void {
    this.assertCanMutate();
    if (this.disposed) return;
    if (
      draft &&
      (!this.engine.isCompiled() ||
        !Object.hasOwn(this.host.getReadonlySchema(), path) ||
        !this.engine.isFieldVisible(path))
    )
      return;
    const next =
      draft &&
      Object.freeze({
        text: draft.text,
        message: draft.message,
        ...(draft.code === undefined ? {} : { code: draft.code }),
      });
    if (this.engine.isInTransaction()) {
      this.stageDraft(path, next);
      return;
    }
    const changed = this.applyDraft(path, next);
    if (changed !== undefined) this.publish(changed, changed, { kind: 'edit', path }, []);
  }

  /** Undefined means no edit. A text-only edit leaves the visible issue intact. */
  private applyDraft(path: string, draft: FieldDraft | undefined): boolean | undefined {
    const previous = this.drafts.get(path);
    const status = previous?.message !== draft?.message || previous?.code !== draft?.code;
    if (!status && previous?.text === draft?.text) return;
    if (draft) this.drafts.set(path, draft);
    else this.drafts.delete(path);
    return status;
  }

  /** Snapshot rejected edits for adapters that temporarily tear down validation. */
  getDrafts(): ReadonlyMap<string, FieldDraft> {
    return new Map(this.drafts);
  }

  /** Subscribe to editor updates and committed edit resets. */
  [SUBSCRIBE_DRAFTS](listener: (change: FieldDraftChange) => void): () => void {
    this.assertWritable();
    if (this.disposed) return () => {};
    this.draftListeners.add(listener);
    return () => {
      this.assertWritable();
      this.draftListeners.delete(listener);
    };
  }

  /** Observe committed resets for a single editor. */
  [SUBSCRIBE_RESET](path: string, listener: () => void): () => void {
    this.assertWritable();
    if (this.disposed) return () => {};
    const listeners = this.editResetListeners.get(path) ?? new Set<() => void>();
    this.editResetListeners.set(path, listeners);
    listeners.add(listener);
    return () => {
      this.assertWritable();
      if (listeners.delete(listener) && listeners.size === 0) this.editResetListeners.delete(path);
    };
  }

  private publishDraftChange(change: FieldDraftChange): void {
    const resetPaths =
      change.kind === 'reset' ? (change.paths ?? Array.from(this.editResetListeners.keys())) : [];
    for (const listener of Array.from(this.draftListeners)) {
      try {
        listener(change);
      } catch (error) {
        safeLogError(this.host.getLogger(), 'Draft listener error:', error);
      }
    }
    for (const path of resetPaths) {
      for (const listener of Array.from(this.editResetListeners.get(path) ?? [])) {
        try {
          listener();
        } catch (error) {
          safeLogError(this.host.getLogger(), 'Edit reset listener error:', error);
        }
      }
    }
  }

  private withIssue(
    result: ValidationResult,
    rule: string,
    message: string,
    code?: string,
  ): ValidationResult {
    return freezeValidationResult({
      ...result,
      valid: false,
      errors: [...result.errors, { rule, message, ...(code === undefined ? {} : { code }) }],
    });
  }

  getValidationStatusRevision(): number {
    return this.statusRevision;
  }

  /** Subscribe to changes to committed validation, evaluation, or pending async work. */
  subscribeToValidationStatus(listener: () => void): () => void {
    this.assertWritable();
    this.statusListeners.add(listener);
    return () => {
      this.assertWritable();
      this.statusListeners.delete(listener);
    };
  }

  /** Notifies status consumers without emitting a state ChangeSet. */
  [NOTIFY_VALIDATION_STATUS](paths: Iterable<string> = [], results = false): void {
    this.assertCanMutate();
    this.publish(results, true, undefined, paths);
  }

  /** Merge the committed validation, status and editor deltas before any listener runs. */
  private publish(
    results: boolean,
    status: boolean,
    draft?: FieldDraftChange,
    paths?: Iterable<string>,
  ): void {
    if (this.suppressValidationNotifications || this.disposed) return;
    if (this.engine.isInTransaction() || this.applyingAsync) {
      this.stagePendingValidation(status, results, paths);
      return;
    }
    if (this.stagedAsync.length) {
      this.applyingAsync = true;
      try {
        for (const edit of this.stagedAsync.splice(0)) edit.commit();
      } finally {
        this.applyingAsync = false;
      }
    }
    const pending = this.pendingValidation;
    if (pending) {
      this.pendingValidation = undefined;
      status ||= pending.status;
      results ||= pending.results;
      if (pending.allPaths) paths = undefined;
      else if (paths && pending.paths.size) paths = [...paths, ...pending.paths];
    }
    const edits = this.stagedDrafts;
    this.stagedDrafts = undefined;
    if (edits) {
      const schema = this.host.getReadonlySchema();
      for (const [path, next] of edits) {
        if (
          (draft?.kind === 'reset' && (!draft.paths || draft.paths.has(path))) ||
          (next !== undefined &&
            (!this.engine.isCompiled() ||
              !Object.hasOwn(schema, path) ||
              !this.engine.isFieldVisible(path)))
        ) {
          edits.delete(path);
          continue;
        }
        const changed = this.applyDraft(path, next);
        if (changed === undefined) edits.delete(path);
        else if (changed) status = results = true;
      }
    }
    const legacyReset = draft;
    const draftUpdated = Boolean(edits?.size);
    if (edits?.size) {
      if (!draft && edits.size === 1) {
        const [path] = edits.keys();
        if (path !== undefined) draft = { kind: 'edit', path };
      }
      if (paths) paths = [...paths, ...edits.keys()];
    }
    if (!status && !draft && !results && !draftUpdated) return;
    if (status) this.statusRevision++;
    // Engine-reading custom validators do not have a static dependency list.
    if (results && paths && this.impureValidationPaths.size)
      paths = [...paths, ...this.impureValidationPaths];
    this.host.adapters.validation(this, {
      status,
      draft,
      draftUpdated,
      paths,
      notify: () => {
        if (results) {
          try {
            this.notifyValidationListeners(false);
          } catch (error) {
            safeLogError(this.host.getLogger(), 'Validation notification error:', error);
          }
        }
        if (status) this.notifyStatus();
        if (legacyReset) this.publishDraftChange(legacyReset);
        if (edits) for (const path of edits.keys()) this.publishDraftChange({ kind: 'edit', path });
      },
    });
  }

  private notifyStatus(): void {
    for (const listener of Array.from(this.statusListeners)) {
      try {
        listener();
      } catch (error) {
        safeLogError(this.host.getLogger(), 'Validation status listener error:', error);
      }
    }
  }

  getValidationState(path: string): ValidationResult | undefined {
    this.assertCommittedRead();
    return this.getMergedFieldValidation(path);
  }

  subscribeToValidations(listener: (results: readonly ValidationResult[]) => void): () => void {
    this.assertWritable();
    this.validationListeners.add(listener);
    return () => {
      this.assertWritable();
      this.validationListeners.delete(listener);
    };
  }

  /**
   * Field-scoped, referentially stable slice for fine-grained UI subscriptions. Compares only this
   * field's value, visibility, and merged sync+async validation state.
   */
  getFieldSlice(path: string): FieldSlice {
    this.assertCommittedRead();
    const compiled = !this.disposed && this.engine.isCompiled();
    const node = this.disposed ? undefined : this.host.getRawBlackboardNode(path);
    const value = node?.kind === 'value' ? node.value : undefined;
    const visible = compiled ? this.engine.isFieldVisible(path) : true;
    const validation = compiled ? this.getMergedFieldValidation(path) : undefined;
    const evaluationError = compiled ? this.getEvaluationError(path) : undefined;
    const draft = compiled && visible ? this.drafts.get(path) : undefined;
    const error = draft?.message ?? validation?.errors[0]?.message ?? evaluationError?.message;
    const isValid = (validation?.valid ?? true) && evaluationError === undefined;

    const cached = this.fieldSliceCache.get(path);
    const sameValidation =
      cached !== undefined && validationResultEqual(cached.validation, validation);
    if (
      cached &&
      cached.visible === visible &&
      cached.isValid === isValid &&
      cached.error === error &&
      evalErrorsEqual(cached.evaluationError, evaluationError) &&
      valuesEqual(cached.value, value) &&
      cached.draft === draft &&
      sameValidation
    ) {
      return cached;
    }

    const slice: FieldSlice = Object.freeze({
      path,
      value: value !== undefined ? freezeEngineValue(value) : undefined,
      visible,
      validation: sameValidation ? cached?.validation : validation,
      isValid,
      error,
      ...(evaluationError ? { evaluationError: freezeEvalError(evaluationError) } : {}),
      ...(draft ? { draft } : {}),
    });
    if (!this.engine.isInTransaction()) this.fieldSliceCache.set(path, slice);
    return slice;
  }

  /** Pushes merged validation results to subscribers without emitting a state ChangeSet (I5). */
  notifyValidationListeners(notifyStatus = true): void {
    this.assertCanMutate();
    if (this.suppressValidationNotifications || this.disposed) return;
    if (notifyStatus) this.publish(true, true);
    else this.runValidations();
  }

  destroy(): void {
    this.assertWritable();
    this.disposeInternal();
  }

  private destroyAsyncSource(source: AsyncValidationSource | null): void {
    try {
      if (source?.destroy) source.destroy();
      else if (this.disposed) source?.cancelAllPending?.();
    } catch (error) {
      safeLogError(this.host.getLogger(), 'Async validation source destroy error:', error);
    }
  }

  private disposeInternal(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.host.adapters.detach(this);
    this.nestedSavepoints.length = 0;
    this.pendingValidation = undefined;
    this.stagedDrafts = undefined;
    this.discardAsync();
    this.detachObserver?.();
    this.detachObserver = null;
    const asyncSource = this.asyncValidationSource;
    this.asyncValidationSource = null;
    this.asyncIndex = undefined;
    this.withoutValidationNotifications(() => this.destroyAsyncSource(asyncSource));
    this.validationRules.clear();
    this.ruleOrder = 0;
    this.drafts.clear();
    this.draftListeners.clear();
    this.editResetListeners.clear();
    this.validationListeners.clear();
    this.validatorsBeforeBatch = undefined;
    this.fieldSliceCache.clear();
    this.syncResultCache.clear();
    this.impureValidationPaths.clear();
    this.relativeBindings.clear();
    this.validationReverseDeps.clear();
    this.indexed.clear();
    this.validationWildcardReverseDeps.clear();
    this.partials.clear();
    this.validationDepsByTarget.clear();
    this.pendingDirtyPaths.clear();
    this.pendingCandidatePaths.clear();
    this.hasPendingValidationChange = false;
    this.statusRevision++;
    this.notifyStatus();
    this.statusListeners.clear();
  }

  private getMergedFieldValidation(path: string): ValidationResult {
    const fieldResult = this.validateField(path);
    if (this.engine.isCompiled() && !this.engine.isFieldVisible(path)) return fieldResult;
    const draft = this.drafts.get(path);
    const syncResult =
      draft === undefined
        ? fieldResult
        : this.withIssue(fieldResult, ValidationRuleName.Draft, draft.message, draft.code);
    const asyncResults = this.asyncValidationSource?.getResolvedResults() ?? [];
    const asyncForPath = asyncResults.find((result) => result.path === path);
    if (!asyncForPath) return syncResult;
    return mergeResults(syncResult, asyncForPath);
  }

  private computeSyncValidation(
    path: string,
    rules: readonly ValidationRule[],
    validators: ReadonlyMap<string, CustomValidatorFn> = this.customValidators,
  ): ValidationResult {
    if (this.engine.isCompiled() && !this.engine.isFieldVisible(path)) {
      return createValidResult(path);
    }
    const node = this.host.getRawBlackboardNode(path);
    const value = node?.kind === 'value' ? node.value : undefined;
    return this.evaluateRules(path, value, rules, validators);
  }

  private initializeValidationRules(schema: Readonly<WtSchema>, skipEvaluation = false): void {
    this.validationRules.clear();
    this.ruleOrder = 0;
    this.relativeBindings.clear();
    this.validationReverseDeps.clear();
    this.indexed.clear();
    this.validationWildcardReverseDeps.clear();
    this.partials.clear();
    this.validationDepsByTarget.clear();
    if (!skipEvaluation) {
      this.syncResultCache.clear();
      this.fieldSliceCache.clear();
    }
    this.impureValidationPaths.clear();
    if (!skipEvaluation) {
      this.pendingDirtyPaths.clear();
      this.pendingCandidatePaths.clear();
    }
    for (const [path, field] of Object.entries(schema)) {
      this.updateValidationRulesForPath(path, field, schema);
      // Opaque validators can depend on declarations outside their field.
      // Keep the established lazy refresh after a full schema rollback.
      if (
        skipEvaluation &&
        field.validations?.some(({ rule }) => this.customValidators.has(rule.trim()))
      ) {
        this.syncResultCache.delete(path);
      }
    }
    if (!skipEvaluation && this.engine.isCompiled() && !this.engine.isInTransaction()) {
      for (const [path, rules] of this.validationRules) {
        if (this.impureValidationPaths.has(path)) continue;
        const result = this.computeSyncValidation(path, rules);
        if (!this.impureValidationPaths.has(path)) {
          this.syncResultCache.set(path, result);
        }
      }
    }
  }

  private hasImpureCall(parseResult: ParseResult): boolean {
    if (!parseResult.ok) return false;
    const registry = this.engine.getFunctionRegistry();
    for (const callee of extractCalledFunctions(parseResult.node)) {
      if (registry.get(callee)?.pure === false) return true;
    }
    return false;
  }

  private updateValidationRulesForPath(
    path: string,
    field: WtField,
    schema: Readonly<WtSchema>,
  ): void {
    this.relativeBindings.delete(path);
    this.impureValidationPaths.delete(path);
    if (!field.validations || field.validations.length === 0) {
      this.validationRules.delete(path);
      this.unregisterValidationDependencies(path);
      return;
    }

    const order = this.validationRules.get(path)?.[0]?.order ?? this.ruleOrder++;
    let isImpure = false;
    const rules: ValidationRule[] = field.validations.map((v) => {
      const isNamedValidator = this.customValidators.has(v.rule.trim());
      if (isNamedValidator) {
        return {
          order,
          path,
          rule: v.rule,
          message: v.message,
          severity: v.severity ?? 'error',
        };
      }
      const ast = this.host.parseExpression(v.rule);
      if (this.hasImpureCall(ast)) {
        isImpure = true;
      }
      return {
        order,
        path,
        rule: v.rule,
        message: v.message,
        severity: v.severity ?? 'error',
        ast,
        ...(ast.ok ? { rawDependencies: extractDependencies(ast.node) } : {}),
      };
    });
    if (!isImpure && field.visibility?.rule) {
      isImpure = this.hasImpureCall(this.host.parseExpression(field.visibility.rule));
    }
    if (isImpure) {
      this.impureValidationPaths.add(path);
    }
    this.validationRules.set(path, rules);
    this.updateValidationDependenciesForField(path, field, schema, rules);
  }

  private updateValidationDependenciesForField(
    path: string,
    field: WtField,
    schema: Readonly<WtSchema>,
    rules: readonly ValidationRule[],
  ): boolean {
    const positionBindings = this.host.positionBindingsEnabled?.() === true;
    const bindValueAlias = bindsValidationValue(path, schema);
    const alias = FieldMetadataKey.Value;
    const scope = rowScopeForPath(path);
    const rawDeps: string[] = [];
    for (const rule of rules) {
      if (!rule.rawDependencies) continue;
      for (const dep of rule.rawDependencies) {
        if (bindValueAlias && (dep === alias || indexedArrayBase(dep) === alias)) {
          // Validation aliases have no field edge until a root or sibling shadows them.
          this.relativeBindings.watch(path, alias);
          if (scope.itemPrefix) this.relativeBindings.watch(path, `${scope.itemPrefix}.${alias}`);
          continue;
        }
        if (isRuntimeScopedBinding(dep, positionBindings)) continue;
        rawDeps.push(dep);
      }
    }
    if (field.visibility?.rule) {
      const visAst = this.host.parseExpression(field.visibility.rule);
      if (visAst.ok) {
        for (const dep of extractDependencies(visAst.node)) {
          if (isRuntimeScopedBinding(dep, positionBindings)) continue;
          rawDeps.push(dep);
        }
      }
    }

    this.relativeBindings.add(path, scope.itemPrefix, rawDeps, schema);
    const dependencies = new Set([path]);
    for (const resolved of bindExpression(path, rawDeps, schema, scope).paths) {
      dependencies.add(resolved);
      const source = indexedDependencySource(resolved, schema);
      if (source !== undefined) dependencies.add(source);
    }
    const previous = this.validationDepsByTarget.get(path);
    if (
      previous?.size === dependencies.size &&
      [...previous].every((dep) => dependencies.has(dep))
    ) {
      return false;
    }
    this.unregisterValidationDependencies(path);
    this.validationDepsByTarget.set(path, dependencies);
    this.indexed.add(dependencies, schema);
    for (const dep of dependencies) this.addValidationReverseDep(path, dep);
    return true;
  }

  private addValidationReverseDep(targetPath: string, dep: string): void {
    const wildcard = dep.includes(ROW_WILDCARD);
    const index = wildcard ? this.validationWildcardReverseDeps : this.validationReverseDeps;
    let targets = index.get(dep);
    if (!targets) {
      targets = new Set();
      index.set(dep, targets);
      if (wildcard) this.partials.update(dep, true);
    }
    targets.add(targetPath);
  }

  private unregisterValidationDependencies(targetPath: string): void {
    const tracked = this.validationDepsByTarget.get(targetPath);
    if (!tracked) return;

    this.indexed.remove(tracked);
    for (const dependency of tracked) {
      const wildcard = dependency.includes(ROW_WILDCARD);
      const index = wildcard ? this.validationWildcardReverseDeps : this.validationReverseDeps;
      const targets = index.get(dependency);
      if (targets?.delete(targetPath) && targets.size === 0) {
        index.delete(dependency);
        if (wildcard) this.partials.update(dependency, false);
      }
    }
    this.validationDepsByTarget.delete(targetPath);
  }

  private currentSavepoint(): ValidationSavepoint | undefined {
    return this.nestedSavepoints.length > 0
      ? this.nestedSavepoints[this.nestedSavepoints.length - 1]
      : undefined;
  }

  private stageDraft(path: string, next: FieldDraft | undefined): void {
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

  private addPendingDirty(path: string): void {
    if (this.pendingDirtyPaths.has(path)) return;
    const frame = this.currentSavepoint();
    if (frame) {
      const undo = (frame.dirtyUndo ??= new Map());
      if (!undo.has(path)) undo.set(path, false);
    }
    this.pendingDirtyPaths.add(path);
  }

  private addPendingCandidate(path: string): void {
    if (this.pendingCandidatePaths.has(path)) return;
    const frame = this.currentSavepoint();
    if (frame) {
      const undo = (frame.candidateUndo ??= new Map());
      if (!undo.has(path)) undo.set(path, false);
    }
    this.pendingCandidatePaths.add(path);
  }

  private deletePendingCandidate(path: string): void {
    if (!this.pendingCandidatePaths.has(path)) return;
    const frame = this.currentSavepoint();
    if (frame) {
      const undo = (frame.candidateUndo ??= new Map());
      if (!undo.has(path)) undo.set(path, true);
    }
    this.pendingCandidatePaths.delete(path);
  }

  private stagePendingValidation(
    status: boolean,
    results: boolean,
    paths?: Iterable<string>,
  ): void {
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
    if (child.pendingValidationReset) {
      if (!parent.pendingValidationReset) {
        parent.pendingValidationReset = child.pendingValidationReset;
        delete parent.pendingValidationPathsUndo;
      }
    } else if (!parent.pendingValidationReset) {
      if (
        parent.pendingValidationPrevStatus === undefined &&
        child.pendingValidationPrevStatus !== undefined
      ) {
        parent.pendingValidationPrevStatus = child.pendingValidationPrevStatus;
      }
      if (
        parent.pendingValidationPrevResults === undefined &&
        child.pendingValidationPrevResults !== undefined
      ) {
        parent.pendingValidationPrevResults = child.pendingValidationPrevResults;
      }
      if (
        parent.pendingValidationPrevAllPaths === undefined &&
        child.pendingValidationPrevAllPaths !== undefined
      ) {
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
  }

  private collectAffectedValidationPaths(
    candidatePath: string,
    affected: Set<string>,
    record?: (path: string) => void,
  ): void {
    const direct = this.validationReverseDeps.get(candidatePath);
    if (direct) {
      for (const target of direct) {
        if (record) record(target);
        else affected.add(target);
      }
    }

    if (this.validationWildcardReverseDeps.size === 0 || !candidatePath.includes('[')) {
      return;
    }

    const collect = (key: string) => {
      for (const target of this.validationWildcardReverseDeps.get(key) ?? []) {
        if (record) record(target);
        else affected.add(target);
      }
    };
    const match = (path: string) => {
      const normalized = normalizeToWildcard(path);
      collect(normalized);
      for (const key of this.partials.matches(normalized, path)) collect(key);
    };
    match(candidatePath);
    for (const row of rowSegments(candidatePath)) match(row.collectionPath + ROW_WILDCARD);
  }

  private refreshDirtyValidations(changeSet: ChangeSet, valueEdit = false): Set<string> {
    const affected = new Set<string>(this.pendingDirtyPaths);
    this.pendingDirtyPaths.clear();

    for (const candidatePath of this.pendingCandidatePaths) {
      this.collectAffectedValidationPaths(candidatePath, affected);
    }
    this.pendingCandidatePaths.clear();

    for (const path of Object.keys(changeSet.changes)) {
      this.collectAffectedValidationPaths(path, affected);
    }
    for (const path of changeSet.deletedPaths) {
      this.collectAffectedValidationPaths(path, affected);
      if (!this.validationRules.has(path)) {
        this.syncResultCache.delete(path);
        this.fieldSliceCache.delete(path);
      }
    }
    for (const path of Object.keys(changeSet.errors)) {
      this.collectAffectedValidationPaths(path, affected);
    }
    for (const path of Object.keys(changeSet.visibilityChanges)) {
      this.collectAffectedValidationPaths(path, affected);
    }

    // With no full-result consumer, bulk edits only invalidate cache entries.
    // A missing result is the dirty bit until a reader asks for that path.
    const defer = valueEdit && affected.size > 1 && !this.validationListeners.size;
    for (const path of affected) {
      if (this.impureValidationPaths.has(path)) continue;
      if (defer) {
        this.syncResultCache.delete(path);
        continue;
      }
      const rules = this.validationRules.get(path);
      if (!rules || rules.length === 0) {
        this.syncResultCache.delete(path);
        if (!Object.hasOwn(this.host.getReadonlySchema(), path)) this.fieldSliceCache.delete(path);
        continue;
      }
      const result = this.computeSyncValidation(path, rules);
      if (this.impureValidationPaths.has(path)) {
        this.syncResultCache.delete(path);
      } else {
        this.syncResultCache.set(path, result);
      }
    }
    return affected;
  }

  private evaluateRules(
    path: string,
    value: EngineValue | undefined,
    rules: readonly ValidationRule[],
    validators: ReadonlyMap<string, CustomValidatorFn> = this.customValidators,
  ): ValidationResult {
    const errors: ValidationMessage[] = [];
    const warnings: ValidationMessage[] = [];

    for (const rule of rules) {
      const outcome = this.evaluateValidationRule(rule, value, validators);
      if (typeof outcome === 'object') {
        errors.push(outcome);
      } else if (outcome === 'exception') {
        errors.push({
          message: `Validation rule "${rule.rule}" threw an unexpected error`,
          rule: rule.rule,
        });
      } else if (outcome === 'failed') {
        const error = { message: rule.message, rule: rule.rule };
        if (rule.severity === 'warning') {
          warnings.push(error);
        } else {
          errors.push(error);
        }
      }
    }

    return freezeValidationResult({
      path,
      valid: errors.length === 0,
      errors,
      warnings,
    });
  }

  private evaluateValidationRule(
    rule: ValidationRule,
    value: EngineValue | undefined,
    validators: ReadonlyMap<string, CustomValidatorFn>,
  ): 'valid' | 'failed' | 'exception' | ValidationMessage {
    const customValidator = validators.get(rule.rule.trim());
    if (customValidator) {
      const validatorValue = Array.isArray(value) ? cloneValue(value) : value;
      if (this.host.isProjectingValidation()) {
        return previewValidator(customValidator, rule.rule, rule.path, validatorValue);
      }
      let accessedEngine = false;
      try {
        const engine = this.engine;
        const validatorContext = {
          path: rule.path,
          get engine(): WtEngine {
            accessedEngine = true;
            return engine;
          },
        };
        const passed = customValidator(validatorValue, validatorContext) === true;
        return passed ? 'valid' : 'failed';
      } catch (error) {
        if (error instanceof WtProtocolError && error.details?.reason === previewMutation)
          throw error;
        safeLogError(
          this.host.getLogger(),
          `Custom validator "${rule.rule}" threw at path "${rule.path}":`,
          error,
        );
        return 'exception';
      } finally {
        if (accessedEngine && validators === this.customValidators && !this.host.isInPreview?.()) {
          this.impureValidationPaths.add(rule.path);
          this.syncResultCache.delete(rule.path);
        }
      }
    }

    const parseResult = rule.ast ?? this.host.parseExpression(rule.rule);
    if (!parseResult.ok) {
      return 'failed';
    }

    const rawDeps = rule.rawDependencies ?? extractDependencies(parseResult.node);
    let result: ReturnType<EngineInternalHost['evaluateFieldExpression']>;
    try {
      result = this.host.evaluateFieldExpression(rule.path, parseResult.node, rawDeps, value);
    } catch (error) {
      if (error instanceof WtProtocolError && error.details?.reason === previewMutation)
        throw error;
      safeLogError(
        this.host.getLogger(),
        `Validation rule "${rule.rule}" threw at path "${rule.path}":`,
        error,
      );
      return 'exception';
    }
    if (!result.ok) {
      if (result.error.patternProblem !== undefined)
        return {
          code: ErrorCode.EvalInvalidArgument,
          message: result.error.message,
          rule: rule.rule,
        };
      return 'failed';
    }

    return result.value === true ? 'valid' : 'failed';
  }

  private runValidations(): void {
    if (this.validationListeners.size === 0) return;
    this.emitValidationResults(this.getValidationResults());
  }

  private emitValidationResults(results: readonly ValidationResult[]): void {
    const logger = this.host.getLogger();
    for (const listener of Array.from(this.validationListeners)) {
      try {
        listener(results);
      } catch (error) {
        safeLogError(logger, 'Validation listener error:', error);
      }
    }
  }
}
