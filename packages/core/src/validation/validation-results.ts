import { ValidationRuleName } from '../constants';
import type { WtEngine } from '../core/engine';
import type { ChangeSet, EngineValue, EvalError } from '../core/model';
import { cloneEvalError } from '../core/transaction';

export type CustomValidatorFn = (
  value: EngineValue | undefined,
  context: { path: string; engine: WtEngine },
) => boolean;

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

export type DraftReset = Extract<FieldDraftChange, { kind: 'reset' }>;

export function draftResetPaths(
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

export type ValidationIssueLocation = { readonly path: string; readonly rowKey?: string };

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

const EMPTY_VALIDATION_MESSAGES: readonly ValidationMessage[] = Object.freeze([]);

function freezeMessages(messages: readonly ValidationMessage[]): readonly ValidationMessage[] {
  if (messages.length === 0) return EMPTY_VALIDATION_MESSAGES;
  return Object.freeze(
    messages.map(({ message, rule, code }) =>
      Object.freeze({ message, rule, ...(code === undefined ? {} : { code }) }),
    ),
  );
}

export function freezeEngineValue(value: EngineValue): EngineValue {
  if (!Array.isArray(value)) return value;
  const stack: unknown[][] = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) break;
    if (Object.isFrozen(current)) continue;
    Object.freeze(current);
    for (const item of current) {
      if (Array.isArray(item) && !Object.isFrozen(item)) stack.push(item);
    }
  }
  return value;
}

export function freezeEvalError(error: EvalError): Readonly<EvalError> {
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

export function mergeResults(sync: ValidationResult, async: ValidationResult): ValidationResult {
  return freezeValidationResult({
    path: sync.path,
    valid: sync.valid && async.valid,
    errors: [...sync.errors, ...async.errors],
    warnings: [...sync.warnings, ...async.warnings],
  });
}

const issueOrder = ['incomplete', 'invalid', ValidationRuleName.Unavailable] as const;

export function appendIssues(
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
    if (messages) issues.push(Object.freeze({ ...location, kind, messages: Object.freeze(messages) }));
  }
}

function validationMessagesEqual(left: readonly ValidationMessage[], right: readonly ValidationMessage[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    const a = left[i];
    const b = right[i];
    if (!a || !b || a.message !== b.message || a.rule !== b.rule || a.code !== b.code) return false;
  }
  return true;
}

export function validationResultEqual(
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

export function withIssue(result: ValidationResult, rule: string, message: string, code?: string): ValidationResult {
  return freezeValidationResult({
    ...result,
    valid: false,
    errors: [...result.errors, { rule, message, ...(code === undefined ? {} : { code }) }],
  });
}
