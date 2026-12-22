import { EngineLimit, ValidationRuleName } from '../constants';
import type { WtEngine } from '../core/engine';
import { getEngineInternalHost, safeLogError } from '../core/engine-internal';
import { assertNotPreview } from '../core/errors';
import { ChangeSet, EngineValue } from '../core/model';
import { innermostRowOwner, rowSegments } from '../core/path';
import { cloneValue, valuesEqual } from '../core/transaction';
import { markPairSeen } from '../core/transaction-values';
import {
  ATTACH_ASYNC_INDEX,
  DESTROY_ASYNC,
  type AsyncEvidence,
  NOTIFY_VALIDATION_STATUS,
  STAGE_ASYNC,
} from './validation-internal';
import { createValidResult, freezeValidationResult, type WtValidation, type ValidationResult } from './wt-validation';

export interface AsyncValidationRequest {
  path: string;
  value: EngineValue;
  signal: AbortSignal;
}

export interface AsyncValidationResponse {
  path: string;
  valid: boolean;
  message?: string;
}

export type AsyncValidator = (request: AsyncValidationRequest) => Promise<AsyncValidationResponse>;

interface PendingValidation {
  abortController: AbortController;
  epoch: number;
  debounceTimer: ReturnType<typeof setTimeout>;
  timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  finalized: boolean;
  resolve: (result: ValidationResult) => void;
  reject: (error: unknown) => void;
  promise: Promise<ValidationResult>;
}

interface ValidationRunOutcome {
  readonly combined: ValidationResult;
  readonly asyncOnly: ValidationResult;
}

export class AsyncValidationService {
  private validation: WtValidation;
  private engine: WtEngine;
  private asyncValidators: Map<string, AsyncValidator[]> = new Map();
  private pendingValidations: Map<string, PendingValidation> = new Map();
  private resolvedResults: Map<string, ValidationResult> = new Map();
  private readonly evidence = new Map<string, AsyncEvidence>();
  private epochByPath: Map<string, number> = new Map();
  private lastInvalidatedChangeSet: ChangeSet | null = null;
  private debounceMs: number;
  private timeoutMs: number;
  private destroyed = false;

  constructor(validation: WtValidation, options: { debounceMs?: number; timeoutMs?: number } = {}) {
    this.validation = validation;
    this.engine = validation.engine;
    this.assertWritable();
    this.debounceMs = options.debounceMs ?? EngineLimit.AsyncValidationDebounceMs;
    const timeoutMs = options.timeoutMs ?? EngineLimit.AsyncValidationTimeoutMs;
    if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
      throw new RangeError('timeoutMs must be a non-negative finite number');
    }
    this.timeoutMs = timeoutMs;
    // WtValidation invalidates evidence during preparation, before observers can start new checks.
    this.validation[ATTACH_ASYNC_INDEX](this, {
      registrations: this.asyncValidators,
      evidence: this.evidence,
      epochs: this.epochByPath,
    });
  }

  registerAsyncValidator(path: string, validator: AsyncValidator): void {
    this.assertWritable();
    if (this.destroyed) return;
    if (this.engine.isInTransaction()) {
      this.validation[STAGE_ASYNC](() => this.registerAsyncValidator(path, validator));
      return;
    }
    const existing = this.asyncValidators.get(path) || [];
    existing.push(validator);
    this.asyncValidators.set(path, existing);
    // The append-only list length is the registration generation. A request
    // for the previous list can no longer certify the field.
    if (this.pendingValidations.has(path) || this.resolvedResults.has(path)) this.cancelPendingValidation(path);
    else if (existing.length === 1) this.validation[NOTIFY_VALIDATION_STATUS]();
  }

  /** Monotonic per-path epoch used to discard superseded or stale async completions (I4). */
  getPathEpoch(path: string): number {
    return this.epochByPath.get(path) ?? 0;
  }

  invalidateForChangeSet(changeSet: ChangeSet): void {
    this.assertWritable();
    if (this.lastInvalidatedChangeSet === changeSet) return;
    this.lastInvalidatedChangeSet = changeSet;
    for (const path of Object.keys(changeSet.changes)) {
      this.cancelPendingValidation(path);
    }
    for (const path of changeSet.deletedPaths) {
      this.cancelPendingValidation(path);
    }
    for (const path of Object.keys(changeSet.errors)) {
      this.cancelPendingValidation(path);
    }
    for (const [path, visible] of Object.entries(changeSet.visibilityChanges)) {
      if (!visible) {
        this.cancelPendingValidation(path);
      }
    }
  }

  private assertWritable(): void {
    const host = getEngineInternalHost(this.engine);
    assertNotPreview(host.isInPreview?.());
    host.adapters.assertWritable(this.validation);
  }

  validateAsync(path: string, value: EngineValue): Promise<ValidationResult> {
    this.assertWritable();
    if (!this.destroyed && this.engine.isInTransaction()) {
      const input = cloneValue(value);
      const initial = this.engine.explain(path).value;
      const keys = rowSegments(path).map(({ collectionPath, index }) =>
        this.engine.getCollectionRowKey(collectionPath, index),
      );
      return new Promise((resolve) => {
        const discard = () => resolve(this.createNeutralResult(path));
        this.validation[STAGE_ASYNC](() => {
          // Commit invalidation runs before staged requests start. A reused index can even have the same value.
          const host = getEngineInternalHost(this.engine);
          const field = host.lookupField(path);
          if (
            !field?.visible ||
            field.ancestors.length !== keys.length ||
            field.ancestors.some(({ key }, i) => key !== keys[i])
          ) {
            return discard();
          }
          // A caller can validate a candidate before writing it, or leave the field unchanged.
          const node = host.getRawBlackboardNode(path);
          if (node?.kind === 'error' || (!valuesEqual(node?.value, initial) && !valuesEqual(node?.value, input)))
            return discard();
          resolve(this.startValidation(path, input));
        }, discard);
      });
    }
    return this.startValidation(path, value);
  }

  private async startValidation(path: string, value: EngineValue): Promise<ValidationResult> {
    if (this.destroyed) {
      return this.createNeutralResult(path);
    }

    // Cancel any pending validation for this path (clears timer + aborts + bumps epoch)
    const { hadResolved: clearedResult, epoch: discardEpoch } = this.discardValidation(path, false);
    if (this.destroyed || this.getPathEpoch(path) !== discardEpoch) {
      return this.createNeutralResult(path);
    }

    value = cloneValue(value);
    const abortController = new AbortController();
    const epoch = this.bumpEpoch(path);

    let resolveFn: ((result: ValidationResult) => void) | undefined;
    let rejectFn: ((error: unknown) => void) | undefined;
    const promise = new Promise<ValidationResult>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });

    if (resolveFn === undefined || rejectFn === undefined) {
      throw new Error('Async validation promise was not initialized');
    }

    const pendingEntry: PendingValidation = {
      abortController,
      epoch,
      debounceTimer: setTimeout(() => {
        if (pendingEntry.finalized || !this.isCurrentRequest(path, epoch)) {
          this.finalizeRequest(path, pendingEntry, { kind: 'cancelled', abort: false });
          return;
        }
        if (this.timeoutMs > 0) {
          pendingEntry.timeoutTimer = setTimeout(() => {
            if (pendingEntry.finalized || !this.isCurrentEpoch(path, epoch)) {
              return;
            }
            this.bumpEpoch(path);
            const outcome = this.buildTimeoutOutcome(path, value);
            this.finalizeRequest(path, pendingEntry, { kind: 'resolved', outcome, abort: true });
          }, this.timeoutMs);
        }

        this.runValidation(path, value, abortController, epoch)
          .then((outcome) => {
            if (
              pendingEntry.finalized ||
              !outcome ||
              !this.isCurrentEpoch(path, epoch) ||
              abortController.signal.aborted
            ) {
              this.finalizeRequest(path, pendingEntry, { kind: 'cancelled', abort: false });
              return;
            }
            this.finalizeRequest(path, pendingEntry, { kind: 'resolved', outcome, abort: false });
          })
          .catch((error) => {
            if (pendingEntry.finalized || abortController.signal.aborted || !this.isCurrentEpoch(path, epoch)) {
              this.finalizeRequest(path, pendingEntry, { kind: 'cancelled', abort: false });
              return;
            }
            const errorOutcome = this.buildErrorOutcome(path, value, error);
            this.finalizeRequest(path, pendingEntry, {
              kind: 'resolved',
              outcome: errorOutcome,
              abort: false,
            });
          });
      }, this.debounceMs),
      timeoutTimer: undefined,
      finalized: false,
      resolve: resolveFn,
      reject: rejectFn,
      promise,
    };

    const generation = this.asyncValidators.get(path)?.length;
    if (generation && this.engine.isCompiled() && this.engine.isFieldVisible(path)) {
      const node = getEngineInternalHost(this.engine).getRawBlackboardNode(path);
      if (node?.kind === 'value' && valuesEqual(node.value, value)) {
        const row = innermostRowOwner(path);
        this.evidence.set(path, {
          epoch,
          generation,
          value,
          rowKey: row && this.engine.getCollectionRowKey(row.collectionPath, row.index),
        });
      }
    }
    this.pendingValidations.set(path, pendingEntry);
    this.validation[NOTIFY_VALIDATION_STATUS]([path], clearedResult);
    return promise;
  }

  async waitForPending(): Promise<readonly ValidationResult[]> {
    while (this.pendingValidations.size > 0) {
      const pending = [...this.pendingValidations.values()].map((entry) => entry.promise);
      await Promise.all(pending);
    }
    return this.getResolvedResults();
  }

  getPendingPaths(): readonly string[] {
    return Object.freeze([...this.pendingValidations.keys()]);
  }

  getResolvedResults(): readonly ValidationResult[] {
    return Object.freeze([...this.resolvedResults.values()]);
  }

  private async runValidation(
    path: string,
    value: EngineValue,
    abortController: AbortController,
    epoch: number,
  ): Promise<ValidationRunOutcome | null> {
    if (!this.isCurrentRequest(path, epoch) || abortController.signal.aborted) {
      return null;
    }

    const validators = this.asyncValidators.get(path) || [];
    const errors: Array<{ message: string; rule: string }> = [];
    const warnings: Array<{ message: string; rule: string }> = [];

    for (const validator of validators) {
      if (!this.isCurrentRequest(path, epoch) || abortController.signal.aborted) {
        return null;
      }

      try {
        const result = await validator({
          path,
          value: cloneValue(value),
          signal: abortController.signal,
        });

        if (!this.isCurrentRequest(path, epoch) || abortController.signal.aborted) {
          return null;
        }

        if (result.valid !== true) {
          errors.push({
            message: result.message ?? 'Async validation failed',
            rule: ValidationRuleName.Async,
          });
        }
      } catch (error) {
        if (abortController.signal.aborted || this.isCurrentRequest(path, epoch) === false) {
          return null;
        }
        errors.push({
          message: `Async validation error: ${error}`,
          rule: ValidationRuleName.Async,
        });
      }
    }

    if (!this.isCurrentRequest(path, epoch) || abortController.signal.aborted) {
      return null;
    }

    const syncResult = this.validation.validateFieldValue(path, value);
    const asyncOnly = freezeValidationResult({
      path,
      valid: errors.length === 0,
      errors,
      warnings,
    });
    const combined = freezeValidationResult({
      path,
      valid: errors.length === 0 && syncResult.valid,
      errors: [...syncResult.errors, ...errors],
      warnings: [...syncResult.warnings, ...warnings],
    });
    return { combined, asyncOnly };
  }

  private clearPendingTimers(pending: PendingValidation): void {
    clearTimeout(pending.debounceTimer);
    if (pending.timeoutTimer !== undefined) {
      clearTimeout(pending.timeoutTimer);
      pending.timeoutTimer = undefined;
    }
  }

  private finalizeRequest(
    path: string,
    pending: PendingValidation,
    resolution:
      | { readonly kind: 'cancelled'; readonly abort: boolean }
      | {
          readonly kind: 'resolved';
          readonly outcome: ValidationRunOutcome;
          readonly abort: boolean;
        },
    notifyStatus = true,
  ): void {
    if (pending.finalized) return;
    pending.finalized = true;
    this.clearPendingTimers(pending);
    if (this.pendingValidations.get(path) === pending) {
      this.pendingValidations.delete(path);
    }
    let resolved = false;
    let settledResult: ValidationResult = this.createNeutralResult(path);
    try {
      const expectedEpoch = this.getPathEpoch(path);
      if (resolution.abort) {
        try {
          pending.abortController.abort();
        } catch (error) {
          safeLogError(getEngineInternalHost(this.engine).getLogger(), 'Async validation abort error:', error);
        }
      }
      if (resolution.kind === 'resolved' && !this.destroyed && this.getPathEpoch(path) === expectedEpoch) {
        this.resolvedResults.set(path, resolution.outcome.asyncOnly);
        const evidence = this.evidence.get(path);
        if (evidence?.epoch === pending.epoch)
          this.evidence.set(path, {
            ...evidence,
            epoch: expectedEpoch,
            result: resolution.outcome.asyncOnly,
          });
        settledResult = resolution.outcome.combined;
        resolved = true;
      }
    } finally {
      pending.resolve(settledResult);
      if (notifyStatus) this.validation[NOTIFY_VALIDATION_STATUS]([path], resolved);
    }
  }

  private buildFailureOutcome(path: string, value: EngineValue, asyncMessage: string): ValidationRunOutcome {
    let syncErrors: readonly { message: string; rule: string }[] = [];
    let syncWarnings: readonly { message: string; rule: string }[] = [];
    try {
      const syncResult = this.validation.validateFieldValue(path, value);
      syncErrors = syncResult.errors;
      syncWarnings = syncResult.warnings;
    } catch (error) {
      safeLogError(
        getEngineInternalHost(this.engine).getLogger(),
        `Sync validation threw while finalizing async failure at "${path}":`,
        error,
      );
    }
    const asyncOnly = freezeValidationResult({
      path,
      valid: false,
      errors: [{ message: asyncMessage, rule: ValidationRuleName.Async }],
      warnings: [],
    });
    return {
      asyncOnly,
      combined: freezeValidationResult({
        path,
        valid: false,
        errors: [...syncErrors, ...asyncOnly.errors],
        warnings: [...syncWarnings],
      }),
    };
  }

  private buildTimeoutOutcome(path: string, value: EngineValue): ValidationRunOutcome {
    return this.buildFailureOutcome(path, value, 'Async validation timed out');
  }

  private buildErrorOutcome(path: string, value: EngineValue, error: unknown): ValidationRunOutcome {
    const message = error instanceof Error ? error.message : String(error);
    return this.buildFailureOutcome(path, value, `Async validation error: ${message}`);
  }

  cancelPendingValidation(path: string): void {
    this.assertWritable();
    if (!this.destroyed && this.engine.isInTransaction()) {
      this.validation[STAGE_ASYNC](() => this.cancelPendingValidation(path));
      return;
    }
    this.discardValidation(path, true);
  }

  private discardValidation(
    path: string,
    notifyStatus: boolean,
  ): { readonly hadResolved: boolean; readonly epoch: number } {
    this.evidence.delete(path);
    const hadResolved = this.resolvedResults.delete(path);
    const epoch = this.bumpEpoch(path);
    const pending = this.pendingValidations.get(path);
    if (pending) {
      this.finalizeRequest(path, pending, { kind: 'cancelled', abort: true }, notifyStatus);
    } else if (hadResolved && notifyStatus) {
      this.validation[NOTIFY_VALIDATION_STATUS]([path], true);
    }
    return { hadResolved, epoch };
  }

  cancelAllPending(notifyStatus = true): void {
    this.assertWritable();
    if (!this.destroyed && this.engine.isInTransaction()) {
      this.validation[STAGE_ASYNC](() => this.cancelAllPending(notifyStatus));
      return;
    }
    this.cancelAllPendingNow(notifyStatus);
  }

  private cancelAllPendingNow(notifyStatus: boolean): void {
    const paths = new Set<string>([
      ...this.pendingValidations.keys(),
      ...this.resolvedResults.keys(),
      ...this.epochByPath.keys(),
    ]);
    for (const path of paths) {
      this.bumpEpoch(path);
    }
    const hadResolved = this.resolvedResults.size > 0;
    this.resolvedResults.clear();
    this.evidence.clear();
    const pendingEntries = Array.from(this.pendingValidations.entries());
    this.pendingValidations.clear();
    for (const [path, pending] of pendingEntries) {
      this.finalizeRequest(path, pending, { kind: 'cancelled', abort: true }, false);
    }
    if (!notifyStatus) return;
    if (hadResolved) this.validation[NOTIFY_VALIDATION_STATUS](paths, true);
    else if (pendingEntries.length > 0) this.validation[NOTIFY_VALIDATION_STATUS]();
  }

  private bumpEpoch(path: string): number {
    const next = (this.epochByPath.get(path) ?? 0) + 1;
    this.epochByPath.set(path, next);
    return next;
  }

  private isCurrentEpoch(path: string, epoch: number): boolean {
    return !this.destroyed && this.epochByPath.get(path) === epoch;
  }

  private createNeutralResult(path: string): ValidationResult {
    return createValidResult(path);
  }

  private isCurrentRequest(path: string, epoch: number): boolean {
    const current = this.pendingValidations.get(path);
    return Boolean(!this.destroyed && current && current.epoch === epoch && this.epochByPath.get(path) === epoch);
  }

  destroy(): void {
    this.assertWritable();
    if (this.destroyed) return;
    if (this.engine.isInTransaction()) {
      this.validation[STAGE_ASYNC](() => this.destroy());
      return;
    }
    this[DESTROY_ASYNC]();
  }

  [DESTROY_ASYNC](): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.validation.clearAsyncValidationSource(this);
    this.cancelAllPendingNow(false);
    this.resolvedResults.clear();
    this.asyncValidators.clear();
  }
}

const REMOTE_BODY_LIMIT_MESSAGE = 'Validation request payload exceeds size limit';

class RemoteBodySizeError extends Error {}

function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

// Example async validators
function stringifyValidationBody(path: string, value: EngineValue, maxBytes: number): string {
  const parts: string[] = [];
  let bytes = 0;
  const append = (chunk: string): void => {
    if (bytes + chunk.length > maxBytes) throw new RemoteBodySizeError(REMOTE_BODY_LIMIT_MESSAGE);
    const size = utf8ByteLength(chunk);
    if (bytes + size > maxBytes) throw new RemoteBodySizeError(REMOTE_BODY_LIMIT_MESSAGE);
    bytes += size;
    parts.push(chunk);
  };
  append('{"path":');
  append(JSON.stringify(path));
  append(',"value":');
  const active = new Set<readonly unknown[]>();
  const stack: { readonly array: readonly unknown[]; index: number }[] = [];
  const enter = (val: unknown): void => {
    if (!Array.isArray(val)) {
      append(JSON.stringify(val) ?? 'null');
      return;
    }
    if (active.has(val)) throw new TypeError('Converting circular structure to JSON');
    active.add(val);
    append('[');
    stack.push({ array: val, index: 0 });
  };
  enter(value);
  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (!frame) break;
    if (frame.index >= frame.array.length) {
      active.delete(frame.array);
      stack.pop();
      append(']');
      continue;
    }
    const i = frame.index++;
    if (i > 0) append(',');
    enter(frame.array[i]);
  }
  append('}');
  return parts.join('');
}

function engineValuesEqualIgnoreCase(left: unknown, right: unknown): boolean {
  if (Object.is(left, right) || (left === 0 && right === 0)) return true;
  if (typeof left === 'string' && typeof right === 'string') return left.toLowerCase() === right.toLowerCase();
  if (!Array.isArray(left) || !Array.isArray(right)) return false;
  const seen = new WeakMap<object, WeakSet<object>>();
  const stack: [readonly unknown[], readonly unknown[]][] = [[left, right]];
  while (stack.length > 0) {
    const pair = stack.pop();
    if (!pair) break;
    const [a, b] = pair;
    if (a === b || markPairSeen(seen, a, b)) continue;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (Object.hasOwn(a, i) !== Object.hasOwn(b, i)) return false;
      const ai: unknown = a[i];
      const bi: unknown = b[i];
      if (Object.is(ai, bi) || (ai === 0 && bi === 0)) continue;
      if (typeof ai === 'string' && typeof bi === 'string') {
        if (ai.toLowerCase() !== bi.toLowerCase()) return false;
        continue;
      }
      if (!Array.isArray(ai) || !Array.isArray(bi)) return false;
      stack.push([ai, bi]);
    }
  }
  return true;
}

export const createRemoteValidator = (
  apiUrl: string,
  options: { timeoutMs?: number; maxBodyBytes?: number } = {},
): AsyncValidator => {
  const timeoutMs = options.timeoutMs ?? EngineLimit.AsyncValidationTimeoutMs;
  const maxBodyBytes = options.maxBodyBytes ?? EngineLimit.MaxRemoteValidationBodyBytes;
  if (typeof maxBodyBytes !== 'number' || !Number.isSafeInteger(maxBodyBytes) || maxBodyBytes <= 0) {
    throw new RangeError('maxBodyBytes must be a positive safe integer');
  }

  return async ({ path, value, signal }) => {
    let body: string;
    try {
      body = stringifyValidationBody(path, value, maxBodyBytes);
    } catch (error) {
      if (error instanceof RemoteBodySizeError) {
        return { path, valid: false, message: error.message };
      }
      return { path, valid: false, message: `Network error: ${error}` };
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    let combinedController: AbortController | null = null;
    let onExternalAbort: (() => void) | null = null;
    let onTimeoutAbort: (() => void) | null = null;
    let requestSignal: AbortSignal;

    if (typeof AbortSignal.any === 'function') {
      requestSignal = AbortSignal.any([signal, controller.signal]);
    } else {
      combinedController = new AbortController();
      const abortCombined = () => combinedController?.abort();
      onExternalAbort = abortCombined;
      onTimeoutAbort = abortCombined;
      if (signal.aborted || controller.signal.aborted) {
        combinedController.abort();
      } else {
        signal.addEventListener('abort', onExternalAbort, { once: true });
        controller.signal.addEventListener('abort', onTimeoutAbort, { once: true });
      }
      requestSignal = combinedController.signal;
    }

    try {
      const response = await fetch(apiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        signal: requestSignal,
      });

      if (!response.ok) {
        return { path, valid: false, message: 'Remote validation failed' };
      }

      const result = (await response.json()) as { valid: unknown; message?: string };
      return {
        path,
        valid: result.valid === true,
        ...(result.message !== undefined ? { message: result.message } : {}),
      };
    } catch (error) {
      if (signal.aborted) {
        throw new Error('Validation aborted');
      }
      if (controller.signal.aborted) {
        return { path, valid: false, message: 'Remote validation timed out' };
      }
      return { path, valid: false, message: `Network error: ${error}` };
    } finally {
      clearTimeout(timeoutId);
      if (onExternalAbort) {
        signal.removeEventListener('abort', onExternalAbort);
      }
      if (onTimeoutAbort) {
        controller.signal.removeEventListener('abort', onTimeoutAbort);
      }
    }
  };
};

export const createUniqueValidator = (
  existingValues: Set<EngineValue>,
  options: { caseSensitive?: boolean } = {},
): AsyncValidator => {
  return async ({ path, value }) => {
    for (const existing of existingValues) {
      const duplicate = options.caseSensitive
        ? valuesEqual(existing, value)
        : engineValuesEqualIgnoreCase(existing, value);
      if (duplicate) {
        return { path, valid: false, message: 'Value must be unique' };
      }
    }

    return { path, valid: true };
  };
};
