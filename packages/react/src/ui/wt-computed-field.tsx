import type { EngineValue } from '@welltaut/core';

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
}: WtComputedFieldProps) {
  return (
    <div style={fieldStyle}>
      <FieldLabel label={label} required={required} />
      <output
        id={id}
        data-wt-computed={path}
        aria-invalid={hasError}
        aria-describedby={describedBy}
        style={{ ...inputStyle, backgroundColor: 'var(--wt-color-surface-hover, ButtonFace)' }}
      >
        {value === null || value === undefined ? '' : String(value)}
      </output>
      {hasError && error ? (
        <FieldError id={errorId} message={error} />
      ) : hint && hintId ? (
        <FieldHint id={hintId} message={hint} />
      ) : null}
    </div>
  );
}
