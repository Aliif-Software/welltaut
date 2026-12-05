import { ValidationRuleName } from '@welltaut/core';
import { useId, useState, type ComponentType } from 'react';

import { useWtEngineSubscription, type UseWtEngineResult } from '../use-wt-engine';
import { useWtField } from '../use-wt-field';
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
  const type = typeProp ?? (uiField?.type as WtFieldType | undefined) ?? 'text';
  const label =
    labelProp ??
    (uiField && textResolver?.label ? textResolver.label(path, uiField) : undefined) ??
    uiField?.ui?.label;
  const hint =
    hintProp ??
    (uiField && textResolver?.hint ? textResolver.hint(path, uiField) : undefined) ??
    uiField?.ui?.hint;
  const rawOptions = optionsProp ?? normalizeUiOptions(uiField?.ui?.options);
  const resolveOption = textResolver?.option;
  const options =
    rawOptions && resolveOption
      ? rawOptions.map((option) => ({
          ...option,
          label: resolveOption(option.value, option.label, path) ?? option.label,
        }))
      : rawOptions;
  const isRequired =
    uiField?.validations?.some(
      (v) =>
        v.rule.trim() === ValidationRuleName.Required ||
        v.rule.trim() === ValidationRuleName.RequiredTrue,
    ) ?? false;

  const field = useWtField(rawEngine, path, validation);
  const generatedId = useId();
  const [interacted, setInteracted] = useState(false);
  const [rawDraft, setRawDraft] = useState<string | null>(null);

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
    const resolvedField =
      resolvedError === field.error ? field : { ...field, error: resolvedError };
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

  if (type === 'checkbox') {
    return (
      <WtCheckboxField
        {...common}
        label={label ?? path}
        checked={Boolean(field.value)}
        onValueChange={field.setValue}
        onInteract={onInteract}
        onBlur={onBlur}
        rest={rest}
      />
    );
  }

  if (type === 'computed') {
    return <WtComputedField {...common} value={field.value} path={path} />;
  }

  if (type === 'textarea') {
    return (
      <WtTextareaField
        {...common}
        value={field.value}
        rows={rows}
        disabled={rest.disabled}
        readOnly={rest.readOnly}
        onValueChange={field.setValue}
        onInteract={onInteract}
        onBlur={onBlur}
      />
    );
  }

  if (type === 'select') {
    return (
      <WtSelectField
        {...common}
        value={field.value}
        options={options}
        disabled={rest.disabled}
        onValueChange={field.setValue}
        onInteract={onInteract}
        onBlur={onBlur}
      />
    );
  }

  return (
    <WtInputField
      {...common}
      type={type}
      value={field.value}
      onValueChange={field.setValue}
      rawDraft={rawDraft}
      onRawDraftChange={setRawDraft}
      onInteract={onInteract}
      onBlur={onBlur}
      rest={rest}
    />
  );
}
