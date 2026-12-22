import type { EngineValue } from '@welltaut/core';
import type { OutputHTMLAttributes } from 'react';

import { formatDisplayValue } from './format-display-value';
import { FieldError, FieldHint, FieldLabel, fieldStyle, inputStyle } from './wt-field-parts';

export interface WtComputedFieldProps {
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
  path: string;
  rest?: Omit<OutputHTMLAttributes<HTMLOutputElement>, 'id'>;
}

export function WtComputedField({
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
  path,
  rest,
}: WtComputedFieldProps) {
  const { style: restStyle, ...otherRest } = rest ?? {};
  const mergedStyle = {
    ...inputStyle,
    backgroundColor: 'var(--wt-color-surface-hover, ButtonFace)',
    ...restStyle,
  };
  return (
    <div style={fieldStyle}>
      {label ? (
        <label htmlFor={id}>
          <FieldLabel label={label} required={required} />
        </label>
      ) : null}
      <output
        id={id}
        data-wt-computed={path}
        aria-invalid={hasError}
        aria-describedby={describedBy}
        {...otherRest}
        style={mergedStyle}
      >
        {formatDisplayValue(value)}
      </output>
      {hasError && error ? (
        <FieldError id={errorId} message={error} />
      ) : hint && hintId ? (
        <FieldHint id={hintId} message={hint} />
      ) : null}
    </div>
  );
}
