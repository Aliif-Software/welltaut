import type { EngineValue } from '@welltaut/core';
import { useCallback, type FocusEventHandler, type InputHTMLAttributes } from 'react';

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
  onRawDraftChange,
  onDraftError,
  onInteract,
  onBlur,
  rest,
}: WtInputFieldProps) {
  const clearDraftOnDetach = useCallback(
    (input: HTMLInputElement | null) => {
      if (!input) onDraftError?.(undefined);
    },
    [onDraftError],
  );
  let displayValue: string;
  if (type === 'number' && rawDraft !== null) {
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
    <div style={fieldStyle}>
      {label ? (
        <label htmlFor={id}>
          <FieldLabel label={label} required={required} />
        </label>
      ) : null}
      <input
        id={id}
        type={type}
        value={displayValue}
        ref={type === 'number' ? clearDraftOnDetach : undefined}
        onInput={(event) => {
          if (type === 'number' && event.currentTarget.validity.badInput) {
            onDraftError?.('Enter a valid number');
          }
          onInput?.(event);
        }}
        onBlur={(event) => {
          onInteract();
          if (type === 'number') {
            onRawDraftChange(null);
          }
          onBlur?.(event);
        }}
        onChange={(event) => {
          onInteract();
          const raw = event.target.value;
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
        aria-invalid={hasError}
        aria-describedby={describedBy}
        {...otherRest}
        style={mergedStyle}
      />
      {hasError && error ? (
        <FieldError id={errorId} message={error} />
      ) : hint && hintId ? (
        <FieldHint id={hintId} message={hint} />
      ) : null}
    </div>
  );
}
