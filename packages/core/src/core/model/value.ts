import type { ErrorCode, EvalPhase } from '../../constants';
import type { PatternProblem } from '../pattern-limits';

export type Primitive = number | string | boolean | null;
export type EngineValue = Primitive | EngineValue[];

export type StructuredValue = Primitive | readonly StructuredValue[] | StructuredData;
export interface StructuredData {
  readonly [key: string]: StructuredValue;
}

export interface StructuredExportOptions {
  readonly includeComputed?: boolean;
}

export interface StructuredImportOptions {
  readonly mode: 'replace' | 'patch';
  readonly applyDefaults?: boolean;
}

export interface EvalError {
  code: ErrorCode;
  message: string;
  path?: string;
  dependencyPath?: string;
  patternProblem?: PatternProblem;
  phase?: EvalPhase;
  rowKey?: string;
  dependencyChain?: readonly string[];
}

export type DecimalShape = true | readonly (DecimalShape | null)[];

export type ValueNode =
  | { kind: 'value'; value: EngineValue; decimal?: DecimalShape }
  | { kind: 'error'; error: EvalError };
export type EvalResult<T> = { ok: true; value: T } | { ok: false; error: EvalError };

export interface ReadonlyBlackboard {
  get(path: string): ValueNode | undefined;
  snapshot(): Readonly<Record<string, ValueNode>>;
}

export interface IBlackboard extends ReadonlyBlackboard {
  set(path: string, node: ValueNode): void;
  delete(path: string): void;
}

export const PrecisionMode = {
  Standard: 'STANDARD',
  Decimal: 'DECIMAL',
} as const;
export type PrecisionMode = (typeof PrecisionMode)[keyof typeof PrecisionMode];

export const HiddenValueBehavior = {
  Omit: 'omit',
  Preserve: 'preserve',
  /** Clear a stored value to null on hide, including when initially hidden. Showing the field leaves it cleared. */
  Reset: 'reset',
} as const;
export type HiddenValueBehavior = (typeof HiddenValueBehavior)[keyof typeof HiddenValueBehavior];

export interface FieldValidationRule {
  rule: string;
  message: string;
  severity?: 'error' | 'warning';
}

export interface FieldVisibilityRule {
  readonly rule: string;
  readonly onHide: HiddenValueBehavior;
}

export interface WtField {
  value?: EngineValue;
  rule?: string;
  /** Marks a non-editable object group node that holds only group-level visibility metadata. */
  group?: boolean;
  precision?: PrecisionMode;
  /** Whether the authoring field is numeric when engine precision supplies its default. */
  numericInput?: true;
  validations?: FieldValidationRule[];
  visibility?: FieldVisibilityRule;
  collection?: {
    itemSchema: Record<string, WtField>;
  };
}

export type WtSchema = Record<string, WtField>;
