import { computed, linkedSignal } from '@angular/core';
import {
  ErrorCode,
  InvalidNumericDraftMessage,
  WtProtocolError,
  type EngineValue,
  type FieldDraft,
} from '@welltaut/core';
import { canClearNumericEdit, parseNumericEdit } from '@welltaut/internal-focus';

import { formatDisplayValue } from './format-display-value';
import { canonicalDrafts, OBSERVE_EDIT_RESET } from './services/edit-reset';
import type { WtEngineService, WtPathSource } from './services/wt-engine.service';

export interface WtNumericEditorOptions {
  readonly integer?: () => boolean;
  readonly normalize?: (text: string) => string;
  readonly format?: (value: EngineValue | undefined) => string;
  readonly issue?: () => Omit<FieldDraft, 'text'>;
  readonly commit?: (value: string | number | null) => void;
}

/** Headless text-backed number editor. Rejected text belongs to the engine field. */
export function createWtNumericEditor(
  service: WtEngineService,
  path: WtPathSource,
  options: WtNumericEditorOptions = {},
) {
  const readPath = typeof path === 'function' ? path : () => path;
  const slice = service.selectFieldSlice(readPath);
  const engine = computed(() => {
    service.version();
    return service.getEngine();
  });
  const buffer = linkedSignal<{ text: string | null; canonical: boolean } | null>(() => {
    engine();
    service[OBSERVE_EDIT_RESET](readPath());
    return null;
  });
  const draft = computed(() => slice().draft);
  const text = computed(() => {
    const raw = draft()?.text ?? buffer()?.text;
    if (raw !== null && raw !== undefined) return raw;
    const value = slice().value;
    return options.format ? options.format(value) : formatDisplayValue(value);
  });

  const reject = (fieldPath: string, raw: string, canonical: boolean): void => {
    buffer.set({ text: null, canonical });
    service.setDraft(
      fieldPath,
      {
        ...(options.issue?.() ?? { message: InvalidNumericDraftMessage }),
        text: raw,
      },
      canonical,
    );
  };

  return {
    text,
    draft,
    input(raw: string, insertedText?: string | null): void {
      const fieldPath = readPath();
      const activeEngine = service.getEngine();
      const exact = activeEngine?.isDecimalInput(fieldPath) ?? false;
      const decimal = exact ? activeEngine?.getDecimalOptions() : undefined;
      const edit = buffer();
      const activeDraft = draft();
      const mode = activeDraft
        ? (edit?.canonical ?? canonicalDrafts.has(activeDraft))
        : edit?.text != null
          ? edit.canonical
          : undefined;
      const { parsed, canonical } = parseNumericEdit(
        raw,
        text(),
        slice().value,
        mode,
        {
          ...(options.normalize ? { normalize: options.normalize } : {}),
          exact,
          integer: options.integer?.() ?? false,
          ...(decimal ? { decimal } : {}),
        },
        insertedText,
      );
      if (parsed.kind !== 'value' && parsed.kind !== 'empty') {
        reject(fieldPath, raw, canonical);
        return;
      }

      if (!Object.is(parsed.value, slice().value)) {
        try {
          if (options.commit) options.commit(parsed.value);
          else service.setValue(fieldPath, parsed.value);
        } catch (error) {
          if (!(error instanceof WtProtocolError) || error.code !== ErrorCode.InvalidCommand) throw error;
          reject(fieldPath, raw, canonical);
          return;
        }
      }
      service.setDraft(fieldPath, undefined);
      buffer.set(Object.is(parsed.value, slice().value) ? { text: raw, canonical } : null);
    },
    blur(): void {
      if (buffer()?.text == null) return;
      const value = slice().value;
      const display = options.format ? options.format(value) : formatDisplayValue(value);
      if (canClearNumericEdit(display, options.normalize)) buffer.set(null);
    },
  };
}
