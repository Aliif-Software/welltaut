import type { FocusEventHandler, InputHTMLAttributes } from 'react';

import { FieldHint, RequiredMark, fieldStyle } from './wt-field-parts';

export interface WtCheckboxFieldProps {
  id: string;
  errorId: string;
  hintId?: string | undefined;
  describedBy?: string | undefined;
  label: string;
  hint?: string | undefined;
  required: boolean;
  hasError: boolean;
  error: string | undefined;
  checked: boolean;
  onValueChange: (value: boolean) => void;
  onInteract: () => void;
  onBlur?: FocusEventHandler<HTMLInputElement> | undefined;
  controlRef?: ((element: HTMLElement | null) => void) | undefined;
  rest: InputHTMLAttributes<HTMLInputElement>;
}

export function WtCheckboxField({
  id,
  errorId,
  hintId,
  describedBy,
  label,
  hint,
  required,
  hasError,
  error,
  checked,
  onValueChange,
  onInteract,
  onBlur,
  controlRef,
  rest,
}: WtCheckboxFieldProps) {
  return (
    <div style={fieldStyle}>
      <label
        htmlFor={id}
        style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 8 }}
      >
        <input
          ref={controlRef}
          id={id}
          type="checkbox"
          checked={checked}
          onChange={(event) => {
            onInteract();
            onValueChange(event.target.checked);
          }}
          onBlur={(event) => {
            onInteract();
            onBlur?.(event);
          }}
          required={required}
          aria-required={required}
          aria-invalid={hasError}
          aria-describedby={describedBy}
          {...rest}
        />
        <span>
          {label}
          {required ? <RequiredMark /> : null}
        </span>
      </label>
      {hasError && error ? (
        <span
          id={errorId}
          role="alert"
          style={{ color: 'var(--wt-color-danger, currentColor)', fontSize: 12 }}
        >
          {error}
        </span>
      ) : hint && hintId ? (
        <FieldHint id={hintId} message={hint} />
      ) : null}
    </div>
  );
}
