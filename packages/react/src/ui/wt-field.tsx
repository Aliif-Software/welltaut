import { canonicalDecimal, DecimalError, type NumericDraftOptions } from '@welltaut/core';
import { ValidationRuleName, type FieldDraft, type WtEngine } from '@welltaut/core';
import { hasValidationRule } from '@welltaut/core/adapter';
import {
  useCallback,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type InputHTMLAttributes,
} from 'react';

import {
  getNumericEditResetRevision,
  subscribeEngineField,
  subscribeNumericEditReset,
  trackNumericEditReset,
} from '../engine-version';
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

const canonicalDrafts = new WeakSet<FieldDraft>();

export type { WtFieldProps, WtFieldType, WtSelectOption } from './wt-field.types';

interface WtCustomFieldBridgeProps extends Omit<WtCustomFieldRendererProps, 'engine'> {
  CustomRenderer: ComponentType<WtCustomFieldRendererProps>;
}

interface WtSubscribedCustomFieldProps extends WtCustomFieldBridgeProps {
  readonly lifecycle: UseWtEngineResult;
}

function WtSubscribedCustomField({ CustomRenderer, lifecycle, ...props }: WtSubscribedCustomFieldProps) {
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
  return <WtSubscribedCustomField {...props} CustomRenderer={CustomRenderer} lifecycle={formCtx.engine} />;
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
 * Controlled field bound to a WellTaut engine path. Resolves engine, field type, required state, optional localized
 * text, and pluggable renderers, then delegates to a focused input renderer.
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
  const formCtx = useWtFormContext();
  const contextTextResolver = useWtTextResolver();
  const submitted = useWtFormSubmitted();
  const textResolver = textResolverProp ?? contextTextResolver;
  const rawEngine = engineProp ? engineProp.engine : engineCtx?.engine;
  const validation = engineProp ? engineProp.validation : engineCtx?.validation;
  const resolveUiField = engineProp ? engineProp.resolveUiField : engineCtx?.resolveUiField;
  if (!rawEngine || !resolveUiField || !validation) {
    throw new Error(`WtField at "${path}" requires either an engine prop or an enclosing <WtForm>.`);
  }
  const ownsFormFocus = formCtx !== null && formCtx.engine.engine === rawEngine;
  const registerFocusTarget = ownsFormFocus ? formCtx.registerFocusTarget : undefined;
  const registerFieldMount = ownsFormFocus ? formCtx.registerFieldMount : undefined;
  const focusCleanupRef = useRef<(() => void) | null>(null);
  const controlRef = useCallback(
    (element: HTMLElement | null) => {
      focusCleanupRef.current?.();
      focusCleanupRef.current = null;
      if (element && registerFocusTarget) {
        focusCleanupRef.current = registerFocusTarget(path, element);
      }
    },
    [registerFocusTarget, path],
  );
  const customRegisterFocusTarget = useCallback(
    (element: HTMLElement | null): (() => void) =>
      registerFocusTarget ? registerFocusTarget(path, element) : () => {},
    [registerFocusTarget, path],
  );
  const subscribeFieldMount = useCallback(
    () => (registerFieldMount ? registerFieldMount(path) : () => {}),
    [registerFieldMount, path],
  );
  const getFieldMountSnapshot = useCallback(() => null, []);
  useSyncExternalStore(subscribeFieldMount, getFieldMountSnapshot, getFieldMountSnapshot);

  const uiField = resolveUiField(path);
  const subscribeToField = useCallback(
    (listener: () => void) => subscribeEngineField(rawEngine, path, listener, validation),
    [rawEngine, path, validation],
  );
  const getFieldKind = useCallback(() => {
    if (rawEngine.isComputedField(path)) return 'computed';
    return rawEngine.isDecimalInput(path) ? 'decimal' : 'input';
  }, [rawEngine, path]);
  const fieldKind = useSyncExternalStore(subscribeToField, getFieldKind, getFieldKind);
  const decimalInput = fieldKind === 'decimal';
  const resolvedType = typeProp ?? (uiField?.type as WtFieldType | undefined) ?? (decimalInput ? 'number' : 'text');
  const type: WtFieldType | (string & {}) = fieldKind === 'computed' ? 'computed' : resolvedType;
  const label =
    labelProp ?? (uiField && textResolver?.label ? textResolver.label(path, uiField) : undefined) ?? uiField?.ui?.label;
  const hint =
    hintProp ?? (uiField && textResolver?.hint ? textResolver.hint(path, uiField) : undefined) ?? uiField?.ui?.hint;
  const placeholder = rest.placeholder ?? uiField?.ui?.placeholder;
  const rawOptions = optionsProp ?? normalizeUiOptions(uiField?.ui?.options);
  const options = rawOptions?.map((option) => ({
    ...option,
    label: textResolver?.option?.(option.value, option.label, path) ?? option.label,
  }));
  const getRequired = useCallback(
    () =>
      hasValidationRule(validation, path, ValidationRuleName.RequiredTrue) ||
      (type !== 'checkbox' && hasValidationRule(validation, path, ValidationRuleName.Required)),
    [validation, path, type],
  );
  const isRequired = useSyncExternalStore(subscribeToField, getRequired, getRequired);

  const field = useWtField(rawEngine, path, validation);
  const pendingCanonicalRef = useRef(false);
  const onDraftCanonicalChange = useCallback((canonical: boolean) => {
    pendingCanonicalRef.current = canonical;
  }, []);
  const onDraftChange = useCallback(
    (draft: FieldDraft | undefined) => {
      const canonical = pendingCanonicalRef.current;
      pendingCanonicalRef.current = false;
      validation?.setDraft(path, draft);
      if (draft) {
        const stored = validation?.getFieldSlice(path).draft;
        if (stored) {
          if (canonical) canonicalDrafts.add(stored);
          else canonicalDrafts.delete(stored);
        }
      }
    },
    [validation, path],
  );
  const numeric = type === 'number' || (decimalInput && (type === 'text' || type === 'textarea'));
  const exact = numeric && decimalInput;
  const normalize = textResolver?.numericInput;
  const integer = numeric && uiField?.ui?.integer === true;
  const draftOptions = useMemo<NumericDraftOptions | undefined>(
    () =>
      numeric
        ? {
            exact,
            integer,
            ...(exact ? { decimal: rawEngine.getDecimalOptions() } : {}),
            ...(uiField && normalize ? { normalize: (text) => normalize.call(textResolver, text, path, uiField) } : {}),
          }
        : undefined,
    [numeric, exact, integer, rawEngine, uiField, normalize, textResolver, path],
  );
  const subscribeToReset = useCallback(
    (listener: () => void) => (numeric ? subscribeNumericEditReset(validation, path, listener) : () => {}),
    [numeric, validation, path],
  );
  const getResetRevision = useCallback(
    () => (numeric ? getNumericEditResetRevision(validation, path) : 0),
    [numeric, validation, path],
  );
  const draftResetRevision = useSyncExternalStore(subscribeToReset, getResetRevision, getResetRevision);
  const generatedId = useId();
  const [localState, setLocalState] = useState<{
    readonly path: string;
    readonly engine: WtEngine;
    readonly draftResetRevision: number;
    readonly visible: boolean;
    readonly value: typeof field.value;
    readonly interacted: boolean;
    readonly rawDraft: string | null;
  }>({
    path,
    engine: rawEngine,
    draftResetRevision,
    visible: field.visible,
    value: field.value,
    interacted: false,
    rawDraft: null,
  });

  let interacted = localState.interacted;
  let rawDraft = localState.rawDraft;
  if (localState.path !== path || localState.engine !== rawEngine || localState.visible !== field.visible) {
    interacted = false;
    rawDraft = null;
    setLocalState({
      path,
      engine: rawEngine,
      draftResetRevision,
      visible: field.visible,
      value: field.value,
      interacted: false,
      rawDraft: null,
    });
  } else if (localState.draftResetRevision !== draftResetRevision || !Object.is(localState.value, field.value)) {
    rawDraft = null;
    setLocalState({
      ...localState,
      draftResetRevision,
      value: field.value,
      rawDraft: null,
    });
  }

  const setInteracted = (next: boolean) => {
    setLocalState((prev) => (prev.interacted === next ? prev : { ...prev, interacted: next }));
  };
  const setRawDraft = (next: string | null, parsedValue?: string | number | null) => {
    const node = rawEngine.getBlackboard().get(path);
    const value = node?.kind === 'value' ? node.value : undefined;
    const rawDraft = Object.is(value, parsedValue) ? next : null;
    // A restored row can keep its mounted editor after removal evicted its reset entry.
    const revision = rawDraft === null ? getResetRevision() : trackNumericEditReset(validation, path);
    setLocalState((prev) => ({
      ...prev,
      draftResetRevision: revision,
      value,
      rawDraft,
    }));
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
              ...(field.draft ? { draft: field.draft } : {}),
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
      ...(registerFocusTarget ? { registerFocusTarget: customRegisterFocusTarget } : {}),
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

  // Renderers share DOM attributes, but their controls are not all inputs.
  const mergedRest: Omit<InputHTMLAttributes<HTMLElement>, 'value' | 'onChange' | 'type' | 'onBlur'> & {
    'data-wt-path': string;
  } = { ...rest, placeholder, 'data-wt-path': path };

  if (type === 'checkbox') {
    return (
      <WtCheckboxField
        {...common}
        label={label ?? path}
        checked={Boolean(field.value)}
        onValueChange={field.setValue}
        onInteract={onInteract}
        onBlur={onBlur}
        controlRef={controlRef}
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
    return <WtComputedField {...common} value={field.value} path={path} rest={outputRest} />;
  }

  if (type === 'textarea' && numeric === false) {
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
        controlRef={controlRef}
        rest={textareaRest}
      />
    );
  }

  const setOptionValue: typeof field.setValue = (value) => field.setValue(decimalInput && value === '' ? null : value);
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
        controlRef={controlRef}
        rest={selectRest}
      />
    );
  }

  if (type === 'radio') {
    const { disabled, name, required: _required, placeholder: _placeholder, ...radioRest } = mergedRest;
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
        controlRef={controlRef}
        rest={radioRest}
      />
    );
  }

  const inputProps = {
    ...mergedRest,
    'data-wt-input-path': path,
  };
  return (
    <WtInputField
      {...common}
      type={numeric ? 'number' : type}
      {...(draftOptions ? { draftOptions, draftPath: path } : {})}
      showIncompleteDraftError={submitted}
      gateErrors={shouldGateErrors}
      value={field.value}
      onValueChange={(value) => {
        if (numeric && Object.is(value, field.value)) return;
        field.setValue(value);
      }}
      rawDraft={rawDraft}
      draft={field.draft}
      draftCanonical={field.draft ? canonicalDrafts.has(field.draft) : false}
      onRawDraftChange={setRawDraft}
      onDraftChange={onDraftChange}
      onDraftCanonicalChange={onDraftCanonicalChange}
      onInteract={onInteract}
      onBlur={onBlur}
      controlRef={controlRef}
      rest={inputProps}
    />
  );
}
