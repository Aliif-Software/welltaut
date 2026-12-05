import type { EngineValue } from '@welltaut/core';
import type { FocusEventHandler, InputHTMLAttributes } from 'react';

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
  onInteract,
  onBlur,
  rest,
}: WtInputFieldProps) {
  let displayValue: string;
  if (type === 'number' && rawDraft !== null) {
    if (rawDraft === '' && (value === '' || value === null || value === undefined)) {
      displayValue = '';
    } else if (rawDraft !== '' && typeof value === 'number' && Number(rawDraft) === value) {
      displayValue = rawDraft;
    } else {
      displayValue = value === null || value === undefined ? '' : String(value);
    }
  } else {
    displayValue = value === null || value === undefined ? '' : String(value);
  }

  return (
    <div style={fieldStyle}>
      {label ? (
        <label htmlFor={id}>
          <FieldLabel label={label} required={required} />
        </label>
      ) : null}
      <input
        id={id}
        style={inputStyle}
        type={type}
        value={displayValue}
        onBlur={(event) => {
          onInteract();
          onBlur?.(event);
        }}
        onChange={(event) => {
          onInteract();
          const raw = event.target.value;
          if (type === 'number') {
            if (raw === '') {
              onRawDraftChange('');
              onValueChange(null);
              return;
            }
            const parsed = Number(raw);
            onRawDraftChange(raw);
            onValueChange(Number.isNaN(parsed) ? raw : parsed);
          } else {
            onValueChange(raw);
          }
        }}
        required={required}
        aria-required={required}
        aria-invalid={hasError}
        aria-describedby={describedBy}
        {...rest}
      />
      {hasError && error ? (
        <FieldError id={errorId} message={error} />
      ) : hint && hintId ? (
        <FieldHint id={hintId} message={hint} />
      ) : null}
    </div>
  );
}
