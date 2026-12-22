import { computed, linkedSignal } from '@angular/core';
import {
  ErrorCode,
  InvalidNumericDraftMessage,
  WtProtocolError,
  parseNumericDraft,
  type EngineValue,
  type FieldDraft,
} from '@welltaut/core';

import { formatDisplayValue } from './format-display-value';
import { OBSERVE_EDIT_RESET } from './services/edit-reset';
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
  const buffer = linkedSignal<string | null>(() => {
    engine();
    service[OBSERVE_EDIT_RESET](readPath());
    return null;
  });
  const draft = computed(() => slice().draft);
  const text = computed(() => {
    const raw = draft()?.text ?? buffer();
    if (raw !== null && raw !== undefined) return raw;
    const value = slice().value;
    return options.format ? options.format(value) : formatDisplayValue(value);
  });

  const reject = (fieldPath: string, raw: string): void => {
    buffer.set(null);
    service.setDraft(fieldPath, {
      ...(options.issue?.() ?? { message: InvalidNumericDraftMessage }),
      text: raw,
    });
  };

  return {
    text,
    draft,
    input(raw: string): void {
      const fieldPath = readPath();
      const activeEngine = service.getEngine();
      const exact = activeEngine?.isDecimalInput(fieldPath) ?? false;
      const decimal = exact ? activeEngine?.getDecimalOptions() : undefined;
      const parsed = parseNumericDraft(raw, {
        exact,
        integer: options.integer?.() ?? false,
        ...(decimal ? { decimal } : {}),
        ...(options.normalize ? { normalize: options.normalize } : {}),
      });
      if (parsed.kind !== 'value' && parsed.kind !== 'empty') {
        reject(fieldPath, raw);
        return;
      }

      if (!Object.is(parsed.value, slice().value)) {
        try {
          if (options.commit) options.commit(parsed.value);
          else service.setValue(fieldPath, parsed.value);
        } catch (error) {
          if (!(error instanceof WtProtocolError) || error.code !== ErrorCode.InvalidCommand) throw error;
          reject(fieldPath, raw);
          return;
        }
      }
      service.setDraft(fieldPath, undefined);
      buffer.set(Object.is(parsed.value, slice().value) ? raw : null);
    },
    blur(): void {
      buffer.set(null);
    },
  };
}
