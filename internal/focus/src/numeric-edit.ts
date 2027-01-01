import { parseNumericDraft, type NumericDraftOptions, type NumericDraftResult } from '@welltaut/core';

/** Match a transfer to its input event even when the browser omits InputEvent.data. */
export function createNumericTransfer() {
  let pending: { type: string; text: string; replace: boolean } | undefined;
  let expiration: ReturnType<typeof setTimeout> | undefined;
  function clear(): void {
    clearTimeout(expiration);
    pending = undefined;
    expiration = undefined;
  }
  return {
    capture(event: ClipboardEvent | DragEvent, input: HTMLInputElement): void {
      clear();
      if (event.defaultPrevented) return;
      const paste = 'clipboardData' in event;
      const transfer = paste ? event.clipboardData : event.dataTransfer;
      const text = transfer?.getData('text/plain').replace(/[\r\n]/g, '');
      if (!text) return;
      // A browser can insert at the drop point even when the entire field is selected.
      const replace = !paste && input.selectionStart === 0 && input.selectionEnd === input.value.length;
      const limit = input.maxLength;
      const selected = (input.selectionEnd ?? 0) - (input.selectionStart ?? 0);
      const capacity = limit - input.value.length + selected;
      const inserted = limit >= 0 && (paste || replace) ? text.slice(0, Math.max(0, capacity)) : text;
      pending = { type: paste ? 'insertFromPaste' : 'insertFromDrop', text: inserted, replace };
      // The matching input follows the default action in the same browser task.
      expiration = setTimeout(() => {
        pending = undefined;
        expiration = undefined;
      }, 0);
    },
    read(raw: string, event?: InputEvent) {
      const entry = pending;
      clear();
      if (entry && event?.inputType === entry.type) {
        return { raw: entry.replace ? entry.text : raw, inserted: entry.text };
      }
      return { raw, inserted: event?.data };
    },
    clear,
  };
}

// Only select the input syntax here. Core still enforces precision, scale
// and integer constraints, including for out-of-range ASCII decimals.
export function hasDecimalSyntax(text: string): boolean {
  return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text.trim());
}

// A locale parser may strip the decimal point from a canonical value as a
// grouping mark. Keep the accepted edit in that case, even after blur.
export function canClearNumericEdit(display: string, normalize?: (text: string) => string): boolean {
  if (!display || !normalize) return true;
  const normalized = normalize(display);
  return typeof normalized !== 'string' || normalized.trim() === display;
}

// Only a restored display can start a canonical edit. A user-typed grouping
// mark can also parse to the committed value, especially after a trailing dot.
export function parseNumericEdit(
  raw: string,
  previous: string,
  value: unknown,
  mode: boolean | undefined,
  options?: NumericDraftOptions,
  insertedText?: string | null,
): { canonical: boolean; parsed: NumericDraftResult } {
  // A replacement starts a localized edit even if it shares digits with the
  // restored value. Without input event data, look for a retained prefix or suffix.
  const trimmed = raw.trim();
  const canonical =
    !!options?.normalize &&
    raw !== insertedText &&
    (trimmed[0] === previous.trim()[0] || trimmed.at(-1) === previous.trim().at(-1)) &&
    /^[0-9.eE+-]+$/.test(trimmed) &&
    (mode ??
      (previous.includes('.') &&
        !canClearNumericEdit(previous, options.normalize) &&
        (typeof value === 'string' || typeof value === 'number') &&
        previous === String(value)));
  if (!canonical) return { canonical, parsed: parseNumericDraft(raw, options) };
  const { normalize: _normalize, ...ascii } = options;
  return { canonical, parsed: parseNumericDraft(raw, ascii) };
}
