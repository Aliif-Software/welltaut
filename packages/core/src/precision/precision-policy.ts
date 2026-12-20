import { PrecisionMode } from '../core/model/value';

export interface IPrecisionPolicy {
  promotionEnabled: boolean;
  getResultPrecision(left: PrecisionMode, right: PrecisionMode): PrecisionMode | null;
  validateAssignment(target: PrecisionMode, value: PrecisionMode): boolean;
}

export class PrecisionPolicy implements IPrecisionPolicy {
  private static readonly ORDER: readonly PrecisionMode[] = [PrecisionMode.Standard, PrecisionMode.Decimal];

  constructor(public promotionEnabled: boolean = false) {}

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
