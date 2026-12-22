import type { EngineValue } from '@welltaut/core';
import type { FocusEventHandler, TextareaHTMLAttributes } from 'react';

import { formatDisplayValue } from './format-display-value';
import { FieldError, FieldHint, FieldLabel, fieldStyle, inputStyle } from './wt-field-parts';

export interface WtTextareaFieldProps {
  id: string;
  errorId: string;
  hintId?: string | undefined;
  describedBy?: string | undefined;
  label?: string | undefined;
  hint?: string | undefined;
  required: boolean;
  hasError: boolean;
  error: string | undefined;
  value: EngineValue | undefined;
  rows?: number | undefined;
  disabled?: boolean | undefined;
  readOnly?: boolean | undefined;
  onValueChange: (value: EngineValue) => void;
  onInteract: () => void;
  onBlur?: FocusEventHandler<HTMLElement> | undefined;
  controlRef?: ((element: HTMLElement | null) => void) | undefined;
  rest?: Omit<
    TextareaHTMLAttributes<HTMLTextAreaElement>,
    'id' | 'value' | 'onChange' | 'onBlur' | 'rows' | 'disabled' | 'readOnly' | 'required'
  >;
}

export function WtTextareaField({
  id,
  errorId,
  hintId,
  describedBy,
  label,
  hint,
  required,
  hasError,
  error,
  value,
  rows,
  disabled,
  readOnly,
  onValueChange,
  onInteract,
  onBlur,
  controlRef,
  rest,
}: WtTextareaFieldProps) {
  const { style: restStyle, ...otherRest } = rest ?? {};
  const mergedStyle = restStyle ? { ...inputStyle, ...restStyle } : inputStyle;
  return (
    <div style={fieldStyle}>
      {label ? (
        <label htmlFor={id}>
          <FieldLabel label={label} required={required} />
        </label>
      ) : null}
      <textarea
        ref={controlRef}
        id={id}
        value={formatDisplayValue(value)}
        onChange={(event) => {
          onInteract();
          onValueChange(event.target.value);
        }}
        onBlur={(event) => {
          onInteract();
          onBlur?.(event);
        }}
        aria-invalid={hasError}
        aria-describedby={describedBy}
        rows={rows}
        disabled={disabled}
        readOnly={readOnly}
        required={required}
        aria-required={required}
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
