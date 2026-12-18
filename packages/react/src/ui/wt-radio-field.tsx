import type { EngineValue } from '@welltaut/core';
import type { FocusEventHandler, HTMLAttributes } from 'react';

import { FieldError, FieldHint, FieldLabel, fieldStyle } from './wt-field-parts';
import type { WtSelectOption } from './wt-field.types';
import {
  decodeOptionValue,
  encodeOptionValue,
  hasOptionStringCollision,
} from './wt-option-encoding';

export interface WtRadioFieldProps {
  id: string;
  errorId: string;
  hintId?: string | undefined;
  describedBy?: string | undefined;
  label?: string | undefined;
  hint?: string | undefined;
  name?: string | undefined;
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
  rest?: HTMLAttributes<HTMLDivElement> | undefined;
}

export function WtRadioField({
  id,
  errorId,
  hintId,
  describedBy,
  label,
  hint,
  name,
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
}: WtRadioFieldProps) {
  const useTypedEncoding = hasOptionStringCollision(options);
  const selectedEncoded = encodeOptionValue(value, useTypedEncoding);
  const groupName = name ?? id;
  const labelId = label ? `${id}-label` : undefined;

  return (
    <div style={fieldStyle}>
      {label ? (
        <span id={labelId}>
          <FieldLabel label={label} required={required} />
        </span>
      ) : null}
      <div
        id={id}
        role="radiogroup"
        aria-labelledby={labelId}
        aria-invalid={hasError}
        aria-describedby={describedBy}
        aria-required={required}
        {...rest}
      >
        {(options ?? []).map((option, index) => {
          const encoded = encodeOptionValue(option.value, useTypedEncoding);
          const optionId = `${id}-opt-${index}`;
          const isChecked = value !== null && value !== undefined && Object.is(value, option.value);
          return (
            <label key={`${typeof option.value}:${String(option.value)}`} htmlFor={optionId}>
              <input
                ref={index === 0 ? controlRef : undefined}
                id={optionId}
                type="radio"
                name={groupName}
                value={encoded}
                checked={isChecked || (selectedEncoded !== '' && selectedEncoded === encoded)}
                disabled={disabled}
                required={required}
                onChange={(event) => {
                  onInteract();
                  onValueChange(decodeOptionValue(event.target.value, options, useTypedEncoding));
                }}
                onBlur={(event) => {
                  onInteract();
                  onBlur?.(event);
                }}
              />
              <span>{option.label}</span>
            </label>
          );
        })}
      </div>
      {hasError && error ? (
        <FieldError id={errorId} message={error} />
      ) : hint && hintId ? (
        <FieldHint id={hintId} message={hint} />
      ) : null}
    </div>
  );
}
