import type { WtTextResolver } from '@welltaut/core';
import type { InputHTMLAttributes, ComponentType } from 'react';

import type { UseWtEngineResult } from '../use-wt-engine';
import type { WtCustomFieldRendererProps } from './wt-form';

export type WtFieldType =
  | 'text'
  | 'number'
  | 'email'
  | 'checkbox'
  | 'date'
  | 'textarea'
  | 'select'
  | 'computed';

export interface WtSelectOption {
  label: string;
  value: string | number | boolean;
}

export interface WtFieldProps extends Omit<
  InputHTMLAttributes<HTMLInputElement>,
  'value' | 'onChange' | 'type'
> {
  /** Engine instance; optional when rendered inside `<WtForm>`. */
  engine?: UseWtEngineResult;
  path: string;
  label?: string;
  hint?: string;
  type?: WtFieldType | (string & {});
  options?: WtSelectOption[];
  rows?: number;
  /** Optional per-field text resolver override (defaults to enclosing `<WtForm textResolver>`). */
  textResolver?: WtTextResolver;
  /**
   * When true, only display validation errors after the user edits/blurs the field or submits
   * `<WtForm>`. Defaults to `false` when `engine` is passed directly, or `true` inside `<WtForm>`
   * unless overridden.
   */
  showErrorsOnTouchOnly?: boolean;
  /** Custom component override for this specific field. */
  renderer?: ComponentType<WtCustomFieldRendererProps>;
}
