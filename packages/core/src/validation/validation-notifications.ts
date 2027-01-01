import { ErrorCode } from '../constants';
import { type EngineInternalHost, safeLogError } from '../core/engine-internal';
import { WtProtocolError } from '../core/errors';
import type { CustomValidatorFn, FieldDraftChange, ValidationResult } from './validation-results';

export function normalizeValidators(entries: readonly (readonly [string, CustomValidatorFn])[]) {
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

const MAX_EMAIL_LENGTH = 254;
const MAX_EMAIL_LOCAL_LENGTH = 64;
const WHITESPACE_CHAR_REGEX = /\s/;

export function isValidEmailAddress(value: string): boolean {
  if (value.length === 0 || value.length > MAX_EMAIL_LENGTH) return false;
  if (WHITESPACE_CHAR_REGEX.test(value) || /\p{Cc}/u.test(value)) return false;
  const atIndex = value.indexOf('@');
  if (atIndex <= 0 || atIndex !== value.lastIndexOf('@')) return false;
  const local = value.slice(0, atIndex);
  const domain = value.slice(atIndex + 1);
  if (local.length > MAX_EMAIL_LOCAL_LENGTH || domain.length === 0) return false;
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;
  const labels = domain.split('.');
  if (labels.length < 2) return false;
  return labels.every((label) => label.length > 0 && label.length <= 63 && !/^-|-$|_/.test(label));
}

/** Manages validation, status, draft, and edit-reset listener sets and safe notification dispatch. */
export interface ValidationListeners {
  readonly validation: Set<(results: readonly ValidationResult[]) => void>;
  readonly draft: Set<(change: FieldDraftChange) => void>;
  readonly reset: Map<string, Set<() => void>>;
  readonly status: Set<() => void>;
}

export function createValidationListeners(): ValidationListeners {
  return {
    validation: new Set(),
    draft: new Set(),
    reset: new Map(),
    status: new Set(),
  };
}

export function publishDraftChange(
  host: EngineInternalHost,
  listeners: ValidationListeners,
  change: FieldDraftChange,
): void {
  const resetPaths = change.kind === 'reset' ? (change.paths ?? Array.from(listeners.reset.keys())) : [];
  for (const listener of Array.from(listeners.draft)) {
    try {
      listener(change);
    } catch (error) {
      safeLogError(host.getLogger(), 'Draft listener error:', error);
    }
  }
  for (const path of resetPaths) {
    for (const listener of Array.from(listeners.reset.get(path) ?? [])) {
      try {
        listener();
      } catch (error) {
        safeLogError(host.getLogger(), 'Edit reset listener error:', error);
      }
    }
  }
}

export function notifyValidationStatus(host: EngineInternalHost, listeners: ReadonlySet<() => void>): void {
  for (const listener of Array.from(listeners)) {
    try {
      listener();
    } catch (error) {
      safeLogError(host.getLogger(), 'Validation status listener error:', error);
    }
  }
}

export function emitValidationResults(
  host: EngineInternalHost,
  listeners: ReadonlySet<(results: readonly ValidationResult[]) => void>,
  results: readonly ValidationResult[],
): void {
  const logger = host.getLogger();
  for (const listener of Array.from(listeners)) {
    try {
      listener(results);
    } catch (error) {
      safeLogError(logger, 'Validation listener error:', error);
    }
  }
}
