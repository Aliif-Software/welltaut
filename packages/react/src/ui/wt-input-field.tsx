import {
  ErrorCode,
  InvalidNumericDraftMessage,
  WtProtocolError,
  type FieldDraft,
  parseNumericDraft,
  type EngineValue,
  type NumericDraftOptions,
} from '@welltaut/core';
import { canClearNumericEdit, createNumericTransfer, parseNumericEdit } from '@welltaut/internal-focus';
import { useState, type FocusEventHandler, type InputHTMLAttributes } from 'react';

import { formatDisplayValue } from './format-display-value';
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
  draft?: FieldDraft | undefined;
  draftCanonical?: boolean | undefined;
  draftOptions?: NumericDraftOptions;
  draftPath?: string;
  showIncompleteDraftError?: boolean;
  gateErrors?: boolean;
  onRawDraftChange: (draft: string | null, parsedValue?: string | number | null) => void;
  onDraftChange?: (draft: FieldDraft | undefined) => void;
  onDraftCanonicalChange?: (canonical: boolean) => void;
  onInteract: () => void;
  onBlur?: FocusEventHandler<HTMLInputElement> | undefined;
  controlRef?: ((element: HTMLElement | null) => void) | undefined;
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
  draft,
  draftCanonical,
  draftOptions,
  draftPath,
  showIncompleteDraftError,
  gateErrors = false,
  onRawDraftChange,
  onDraftChange,
  onDraftCanonicalChange,
  onInteract,
  onBlur,
  controlRef,
  rest,
}: WtInputFieldProps) {
  const [blurredDraft, setBlurredDraft] = useState<{
    readonly path: string | undefined;
    readonly text: string;
  } | null>(null);
  const activeBlurredDraft =
    blurredDraft && draft !== undefined && blurredDraft.path === draftPath ? blurredDraft : null;
  if (blurredDraft && !activeBlurredDraft) {
    setBlurredDraft(null);
  }
  const numeric = type === 'number';
  const [canonicalState, setCanonicalState] = useState<{
    readonly path: string | undefined;
    readonly value: boolean;
  } | null>(null);
  const canonical = draft
    ? Boolean(draftCanonical)
    : canonicalState && canonicalState.path === draftPath
      ? canonicalState.value
      : false;
  const mode = draft || rawDraft !== null ? canonical : undefined;
  const { normalize: _normalize, ...canonicalOptions } = draftOptions ?? {};
  const parsed = numeric && draft ? parseNumericDraft(draft.text, mode ? canonicalOptions : draftOptions) : null;
  const hideIncomplete =
    numeric &&
    draft &&
    parsed?.kind === 'incomplete' &&
    !showIncompleteDraftError &&
    activeBlurredDraft?.text !== draft.text;
  const showDraftError = draft !== undefined && !hideIncomplete && !gateErrors;
  const activeError = hideIncomplete ? undefined : hasError ? error : showDraftError ? draft?.message : undefined;
  const invalid = !hideIncomplete && (hasError || showDraftError);
  const displayValue = draft?.text ?? rawDraft ?? formatDisplayValue(value);

  const [transfer] = useState(createNumericTransfer);
  const { style: restStyle, onPaste, onDrop, ...otherRest } = rest;
  const mergedStyle = restStyle ? { ...inputStyle, ...restStyle } : inputStyle;

  return (
    <div style={fieldStyle}>
      {label ? (
        <label htmlFor={id}>
          <FieldLabel label={label} required={required} />
        </label>
      ) : null}
      <input
        ref={controlRef}
        id={id}
        type={numeric ? 'text' : type}
        inputMode={numeric ? (draftOptions?.integer ? 'numeric' : 'decimal') : undefined}
        autoComplete={numeric ? 'off' : undefined}
        spellCheck={numeric ? false : undefined}
        data-wt-numeric-draft={numeric ? draftPath : undefined}
        value={displayValue}
        onPaste={(event) => {
          onPaste?.(event);
          if (numeric) transfer.capture(event.nativeEvent, event.currentTarget);
        }}
        onDrop={(event) => {
          onDrop?.(event);
          if (numeric) transfer.capture(event.nativeEvent, event.currentTarget);
        }}
        onBlur={(event) => {
          transfer.clear();
          onInteract();
          setBlurredDraft(draft ? { path: draftPath, text: draft.text } : null);
          if (numeric && rawDraft !== null && canClearNumericEdit(formatDisplayValue(value), draftOptions?.normalize)) {
            onRawDraftChange(null);
          }
          onBlur?.(event);
        }}
        onChange={(event) => {
          onInteract();
          if (!numeric) {
            onValueChange(event.target.value);
            return;
          }
          const { raw, inserted } = transfer.read(event.target.value, event.nativeEvent as InputEvent | undefined);
          const { parsed: next, canonical } = parseNumericEdit(raw, displayValue, value, mode, draftOptions, inserted);
          setCanonicalState({ path: draftPath, value: canonical });
          setBlurredDraft(null);
          if (next.kind === 'value' || next.kind === 'empty') {
            try {
              onValueChange(next.value);
              onDraftCanonicalChange?.(false);
              onDraftChange?.(undefined);
              onRawDraftChange(raw, next.value);
              return;
            } catch (error) {
              if (!(error instanceof WtProtocolError) || error.code !== ErrorCode.InvalidCommand) throw error;
            }
          }
          onRawDraftChange(null);
          onDraftCanonicalChange?.(canonical);
          onDraftChange?.({ text: raw, message: InvalidNumericDraftMessage });
        }}
        required={required}
        aria-required={required}
        aria-invalid={invalid}
        aria-describedby={invalid && activeError ? errorId : hint ? hintId : hideIncomplete ? undefined : describedBy}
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
