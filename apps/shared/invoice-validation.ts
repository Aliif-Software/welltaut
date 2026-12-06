import type { EvalError, ValidationResult } from '@welltaut/core';

function extractEvalError(node: unknown): EvalError | null {
  if (
    typeof node !== 'object' ||
    node === null ||
    !('kind' in node) ||
    node.kind !== 'error' ||
    !('error' in node) ||
    typeof node.error !== 'object' ||
    node.error === null ||
    !('message' in node.error) ||
    !('code' in node.error)
  ) {
    return null;
  }
  return node.error as EvalError;
}

/**
 * Derives the first active validation or visible calculation error from already-published reactive
 * snapshots, without re-running validators or triggering async summary queries.
 */
export function deriveValidationBannerError(params: {
  readonly validations: readonly ValidationResult[];
  readonly state: Readonly<Record<string, unknown>>;
  readonly isVisible: (path: string) => boolean;
}): string | null {
  for (const result of params.validations) {
    if (!result.valid && result.errors[0]) {
      return result.errors[0].message;
    }
  }
  for (const [path, node] of Object.entries(params.state)) {
    const evalError = extractEvalError(node);
    if (evalError && params.isVisible(path)) {
      return `Calculation error on ${path}: ${evalError.message} (${evalError.code})`;
    }
  }
  return null;
}

/** Scope the amount display to the committed inputs and outputs used by invoice arithmetic. */
export function invoiceCalculationPaths(rows: readonly { readonly index: number }[]): string[] {
  return [
    'subtotal',
    'discountRate',
    'discountAmount',
    'taxableAmount',
    'taxRate',
    'taxAmount',
    'total',
    ...rows.flatMap(({ index }) => [
      `items[${index}].quantity`,
      `items[${index}].unitPrice`,
      `items[${index}].lineTotal`,
    ]),
  ];
}
