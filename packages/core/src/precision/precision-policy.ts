import { PrecisionMode } from '../core/model/value';

export interface IPrecisionPolicy {
  promotionEnabled: boolean;
  getResultPrecision(left: PrecisionMode, right: PrecisionMode): PrecisionMode | null;
  validateAssignment(target: PrecisionMode, value: PrecisionMode): boolean;
}

const PRECISION_POLICY_BRAND = Symbol.for('welltaut.precisionPolicy.v1');
const DEFAULT_RESULT_PRECISION = Symbol.for('welltaut.precisionPolicy.getResultPrecision.v1');

export function isDefaultResultPrecision(fn: IPrecisionPolicy['getResultPrecision']): boolean {
  return Object.hasOwn(fn, DEFAULT_RESULT_PRECISION);
}

export class PrecisionPolicy implements IPrecisionPolicy {
  private static readonly ORDER: readonly PrecisionMode[] = [PrecisionMode.Standard, PrecisionMode.Decimal];

  constructor(public promotionEnabled: boolean = false) {
    Object.defineProperty(this, PRECISION_POLICY_BRAND, { value: true });
  }

  static [Symbol.hasInstance](value: unknown): boolean {
    if (this !== PrecisionPolicy) {
      return Function.prototype[Symbol.hasInstance].call(this, value);
    }
    return (
      Function.prototype[Symbol.hasInstance].call(this, value) ||
      (typeof value === 'object' && value !== null && Object.hasOwn(value, PRECISION_POLICY_BRAND))
    );
  }

  getResultPrecision(left: PrecisionMode, right: PrecisionMode): PrecisionMode | null {
    if (left === right) return left;
    if (!this.promotionEnabled) return null;
    const leftIndex = PrecisionPolicy.ORDER.indexOf(left);
    const rightIndex = PrecisionPolicy.ORDER.indexOf(right);
    if (leftIndex < 0 || rightIndex < 0) return null;
    return PrecisionPolicy.ORDER[Math.max(leftIndex, rightIndex)] ?? null;
  }

  validateAssignment(target: PrecisionMode, value: PrecisionMode): boolean {
    if (target === value) return true;
    if (!this.promotionEnabled) return false;
    const targetIndex = PrecisionPolicy.ORDER.indexOf(target);
    const valueIndex = PrecisionPolicy.ORDER.indexOf(value);
    if (targetIndex < 0 || valueIndex < 0) return false;
    return valueIndex <= targetIndex;
  }

  getDefaultPrecision(): PrecisionMode {
    return PrecisionMode.Standard;
  }
}

Object.defineProperty(PrecisionPolicy.prototype.getResultPrecision, DEFAULT_RESULT_PRECISION, { value: true });
