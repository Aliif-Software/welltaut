import { ArityKind, PrecisionMode, type WtFunctionRegistration } from 'welltaut';

export const precision = PrecisionMode.Decimal;
const exponential: WtFunctionRegistration = {
  name: 'EXP',
  arity: { kind: ArityKind.Exact, count: 1 },
  pure: true,
  evaluate: ([x]) => Math.exp(Number(x)),
};

export const workbookOptions = {
  engineOptions: {
    defaultPrecision: precision,
    // Leave room for squared residuals while bounding the scale of repeated divisions.
    decimal: { divisionScale: 12, maxScale: 256, maxIntermediateDigits: 512 },
  },
  functions: [exponential],
};

// Round logits individually so equal integer bins always have the same weight.
export function numerator(x: string, max: string) {
  // Both tails round to zero at the workbook division scale. Guard before exponentiation.
  return `IF(${max} - ${x} > 64, 0, IF(useExp == 1, EXP(${x} - ${max}), POWER(2, ROUND(${x}, 0) - ROUND(${max}, 0))))`;
}
