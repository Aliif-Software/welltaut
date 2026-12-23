import type { EngineValue } from '@welltaut/core';
import type { FocusEventHandler, SelectHTMLAttributes } from 'react';

import { FieldError, FieldHint, FieldLabel, fieldStyle, inputStyle } from './wt-field-parts';
import type { WtSelectOption } from './wt-field.types';
import { decodeOptionValue, encodeOptionValue, hasOptionStringCollision } from './wt-option-encoding';

export interface WtSelectFieldProps {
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
  options?: WtSelectOption[] | undefined;
  disabled?: boolean | undefined;
  onValueChange: (value: EngineValue) => void;
  onInteract: () => void;
  onBlur?: FocusEventHandler<HTMLElement> | undefined;
  controlRef?: ((element: HTMLElement | null) => void) | undefined;
  rest?: Omit<
    SelectHTMLAttributes<HTMLSelectElement>,
    'id' | 'value' | 'onChange' | 'onBlur' | 'disabled' | 'required'
  >;
}

export function WtSelectField({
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
  options,
  disabled,
  onValueChange,
  onInteract,
  onBlur,
  controlRef,
  rest,
}: WtSelectFieldProps) {
  const useTypedEncoding = hasOptionStringCollision(options);
  const displayValue = encodeOptionValue(value, useTypedEncoding);
  const { style: restStyle, ...otherRest } = rest ?? {};
  const mergedStyle = restStyle ? { ...inputStyle, ...restStyle } : inputStyle;
  return (
    <div style={fieldStyle}>
      {label ? (
        <label htmlFor={id}>
          <FieldLabel label={label} required={required} />
        </label>
      ) : null}
      <select
        ref={controlRef}
        id={id}
        value={displayValue}
        onChange={(event) => {
          onInteract();
          onValueChange(decodeOptionValue(event.target.value, options, useTypedEncoding));
        }}
        onBlur={(event) => {
          onInteract();
          onBlur?.(event);
        }}
        aria-invalid={hasError}
        aria-describedby={describedBy}
        disabled={disabled}
        required={required}
        aria-required={required}
        {...otherRest}
        style={mergedStyle}
      >
        {(options ?? []).map((option, index) => {
          const encoded = encodeOptionValue(option.value, useTypedEncoding);
          return (
            <option key={`${index}:${encoded}`} value={encoded}>
              {option.label}
            </option>
          );
        })}
      </select>
      {hasError && error ? (
        <FieldError id={errorId} message={error} />
      ) : hint && hintId ? (
        <FieldHint id={hintId} message={hint} />
      ) : null}
    </div>
  );
}
