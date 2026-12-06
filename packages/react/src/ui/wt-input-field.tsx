import { parseNumericDraft, type EngineValue, type NumericDraftOptions } from '@welltaut/core';
import { useCallback, useState, type FocusEventHandler, type InputHTMLAttributes } from 'react';

import { FieldError, FieldHint, FieldLabel, fieldStyle, inputStyle } from './wt-field-parts';

export interface WtInputFieldProps {
  id: string;
  errorId: string;
  hintId?: string | undefined;
  describedBy?: string | undefined;
  label?: string | undefined;
  hint?: string | undefined;
  type: string;
  required: boolean;
  hasError: boolean;
  error: string | undefined;
  value: EngineValue | undefined;
  onValueChange: (value: EngineValue) => void;
  rawDraft: string | null;
  draftOptions?: NumericDraftOptions;
  draftPath?: string;
  showIncompleteDraftError?: boolean;
  onRawDraftChange: (draft: string | null) => void;
  onDraftError?: (error: string | undefined) => void;
  onInteract: () => void;
  onBlur?: FocusEventHandler<HTMLInputElement> | undefined;
  rest: InputHTMLAttributes<HTMLInputElement>;
}

/** Text, email, date and number input renderer. Number values keep the user's raw draft. */
export function WtInputField({
  id,
  errorId,
  hintId,
  describedBy,
  label,
  hint,
  type,
  required,
  hasError,
  error,
  value,
  onValueChange,
  rawDraft,
  draftOptions,
  draftPath,
  showIncompleteDraftError,
  onRawDraftChange,
  onDraftError,
  onInteract,
  onBlur,
  rest,
}: WtInputFieldProps) {
  const clearDraftOnDetach = useCallback(
    (wrapper: HTMLDivElement | null) => {
      if (!wrapper) onDraftError?.(undefined);
    },
    [onDraftError],
  );
  const parsed =
    draftOptions && rawDraft !== null ? parseNumericDraft(rawDraft, draftOptions) : null;
  const [blurredDraft, setBlurredDraft] = useState<string | null>(null);
  const hasDraftError = parsed?.kind === 'incomplete' || parsed?.kind === 'invalid';
  const hideIncomplete =
    parsed?.kind === 'incomplete' && !showIncompleteDraftError && blurredDraft !== rawDraft;
  const activeError = hideIncomplete
    ? undefined
    : (error ?? (hasDraftError ? 'Enter a valid number' : undefined));
  const invalid = !hideIncomplete && (hasDraftError || hasError);
  let displayValue: string;
  if (draftOptions && rawDraft !== null) {
    displayValue = rawDraft;
  } else if (type === 'number' && rawDraft !== null) {
    if (rawDraft.trim() === '') {
      displayValue = rawDraft;
    } else {
      const draftParsed = Number(rawDraft);
      if (!Number.isFinite(draftParsed)) {
        // Keep partial/non-finite draft visible while typing without dispatching invalid data.
        displayValue = rawDraft;
      } else if (typeof value === 'number' && Object.is(draftParsed, value)) {
        displayValue = rawDraft;
      } else if (typeof value === 'number' && draftParsed === value) {
        displayValue = rawDraft;
      } else {
        displayValue = value === null || value === undefined ? '' : String(value);
      }
    }
  } else {
    displayValue = value === null || value === undefined ? '' : String(value);
  }

  const { onInput, style: restStyle, ...otherRest } = rest;
  const mergedStyle = restStyle ? { ...inputStyle, ...restStyle } : inputStyle;

  return (
    <div style={fieldStyle} ref={type === 'number' ? clearDraftOnDetach : undefined}>
      {label ? (
        <label htmlFor={id}>
          <FieldLabel label={label} required={required} />
        </label>
      ) : null}
      <input
        id={id}
        type={draftOptions ? 'text' : type}
        inputMode={draftOptions ? (draftOptions.integer ? 'numeric' : 'decimal') : undefined}
        autoComplete={draftOptions ? 'off' : undefined}
        spellCheck={draftOptions ? false : undefined}
        data-wt-numeric-draft={draftOptions ? draftPath : undefined}
        onInput={(event) => {
          if (!draftOptions && type === 'number' && event.currentTarget.validity.badInput) {
            onDraftError?.('Enter a valid number');
          }
          onInput?.(event);
        }}
        value={displayValue}
        onBlur={(event) => {
          onInteract();
          setBlurredDraft(rawDraft);
          if (type === 'number' && !hasDraftError) {
            onRawDraftChange(null);
          }
          onBlur?.(event);
        }}
        onChange={(event) => {
          onInteract();
          const raw = event.target.value;
          if (draftOptions) {
            const draft = parseNumericDraft(raw, draftOptions);
            setBlurredDraft(null);
            onRawDraftChange(raw);
            if (draft.kind === 'value' || draft.kind === 'empty') {
              onValueChange(draft.value);
              onDraftError?.(undefined);
            } else {
              onDraftError?.('Enter a valid number');
            }
            return;
          }
          if (type === 'number') {
            if (event.target.validity?.badInput) {
              onDraftError?.('Enter a valid number');
              // Preserve incomplete browser-native numeric input (e.g. "-" or "5e") mid-typing.
              onRawDraftChange(raw);
              return;
            }
            if (raw.trim() === '') {
              onRawDraftChange('');
              onValueChange(null);
              onDraftError?.(undefined);
              return;
            }
            const parsed = Number(raw);
            onRawDraftChange(raw);
            if (Number.isFinite(parsed)) {
              onValueChange(parsed);
              onDraftError?.(undefined);
            } else {
              onDraftError?.('Enter a valid number');
            }
          } else {
            onValueChange(raw);
          }
        }}
        required={required}
        aria-required={required}
        aria-invalid={invalid}
        aria-describedby={invalid ? errorId : hasError ? hintId : describedBy}
        {...otherRest}
        style={mergedStyle}
      />
      {invalid && activeError ? (
        <FieldError id={errorId} message={activeError} />
      ) : hint && hintId ? (
        <FieldHint id={hintId} message={hint} />
      ) : null}
    </div>
  );
}
