import { EngineLimit, ErrorCode, RoundingMode } from '../constants';
import { parseDecimalLexeme } from './decimal-lexeme';

export interface DecimalOptions {
  readonly maxInputDigits?: number;
  readonly maxScale?: number;
  readonly maxIntermediateDigits?: number;
  readonly maxExponent?: number;
  readonly divisionScale?: number;
  readonly roundingMode?: RoundingMode;
}

const MAX_DECIMAL_SOURCE_LENGTH = EngineLimit.MaxDecimalPrecisionDigits * 4;

const decimalOptionKeys = new Set([
  'maxInputDigits',
  'maxScale',
  'maxIntermediateDigits',
  'maxExponent',
  'divisionScale',
  'roundingMode',
]);

const DECIMAL_ERROR_BRAND = Symbol.for('welltaut.error.decimal.v1');

export class DecimalError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'DecimalError';
    Object.defineProperty(this, DECIMAL_ERROR_BRAND, { value: true });
  }

  static [Symbol.hasInstance](value: unknown): boolean {
    if (this !== DecimalError) {
      return Function.prototype[Symbol.hasInstance].call(this, value);
    }
    return (
      Function.prototype[Symbol.hasInstance].call(this, value) ||
      (typeof value === 'object' && value !== null && DECIMAL_ERROR_BRAND in value)
    );
  }
}

function overflow(): never {
  throw new DecimalError(
    ErrorCode.EvalNumericOverflow,
    'Decimal exceeds configured arithmetic limits',
  );
}

function abs(value: bigint): bigint {
  return value < 0n ? -value : value;
}

function digits(value: bigint): number {
  return abs(value).toString().length;
}

export class BigDecimal {
  constructor(
    readonly coefficient: bigint,
    readonly scale: number,
  ) {}

  toString(): string {
    const unsigned = abs(this.coefficient).toString();
    const sign = this.coefficient < 0n ? '-' : '';
    if (this.scale === 0) return sign + unsigned;
    const padded = unsigned.padStart(this.scale + 1, '0');
    return sign + padded.slice(0, -this.scale) + '.' + padded.slice(-this.scale);
  }
}

export class DecimalFraction {
  constructor(
    readonly numerator: bigint,
    readonly denominator: bigint,
  ) {}
}

export type ExactNumeric = BigDecimal | DecimalFraction;

export function isExactNumeric(value: unknown): value is ExactNumeric {
  return value instanceof BigDecimal || value instanceof DecimalFraction;
}

function gcd(left: bigint, right: bigint): bigint {
  let a = abs(left);
  let b = abs(right);
  while (b !== 0n) {
    const remainder = a % b;
    a = b;
    b = remainder;
  }
  return a;
}

function option(name: string, value: number, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function roundQuotient(numerator: bigint, denominator: bigint, mode: RoundingMode): bigint {
  if (denominator === 0n) throw new DecimalError(ErrorCode.EvalDivisionByZero, 'Division by zero');
  const negative = numerator < 0n !== denominator < 0n;
  const magnitude = abs(numerator);
  const divisor = abs(denominator);
  const quotient = magnitude / divisor;
  const remainder = magnitude % divisor;
  const halfway = remainder * 2n - divisor;
  const increment =
    remainder !== 0n &&
    (mode === RoundingMode.Floor
      ? negative
      : mode === RoundingMode.Ceil
        ? !negative
        : halfway > 0n ||
          (halfway === 0n && (mode === RoundingMode.HalfUp || quotient % 2n !== 0n)));
  const rounded = increment ? quotient + 1n : quotient;
  return negative ? -rounded : rounded;
}

export class DecimalArithmetic {
  readonly maxInputDigits: number;
  readonly maxScale: number;
  readonly maxIntermediateDigits: number;
  readonly maxExponent: number;
  readonly divisionScale: number;
  readonly roundingMode: RoundingMode;

  constructor(options?: DecimalOptions) {
    if (
      options !== undefined &&
      (options === null || typeof options !== 'object' || Array.isArray(options))
    ) {
      throw new TypeError('Decimal options must be an object');
    }
    for (const key of Object.keys(options ?? {})) {
      if (!decimalOptionKeys.has(key)) throw new TypeError(`Unknown decimal option: ${key}`);
    }
    const hardLimit = EngineLimit.MaxDecimalPrecisionDigits;
    this.maxInputDigits = option(
      'maxInputDigits',
      options?.maxInputDigits ?? EngineLimit.MaxDecimalInputDigits,
      1,
      hardLimit,
    );
    this.maxScale = option(
      'maxScale',
      options?.maxScale ?? EngineLimit.MaxDecimalScale,
      0,
      hardLimit,
    );
    this.maxIntermediateDigits = option(
      'maxIntermediateDigits',
      options?.maxIntermediateDigits ??
        Math.max(this.maxInputDigits, EngineLimit.MaxDecimalIntermediateDigits),
      this.maxInputDigits,
      hardLimit,
    );
    this.maxExponent = option(
      'maxExponent',
      options?.maxExponent ?? EngineLimit.DefaultDecimalExponentMagnitude,
      0,
      EngineLimit.MaxDecimalExponentMagnitude,
    );
    this.divisionScale = option(
      'divisionScale',
      options?.divisionScale ?? Math.min(this.maxScale, EngineLimit.DecimalDivisionScale),
      0,
      this.maxScale,
    );
    this.roundingMode = options?.roundingMode ?? RoundingMode.HalfUp;
    if (!Object.values(RoundingMode).includes(this.roundingMode)) {
      throw new RangeError('Invalid decimal rounding mode');
    }
  }

  parse(text: string, inputLimit = this.maxInputDigits): BigDecimal {
    // Bound parser work independently of the normalized coefficient and scale limits.
    if (text.length > MAX_DECIMAL_SOURCE_LENGTH) overflow();
    const lexeme = parseDecimalLexeme(text);
    if (!lexeme) throw new DecimalError(ErrorCode.EvalTypeMismatch, 'Expected a decimal string');
    if (Math.abs(lexeme.exponent) > this.maxExponent) overflow();
    let scale = lexeme.fraction.length - lexeme.exponent;
    let coefficient = (lexeme.integer + lexeme.fraction).replace(/^0+/, '');
    if (coefficient.length === 0) return new BigDecimal(0n, 0);
    if (scale < 0) {
      if (coefficient.length - scale > inputLimit) overflow();
      coefficient += '0'.repeat(-scale);
      scale = 0;
    }
    while (scale > 0 && coefficient.endsWith('0')) {
      coefficient = coefficient.slice(0, -1);
      scale -= 1;
    }
    if (scale > this.maxScale || coefficient.length > inputLimit) overflow();
    return new BigDecimal(BigInt((lexeme.negative ? '-' : '') + coefficient), scale);
  }

  fromInteger(value: bigint): BigDecimal {
    return this.result(value, 0);
  }

  private result(coefficient: bigint, scale: number): BigDecimal {
    if (coefficient === 0n) return new BigDecimal(0n, 0);
    if (scale < 0) {
      coefficient = this.shift(coefficient, -scale);
      scale = 0;
    }
    while (scale > 0 && coefficient % 10n === 0n) {
      coefficient /= 10n;
      scale -= 1;
    }
    if (scale > this.maxScale || digits(coefficient) > this.maxIntermediateDigits) overflow();
    return new BigDecimal(coefficient, scale);
  }

  private shift(coefficient: bigint, places: number, limit = this.maxIntermediateDigits): bigint {
    if (coefficient === 0n || places === 0) return coefficient;
    if (digits(coefficient) + places > limit) overflow();
    return coefficient * 10n ** BigInt(places);
  }

  private align(
    left: BigDecimal,
    right: BigDecimal,
    limit = this.maxIntermediateDigits,
  ): [bigint, bigint, number] {
    const scale = Math.max(left.scale, right.scale);
    return [
      this.shift(left.coefficient, scale - left.scale, limit),
      this.shift(right.coefficient, scale - right.scale, limit),
      scale,
    ];
  }

  private get fractionLimit(): number {
    return this.maxIntermediateDigits + this.maxScale * 2;
  }

  private fractionShiftLimit(value: DecimalFraction, places: number): number {
    // An aggregate can keep extra digits in the exact fraction until the final result is rounded.
    return (
      Math.max(this.fractionLimit, digits(value.numerator), digits(value.denominator)) + places
    );
  }

  private toFraction(value: ExactNumeric): DecimalFraction {
    if (value instanceof DecimalFraction) return value;
    const denominator = 10n ** BigInt(value.scale);
    const common = denominator === 1n ? 1n : gcd(value.coefficient, denominator);
    return new DecimalFraction(value.coefficient / common, denominator / common);
  }

  private normalizeFraction(
    numerator: bigint,
    denominator: bigint,
    limit = this.fractionLimit,
  ): ExactNumeric {
    if (denominator === 0n)
      throw new DecimalError(ErrorCode.EvalDivisionByZero, 'Division by zero');
    if (numerator === 0n) return new BigDecimal(0n, 0);
    if (denominator < 0n) {
      numerator = -numerator;
      denominator = -denominator;
    }
    if (digits(numerator) > limit || digits(denominator) > limit) overflow();

    // A reduced quotient terminates in base ten only when its denominator has factors 2 and 5.
    let rest = denominator;
    let twos = 0;
    let fives = 0;
    while (twos < this.maxScale && (rest & 1n) === 0n) {
      rest /= 2n;
      twos += 1;
    }
    while (fives < this.maxScale && rest % 5n === 0n) {
      rest /= 5n;
      fives += 1;
    }
    if (rest === 1n) {
      const scale = Math.max(twos, fives);
      const coefficient = numerator * 2n ** BigInt(scale - twos) * 5n ** BigInt(scale - fives);
      if (digits(coefficient) <= this.maxIntermediateDigits)
        return new BigDecimal(coefficient, scale);
    }
    return new DecimalFraction(numerator, denominator);
  }

  private multiplyFractions(
    a: DecimalFraction,
    b: DecimalFraction,
    limit = this.fractionLimit,
  ): ExactNumeric {
    if (b.denominator === 0n)
      throw new DecimalError(ErrorCode.EvalDivisionByZero, 'Division by zero');
    if (a.numerator === 0n || b.numerator === 0n) return new BigDecimal(0n, 0);
    const crossA = gcd(a.numerator, b.denominator);
    const crossB = gcd(b.numerator, a.denominator);
    return this.normalizeFraction(
      (a.numerator / crossA) * (b.numerator / crossB),
      (a.denominator / crossB) * (b.denominator / crossA),
      limit,
    );
  }

  private addFractions(left: ExactNumeric, right: ExactNumeric, limit: number): ExactNumeric {
    const a = this.toFraction(left);
    const b = this.toFraction(right);
    const common = gcd(a.denominator, b.denominator);
    const leftFactor = a.denominator / common;
    const rightFactor = b.denominator / common;
    const sum = a.numerator * rightFactor + b.numerator * leftFactor;
    const divisor = gcd(sum, common);
    return this.normalizeFraction(sum / divisor, leftFactor * (b.denominator / divisor), limit);
  }

  add(left: ExactNumeric, right: ExactNumeric): ExactNumeric {
    if (left instanceof DecimalFraction || right instanceof DecimalFraction) {
      return this.addFractions(left, right, this.fractionLimit);
    }
    const [a, b, scale] = this.align(left, right, this.maxIntermediateDigits + this.maxScale);
    return this.result(a + b, scale);
  }

  negate(value: ExactNumeric): ExactNumeric {
    return value instanceof DecimalFraction
      ? new DecimalFraction(-value.numerator, value.denominator)
      : new BigDecimal(-value.coefficient, value.scale);
  }

  absolute(value: ExactNumeric): ExactNumeric {
    return this.compare(value, new BigDecimal(0n, 0)) < 0 ? this.negate(value) : value;
  }

  toInteger(value: ExactNumeric): bigint | null {
    if (value instanceof DecimalFraction) {
      return value.denominator === 1n ? value.numerator : null;
    }
    return value.scale === 0 ? value.coefficient : null;
  }

  subtract(left: ExactNumeric, right: ExactNumeric): ExactNumeric {
    return this.add(left, this.negate(right));
  }

  multiply(left: ExactNumeric, right: ExactNumeric): ExactNumeric {
    if (left instanceof DecimalFraction || right instanceof DecimalFraction) {
      return this.multiplyFractions(this.toFraction(left), this.toFraction(right));
    }
    if (left.coefficient === 0n || right.coefficient === 0n) return new BigDecimal(0n, 0);
    const scale = left.scale + right.scale;
    if (
      digits(left.coefficient) + digits(right.coefficient) - 1 >
      this.maxIntermediateDigits + scale
    )
      overflow();
    return this.result(left.coefficient * right.coefficient, scale);
  }

  divide(left: ExactNumeric, right: ExactNumeric): ExactNumeric {
    const b = this.toFraction(right);
    return this.multiplyFractions(
      this.toFraction(left),
      new DecimalFraction(b.denominator, b.numerator),
    );
  }

  aggregate(values: readonly ExactNumeric[], average: boolean): ExactNumeric | null {
    if (average && values.length === 0) return null;
    // Summing n bounded terms needs at most log10(n) extra coefficient digits.
    const allowance = String(values.length).length;
    let coefficient = 0n;
    let scale = 0;
    let fraction: ExactNumeric | undefined;
    for (const value of values) {
      if (fraction !== undefined || value instanceof DecimalFraction) {
        fraction = this.addFractions(
          fraction ?? new BigDecimal(coefficient, scale),
          value,
          this.fractionLimit + allowance,
        );
      } else if (scale >= value.scale) {
        coefficient += this.shift(
          value.coefficient,
          scale - value.scale,
          this.maxIntermediateDigits + this.maxScale + allowance,
        );
      } else {
        coefficient =
          this.shift(
            coefficient,
            value.scale - scale,
            this.maxIntermediateDigits + this.maxScale + allowance,
          ) + value.coefficient;
        scale = value.scale;
      }
    }
    if (average) {
      const total = this.toFraction(fraction ?? new BigDecimal(coefficient, scale));
      return this.multiplyFractions(
        total,
        new DecimalFraction(1n, BigInt(values.length)),
        this.fractionLimit + allowance,
      );
    }
    if (fraction instanceof DecimalFraction) {
      return this.normalizeFraction(fraction.numerator, fraction.denominator);
    }
    return fraction ?? this.result(coefficient, scale);
  }

  compare(left: ExactNumeric, right: ExactNumeric): number {
    if (left instanceof DecimalFraction || right instanceof DecimalFraction) {
      const a = this.toFraction(left);
      const b = this.toFraction(right);
      const difference = a.numerator * b.denominator - b.numerator * a.denominator;
      return difference < 0n ? -1 : difference > 0n ? 1 : 0;
    }
    const [a, b] = this.align(left, right, this.maxIntermediateDigits + this.maxScale);
    return a < b ? -1 : a > b ? 1 : 0;
  }

  mod(left: ExactNumeric, right: ExactNumeric): ExactNumeric {
    if (left instanceof DecimalFraction || right instanceof DecimalFraction) {
      const a = this.toFraction(left);
      const b = this.toFraction(right);
      if (b.numerator === 0n)
        throw new DecimalError(ErrorCode.EvalDivisionByZero, 'Division by zero');
      const common = gcd(a.denominator, b.denominator);
      const leftFactor = a.denominator / common;
      const rightFactor = b.denominator / common;
      const remainder = (a.numerator * rightFactor) % (b.numerator * leftFactor);
      // The remainder is already coprime with leftFactor. Reduce against the smaller
      // denominator before forming the least common denominator.
      const divisor = gcd(remainder, b.denominator);
      return this.normalizeFraction(remainder / divisor, leftFactor * (b.denominator / divisor));
    }
    if (right.coefficient === 0n)
      throw new DecimalError(ErrorCode.EvalDivisionByZero, 'Division by zero');
    const [a, b, scale] = this.align(left, right, this.maxIntermediateDigits + this.maxScale);
    return this.result(a % b, scale);
  }

  materialize(value: ExactNumeric): BigDecimal {
    return value instanceof BigDecimal ? value : this.round(value, this.divisionScale);
  }

  round(value: ExactNumeric, scale: number, mode = this.roundingMode): BigDecimal {
    this.checkRoundScale(scale);
    if (value instanceof DecimalFraction) {
      const limit = this.fractionShiftLimit(value, Math.abs(scale));
      const numerator = this.shift(value.numerator, Math.max(0, scale), limit);
      const denominator = this.shift(value.denominator, Math.max(0, -scale), limit);
      return this.result(roundQuotient(numerator, denominator, mode), scale);
    }
    if (scale >= value.scale) return value;
    return this.result(
      roundQuotient(value.coefficient, 10n ** BigInt(value.scale - scale), mode),
      scale,
    );
  }

  private checkRoundScale(scale: number): void {
    if (
      !Number.isSafeInteger(scale) ||
      scale < -this.maxIntermediateDigits ||
      scale > this.maxScale
    ) {
      throw new DecimalError(
        ErrorCode.EvalInvalidArgument,
        'ROUND scale is outside the configured range',
      );
    }
  }

  power(base: ExactNumeric, exponent: ExactNumeric): ExactNumeric {
    const integer = this.toInteger(exponent);
    if (integer === null)
      throw new DecimalError(ErrorCode.EvalInvalidArgument, 'POWER requires an integer exponent');
    let count = abs(integer);
    if (count > BigInt(this.maxExponent)) overflow();
    let factor = base;
    if (integer < 0n) {
      const { numerator, denominator } = this.toFraction(base);
      if (numerator === 0n) {
        throw new DecimalError(ErrorCode.EvalDivisionByZero, 'Division by zero');
      }
      const reciprocal = new DecimalFraction(
        numerator < 0n ? -denominator : denominator,
        abs(numerator),
      );
      if (reciprocal.denominator !== 1n) return this.powerFraction(reciprocal, count);
      factor = new BigDecimal(reciprocal.numerator, 0);
    } else if (
      integer > 0n &&
      base instanceof BigDecimal &&
      base.scale > 0 &&
      base.scale * Number(count) > this.maxScale
    ) {
      // Keep excess decimal places exact until an explicit rounding or output boundary.
      return this.powerFraction(this.toFraction(base), count);
    }
    let total: ExactNumeric = new BigDecimal(1n, 0);
    while (count > 0n) {
      if (count % 2n !== 0n) total = this.multiply(total, factor);
      count /= 2n;
      if (count > 0n) factor = this.multiply(factor, factor);
    }
    return total;
  }

  private powerFraction(base: DecimalFraction, count: bigint): ExactNumeric {
    // Powers of a reduced fraction stay reduced, so we only need to check digit bounds.
    const limit = this.fractionLimit;
    let baseNum = base.numerator;
    let baseDen = base.denominator;
    let resNum = 1n;
    let resDen = 1n;
    while (count > 0n) {
      if (count % 2n !== 0n) {
        resNum *= baseNum;
        resDen *= baseDen;
        if (digits(resNum) > limit || digits(resDen) > limit) overflow();
      }
      count /= 2n;
      if (count > 0n) {
        baseNum *= baseNum;
        baseDen *= baseDen;
        if (digits(baseNum) > limit || digits(baseDen) > limit) overflow();
      }
    }
    return this.normalizeFraction(resNum, resDen);
  }

  sqrt(value: ExactNumeric, scale = this.divisionScale, mode = this.roundingMode): BigDecimal {
    this.checkRoundScale(scale);
    const fraction = this.toFraction(value);
    if (fraction.numerator < 0n)
      throw new DecimalError(ErrorCode.EvalInvalidArgument, 'SQRT requires a non-negative value');
    const limit = this.fractionShiftLimit(fraction, Math.abs(scale) * 2);
    const numerator = this.shift(fraction.numerator, Math.max(0, scale) * 2, limit);
    const denominator = this.shift(fraction.denominator, Math.max(0, -scale) * 2, limit);
    const scaled = numerator / denominator;
    let estimate = 1n << BigInt(Math.ceil(scaled.toString(2).length / 2));
    while (estimate > 0n) {
      const next = (estimate + scaled / estimate) / 2n;
      if (next >= estimate) break;
      estimate = next;
    }
    if (estimate * estimate * denominator !== numerator && mode !== RoundingMode.Floor) {
      const boundary = estimate * 2n + 1n;
      const halfway = numerator * 4n - boundary * boundary * denominator;
      if (
        mode === RoundingMode.Ceil ||
        halfway > 0n ||
        (halfway === 0n && (mode === RoundingMode.HalfUp || estimate % 2n !== 0n))
      ) {
        estimate += 1n;
      }
    }
    return this.result(estimate, scale);
  }
}
