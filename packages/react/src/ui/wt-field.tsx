import {
  canonicalDecimal,
  DecimalError,
  parseNumericDraft,
  type NumericDraftOptions,
} from '@welltaut/core';
import { InvalidNumericDraftMessage, ValidationRuleName, type WtEngine } from '@welltaut/core';
import {
  useCallback,
  useId,
  useMemo,
  useState,
  useSyncExternalStore,
  type ComponentType,
} from 'react';

import { useWtEngineSubscription, type UseWtEngineResult } from '../use-wt-engine';
import { useWtField, type UseWtFieldResult } from '../use-wt-field';
import { WtCheckboxField } from './wt-checkbox-field';
import { WtComputedField } from './wt-computed-field';
import type { WtFieldProps, WtFieldType, WtSelectOption } from './wt-field.types';
import {
  useWtEngineContext,
  useWtFormContext,
  useWtFormSubmitted,
  useWtTextResolver,
  type WtCustomFieldRendererProps,
} from './wt-form';
import { WtInputField } from './wt-input-field';
import { WtRadioField } from './wt-radio-field';
import { WtSelectField } from './wt-select-field';
import { WtTextareaField } from './wt-textarea-field';

export type { WtFieldProps, WtFieldType, WtSelectOption } from './wt-field.types';

interface WtCustomFieldBridgeProps extends Omit<WtCustomFieldRendererProps, 'engine'> {
  CustomRenderer: ComponentType<WtCustomFieldRendererProps>;
}

interface WtSubscribedCustomFieldProps extends WtCustomFieldBridgeProps {
  readonly lifecycle: UseWtEngineResult;
}

function WtSubscribedCustomField({
  CustomRenderer,
  lifecycle,
  ...props
}: WtSubscribedCustomFieldProps) {
  const subscribedEngine = useWtEngineSubscription(lifecycle);
  return <CustomRenderer {...props} engine={subscribedEngine} />;
}

/** Isolates whole-engine subscription strictly to custom renderers inside <WtForm>. */
function WtCustomFieldBridge({ CustomRenderer, ...props }: WtCustomFieldBridgeProps) {
  const formCtx = useWtFormContext();
  if (!formCtx) {
    throw new Error(
      `WtField custom renderer at "${props.path}" requires either an engine prop or an enclosing <WtForm>.`,
    );
  }
  return (
    <WtSubscribedCustomField
      {...props}
      CustomRenderer={CustomRenderer}
      lifecycle={formCtx.engine}
    />
  );
}

const cachedRulePaths = new WeakMap<
  WtEngine,
  { readonly rev: number; readonly paths: Set<string> }
>();

function enginePathHasRule(engine: WtEngine, path: string): boolean {
  if (!engine.isCompiled()) return false;
  const rev = engine.getSchemaRevision();
  let entry = cachedRulePaths.get(engine);
  if (!entry || entry.rev !== rev) {
    const paths = new Set<string>();
    for (const [key, field] of Object.entries(engine.getSchema())) {
      if (field.rule !== undefined) paths.add(key);
    }
    entry = { rev, paths };
    cachedRulePaths.set(engine, entry);
  }
  return entry.paths.has(path);
}

function normalizeUiOptions(
  options: Array<{ label: string; value: string | number | boolean }> | undefined,
): WtSelectOption[] | undefined {
  if (!options) return undefined;
  return options.map((option) => ({
    label: option.label,
    value: option.value,
  }));
}

/**
 * Controlled field bound to a WellTaut engine path. Resolves engine, field type, required state,
 * optional localized text, and pluggable renderers, then delegates to a focused input renderer.
 */
export function WtField({
  engine: engineProp,
  path,
  label: labelProp,
  hint: hintProp,
  type: typeProp,
  options: optionsProp,
  rows,
  textResolver: textResolverProp,
  showErrorsOnTouchOnly = false,
  renderer,
  id,
  onBlur,
  ...rest
}: WtFieldProps) {
  const engineCtx = useWtEngineContext();
  const contextTextResolver = useWtTextResolver();
  const submitted = useWtFormSubmitted();
  const textResolver = textResolverProp ?? contextTextResolver;
  const rawEngine = engineProp ? engineProp.engine : engineCtx?.engine;
  const validation = engineProp ? engineProp.validation : engineCtx?.validation;
  const resolveUiField = engineProp ? engineProp.resolveUiField : engineCtx?.resolveUiField;
  if (!rawEngine || !resolveUiField) {
    throw new Error(
      `WtField at "${path}" requires either an engine prop or an enclosing <WtForm>.`,
    );
  }

  const uiField = resolveUiField(path);
  const hasRule =
    uiField !== undefined ? Boolean(uiField.rule) : enginePathHasRule(rawEngine, path);
  const decimalInput = rawEngine.isDecimalInput(path);
  const resolvedType =
    typeProp ?? (uiField?.type as WtFieldType | undefined) ?? (decimalInput ? 'number' : 'text');
  const type: WtFieldType | (string & {}) = hasRule ? 'computed' : resolvedType;
  const label =
    labelProp ??
    (uiField && textResolver?.label ? textResolver.label(path, uiField) : undefined) ??
    uiField?.ui?.label;
  const hint =
    hintProp ??
    (uiField && textResolver?.hint ? textResolver.hint(path, uiField) : undefined) ??
    uiField?.ui?.hint;
  const placeholder = rest.placeholder ?? uiField?.ui?.placeholder;
  const rawOptions = optionsProp ?? normalizeUiOptions(uiField?.ui?.options);
  const options = rawOptions?.map((option) => ({
    ...option,
    label: textResolver?.option?.(option.value, option.label, path) ?? option.label,
  }));
  const isRequired =
    uiField?.validations?.some((v) => {
      const ruleName = v.rule.trim();
      if (type === 'checkbox') {
        return ruleName === ValidationRuleName.RequiredTrue;
      }
      return (
        ruleName === ValidationRuleName.Required || ruleName === ValidationRuleName.RequiredTrue
      );
    }) ?? false;

  const field = useWtField(rawEngine, path, validation);
  const onDraftError = useCallback(
    (error: string | undefined) => validation?.setDraftError(path, error),
    [validation, path],
  );
  const exact = type === 'number' && decimalInput;
  const normalize = textResolver?.numericInput;
  const integer = type === 'number' && uiField?.ui?.integer === true;
  const draftOptions = useMemo<NumericDraftOptions | undefined>(
    () =>
      exact || integer
        ? {
            exact,
            integer,
            ...(exact ? { decimal: rawEngine.getDecimalOptions() } : {}),
            ...(uiField && normalize
              ? { normalize: (text) => normalize(text, path, uiField) }
              : {}),
          }
        : undefined,
    [exact, integer, rawEngine, uiField, normalize, path],
  );
  const subscribeToDraftReset = useCallback(
    (listener: () => void) =>
      type === 'number' || (type === 'text' && !typeProp && !uiField)
        ? (validation?.subscribeToValidationStatus(listener) ?? (() => {}))
        : () => {},
    [type, typeProp, uiField, validation],
  );
  const getDraftResetRevision = useCallback(
    () => validation?.getDraftResetRevision(path) ?? 0,
    [validation, path],
  );
  const draftResetRevision = useSyncExternalStore(
    subscribeToDraftReset,
    getDraftResetRevision,
    getDraftResetRevision,
  );
  const generatedId = useId();
  const [localState, setLocalState] = useState<{
    readonly path: string;
    readonly engine: WtEngine;
    readonly draftResetRevision: number;
    readonly nativeInputRevision: number;
    readonly visible: boolean;
    readonly value: typeof field.value;
    readonly interacted: boolean;
    readonly rawDraft: string | null;
  }>({
    path,
    engine: rawEngine,
    draftResetRevision,
    nativeInputRevision: 0,
    visible: field.visible,
    value: field.value,
    interacted: false,
    rawDraft: null,
  });

  let interacted = localState.interacted;
  let rawDraft = localState.rawDraft;
  let nativeInputRevision = localState.nativeInputRevision;
  if (
    localState.path !== path ||
    localState.engine !== rawEngine ||
    localState.draftResetRevision !== draftResetRevision ||
    localState.visible !== field.visible
  ) {
    interacted = false;
    rawDraft = null;
    nativeInputRevision += 1;
    setLocalState({
      path,
      engine: rawEngine,
      draftResetRevision,
      nativeInputRevision,
      visible: field.visible,
      value: field.value,
      interacted: false,
      rawDraft: null,
    });
  } else if (!Object.is(localState.value, field.value)) {
    const parsed =
      draftOptions && rawDraft !== null ? parseNumericDraft(rawDraft, draftOptions) : undefined;
    const draftMatchesNextValue =
      parsed?.kind === 'value'
        ? parsed.value === field.value
        : !draftOptions &&
          rawDraft !== null &&
          type === 'number' &&
          ((rawDraft === '' && (field.value === null || field.value === undefined)) ||
            (rawDraft.trim() !== '' &&
              typeof field.value === 'number' &&
              Number.isFinite(Number(rawDraft)) &&
              Number(rawDraft) === field.value));
    const nextDraft = draftMatchesNextValue ? rawDraft : null;
    rawDraft = nextDraft;
    setLocalState({
      path,
      engine: rawEngine,
      draftResetRevision,
      nativeInputRevision,
      visible: field.visible,
      value: field.value,
      interacted,
      rawDraft: nextDraft,
    });
  }

  const setInteracted = (next: boolean) => {
    setLocalState((prev) => (prev.interacted === next ? prev : { ...prev, interacted: next }));
  };
  const setRawDraft = (next: string | null) => {
    setLocalState((prev) => (prev.rawDraft === next ? prev : { ...prev, rawDraft: next }));
  };

  if (!field.visible) return null;

  const resolvedError =
    field.error && uiField && textResolver?.error
      ? (textResolver.error(field.error, path, uiField) ?? field.error)
      : field.error;

  const CustomRenderer =
    renderer ??
    (uiField?.ui?.component ? engineCtx?.renderers?.[uiField.ui.component] : undefined) ??
    engineCtx?.renderers?.[type];

  if (CustomRenderer) {
    const resolvedField: UseWtFieldResult =
      resolvedError === field.error
        ? field
        : (Object.defineProperties(
            {
              value: field.value,
              setValue: field.setValue,
              visible: field.visible,
              validation: field.validation,
              error: resolvedError,
              ...(field.evaluationError ? { evaluationError: field.evaluationError } : {}),
              getExplanation: field.getExplanation,
            },
            {
              explanation: {
                enumerable: true,
                get() {
                  return field.explanation;
                },
              },
            },
          ) as UseWtFieldResult);
    const customProps = {
      path,
      field: resolvedField,
      ...(uiField ? { uiField } : {}),
      ...(label !== undefined ? { label } : {}),
      ...(hint !== undefined ? { hint } : {}),
      type,
      ...(options ? { options } : {}),
      ...(rest.disabled !== undefined ? { disabled: rest.disabled } : {}),
      ...(rest.readOnly !== undefined ? { readOnly: rest.readOnly } : {}),
    };
    if (engineProp) {
      return <CustomRenderer {...customProps} engine={engineProp} />;
    }
    return <WtCustomFieldBridge {...customProps} CustomRenderer={CustomRenderer} />;
  }

  const safeId = path.replace(/[^a-zA-Z0-9_-]/g, '_');
  const inputId = id ?? `${generatedId}-wt-field-${safeId}`;
  const errorId = `${inputId}-error`;
  const hintId = `${inputId}-hint`;
  const shouldGateErrors = showErrorsOnTouchOnly && !interacted && !submitted;
  const hasError = !!resolvedError && !shouldGateErrors;
  const describedBy = hasError ? errorId : hint ? hintId : undefined;
  const onInteract = () => setInteracted(true);

  const common = {
    id: inputId,
    errorId,
    hintId,
    describedBy,
    label,
    hint,
    required: rest.required ?? isRequired,
    hasError,
    error: resolvedError,
  };

  const mergedRest = placeholder !== undefined ? { ...rest, placeholder } : rest;

  if (type === 'checkbox') {
    return (
      <WtCheckboxField
        {...common}
        label={label ?? path}
        checked={Boolean(field.value)}
        onValueChange={field.setValue}
        onInteract={onInteract}
        onBlur={onBlur}
        rest={mergedRest}
      />
    );
  }

  if (type === 'computed') {
    const {
      disabled: _disabled,
      readOnly: _readOnly,
      required: _required,
      placeholder: _placeholder,
      ...outputRest
    } = mergedRest;
    return (
      <WtComputedField
        {...common}
        value={field.value}
        path={path}
        rest={outputRest as unknown as NonNullable<Parameters<typeof WtComputedField>[0]['rest']>}
      />
    );
  }

  if (type === 'textarea') {
    const { disabled, readOnly, required: _required, ...textareaRest } = mergedRest;
    return (
      <WtTextareaField
        {...common}
        value={field.value}
        rows={rows}
        disabled={disabled}
        readOnly={readOnly}
        onValueChange={field.setValue}
        onInteract={onInteract}
        onBlur={onBlur}
        rest={textareaRest as unknown as NonNullable<Parameters<typeof WtTextareaField>[0]['rest']>}
      />
    );
  }

  const setOptionValue: typeof field.setValue = (value) =>
    field.setValue(decimalInput && value === '' ? null : value);
  const matchingOption =
    decimalInput && (type === 'select' || type === 'radio') && typeof field.value === 'string'
      ? options?.find(({ value }) => {
          if (typeof value !== 'string' || value === '') return false;
          try {
            return canonicalDecimal(value, rawEngine.getDecimalOptions()) === field.value;
          } catch (error) {
            if (!(error instanceof DecimalError)) throw error;
            return false;
          }
        })
      : undefined;
  const optionValue = matchingOption?.value ?? field.value;
  if (type === 'select') {
    const { disabled, required: _required, ...selectRest } = mergedRest;
    return (
      <WtSelectField
        {...common}
        value={optionValue}
        options={options}
        disabled={disabled}
        onValueChange={setOptionValue}
        onInteract={onInteract}
        onBlur={onBlur}
        rest={selectRest as unknown as NonNullable<Parameters<typeof WtSelectField>[0]['rest']>}
      />
    );
  }

  if (type === 'radio') {
    const {
      disabled,
      name,
      required: _required,
      placeholder: _placeholder,
      ...radioRest
    } = mergedRest;
    return (
      <WtRadioField
        {...common}
        name={name}
        value={optionValue}
        options={options}
        disabled={disabled}
        onValueChange={setOptionValue}
        onInteract={onInteract}
        onBlur={onBlur}
        rest={radioRest as unknown as NonNullable<Parameters<typeof WtRadioField>[0]['rest']>}
      />
    );
  }

  const inputProps = { ...mergedRest, 'data-wt-input-path': path };
  return (
    <WtInputField
      {...common}
      type={type}
      {...(draftOptions ? { draftOptions, draftPath: path } : {})}
      showIncompleteDraftError={submitted}
      value={field.value}
      onValueChange={(value) => {
        if (type !== 'number' || !Object.is(value, field.value)) field.setValue(value);
      }}
      rawDraft={rawDraft}
      draftResetRevision={nativeInputRevision}
      nativeDraftInvalid={
        field.validation?.errors.some(({ rule }) => rule === ValidationRuleName.Draft) ?? false
      }
      draftErrorMessage={
        (uiField && textResolver?.error?.(InvalidNumericDraftMessage, path, uiField)) ||
        InvalidNumericDraftMessage
      }
      onRawDraftChange={setRawDraft}
      onDraftError={onDraftError}
      onInteract={onInteract}
      onBlur={onBlur}
      rest={inputProps}
    />
  );
}
