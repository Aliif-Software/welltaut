import {
  InvalidNumericDraftMessage,
  parseNumericDraft,
  type EngineValue,
  type NumericDraftOptions,
} from '@welltaut/core';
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
  draftResetRevision?: number;
  nativeDraftInvalid?: boolean;
  draftErrorMessage?: string;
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
  draftResetRevision,
  nativeDraftInvalid,
  draftErrorMessage = InvalidNumericDraftMessage,
  draftOptions,
  draftPath,
  showIncompleteDraftError,
  onRawDraftChange,
  onDraftError,
  onInteract,
  onBlur,
  rest,
}: WtInputFieldProps) {
  const attachDraftControl = useCallback(
    (wrapper: HTMLDivElement | null) => {
      if (!onDraftError) return;
      if (!wrapper) {
        onDraftError(undefined);
        return;
      }
      const input = wrapper.querySelector('input');
      if (!input) return;
      if (draftOptions) {
        const draft = parseNumericDraft(input.value, draftOptions);
        onDraftError(
          draft.kind === 'incomplete' || draft.kind === 'invalid' ? draftErrorMessage : undefined,
        );
      } else if (input.validity.badInput) {
        onDraftError(draftErrorMessage);
      }
    },
    [onDraftError, draftErrorMessage, draftOptions],
  );
  const updateNativeNumber = (input: HTMLInputElement): void => {
    const raw = input.value;
    const number = Number(raw);
    onInteract();
    if (input.validity?.badInput || !Number.isFinite(number)) {
      onRawDraftChange(raw);
      onDraftError?.(draftErrorMessage);
      return;
    }
    const empty = raw.trim() === '';
    onRawDraftChange(empty ? '' : raw);
    onValueChange(empty ? null : number);
    onDraftError?.(undefined);
  };
  const parsed =
    draftOptions && rawDraft !== null ? parseNumericDraft(rawDraft, draftOptions) : null;
  const [blurredDraft, setBlurredDraft] = useState<string | null>(null);
  const hasDraftError = parsed?.kind === 'incomplete' || parsed?.kind === 'invalid';
  const hideIncomplete =
    parsed?.kind === 'incomplete' && !showIncompleteDraftError && blurredDraft !== rawDraft;
  const activeError = hideIncomplete
    ? undefined
    : hasDraftError || nativeDraftInvalid
      ? draftErrorMessage
      : error;
  const invalid = !hideIncomplete && (hasDraftError || nativeDraftInvalid || hasError);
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
    <div style={fieldStyle} ref={type === 'number' ? attachDraftControl : undefined}>
      {label ? (
        <label htmlFor={id}>
          <FieldLabel label={label} required={required} />
        </label>
      ) : null}
      <input
        key={draftOptions ? undefined : draftResetRevision}
        id={id}
        type={draftOptions ? 'text' : type}
        inputMode={draftOptions ? (draftOptions.integer ? 'numeric' : 'decimal') : undefined}
        autoComplete={draftOptions ? 'off' : undefined}
        spellCheck={draftOptions ? false : undefined}
        data-wt-numeric-draft={draftOptions ? draftPath : undefined}
        onInput={(event) => {
          if (type === 'number' && !draftOptions) updateNativeNumber(event.currentTarget);
          onInput?.(event);
        }}
        value={displayValue}
        onBlur={(event) => {
          onInteract();
          setBlurredDraft(rawDraft);
          if (
            type === 'number' &&
            !hasDraftError &&
            !nativeDraftInvalid &&
            !event.currentTarget.validity.badInput
          ) {
            onRawDraftChange(null);
            onDraftError?.(undefined);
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
              onDraftError?.(draftErrorMessage);
            }
            return;
          }
          if (type === 'number') {
            // React also dispatches onChange for input events. The native onInput handler
            // already processed those, even when the reported value did not change.
            if (event.nativeEvent?.type !== 'input')
              updateNativeNumber(event.currentTarget ?? event.target);
          } else {
            onValueChange(raw);
          }
        }}
        required={required}
        aria-required={required}
        aria-invalid={invalid}
        aria-describedby={
          invalid && activeError
            ? errorId
            : hint
              ? hintId
              : hideIncomplete
                ? undefined
                : describedBy
        }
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
