import type { ValidationIssue } from '@welltaut/core';

export type FocusOutcome = 'focused' | 'pending' | 'unavailable';

export interface IssueFocusResult {
  readonly path: string | null;
  readonly outcome: FocusOutcome;
}

/**
 * Resolve and focus the first actionable path for an issue in deterministic order: proven `causePaths` first, then the
 * original `issue.path`. Stops on `'focused'` or `'pending'` so later candidates never supersede an accepted deferred
 * focus request.
 */
export function focusIssueTarget(
  issue: ValidationIssue,
  requestFocus: (path: string) => FocusOutcome,
): IssueFocusResult {
  const candidates: string[] = [];
  if (issue.kind === 'evaluation' && issue.causePaths) {
    for (const causePath of issue.causePaths) {
      if (!candidates.includes(causePath)) candidates.push(causePath);
    }
  }
  if (!candidates.includes(issue.path)) candidates.push(issue.path);
  for (const candidate of candidates) {
    const outcome = requestFocus(candidate);
    if (outcome !== 'unavailable') {
      return { path: candidate, outcome };
    }
  }
  return { path: null, outcome: 'unavailable' };
}

export function formatValidationIssueMessage(issue: ValidationIssue): string {
  if (issue.kind === 'pending') return 'Async validation pending';
  if (issue.kind === 'evaluation') return `${issue.error.code}: ${issue.error.message}`;
  return issue.messages.map((entry) => entry.message).join('; ');
}
