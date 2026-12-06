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

export class DecimalError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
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
    // Bound the source while allowing leading fractional zeros in canonical values.
    const maxTextLength = inputLimit + this.maxScale + String(this.maxExponent).length + 4;
    if (text.length > maxTextLength) overflow();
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

  add(left: BigDecimal, right: BigDecimal): BigDecimal {
    const [a, b, scale] = this.align(left, right);
    return this.result(a + b, scale);
  }

  negate(value: BigDecimal): BigDecimal {
    return new BigDecimal(-value.coefficient, value.scale);
  }

  subtract(left: BigDecimal, right: BigDecimal): BigDecimal {
    return this.add(left, this.negate(right));
  }

  multiply(left: BigDecimal, right: BigDecimal): BigDecimal {
    if (left.coefficient === 0n || right.coefficient === 0n) return new BigDecimal(0n, 0);
    const scale = left.scale + right.scale;
    if (
      digits(left.coefficient) + digits(right.coefficient) - 1 >
      this.maxIntermediateDigits + scale
    ) {
      overflow();
    }
    return this.result(left.coefficient * right.coefficient, scale);
  }

  divide(
    left: BigDecimal,
    right: BigDecimal,
    scale = this.divisionScale,
    mode = this.roundingMode,
  ): BigDecimal {
    if (right.coefficient === 0n)
      throw new DecimalError(ErrorCode.EvalDivisionByZero, 'Division by zero');
    this.checkRoundScale(scale);
    const places = scale + right.scale - left.scale;
    const workingLimit = this.maxIntermediateDigits + this.maxScale * 2;
    const numerator = this.shift(left.coefficient, Math.max(0, places), workingLimit);
    const denominator = this.shift(right.coefficient, Math.max(0, -places), workingLimit);
    return this.result(roundQuotient(numerator, denominator, mode), scale);
  }

  compare(left: BigDecimal, right: BigDecimal): number {
    const [a, b] = this.align(left, right, this.maxIntermediateDigits + this.maxScale);
    return a < b ? -1 : a > b ? 1 : 0;
  }

  mod(left: BigDecimal, right: BigDecimal): BigDecimal {
    if (right.coefficient === 0n)
      throw new DecimalError(ErrorCode.EvalDivisionByZero, 'Division by zero');
    const [a, b, scale] = this.align(left, right);
    return this.result(a % b, scale);
  }

  round(value: BigDecimal, scale: number, mode = this.roundingMode): BigDecimal {
    this.checkRoundScale(scale);
    if (scale >= value.scale) return value;
    return this.result(
      roundQuotient(value.coefficient, 10n ** BigInt(value.scale - scale), mode),
      scale,
    );
  }

  private checkRoundScale(scale: number): void {
    if (!Number.isSafeInteger(scale) || scale < -this.maxScale || scale > this.maxScale) overflow();
  }

  power(base: BigDecimal, exponent: BigDecimal): BigDecimal {
    if (exponent.scale !== 0)
      throw new DecimalError(ErrorCode.EvalInvalidArguments, 'POWER requires an integer exponent');
    if (abs(exponent.coefficient) > BigInt(this.maxExponent)) overflow();
    let count = abs(exponent.coefficient);
    let factor = base;
    let total = new BigDecimal(1n, 0);
    while (count > 0n) {
      if (count % 2n !== 0n) total = this.multiply(total, factor);
      count /= 2n;
      if (count > 0n) factor = this.multiply(factor, factor);
    }
    return exponent.coefficient < 0n ? this.divide(new BigDecimal(1n, 0), total) : total;
  }

  sqrt(value: BigDecimal): BigDecimal {
    if (value.coefficient < 0n)
      throw new DecimalError(ErrorCode.EvalInvalidArguments, 'SQRT requires a non-negative value');
    if (value.coefficient === 0n) return value;
    const places = this.divisionScale * 2 - value.scale;
    const numerator = this.shift(
      value.coefficient,
      Math.max(0, places),
      this.maxIntermediateDigits + this.maxScale * 2,
    );
    const denominator = 10n ** BigInt(Math.max(0, -places));
    const scaled = numerator / denominator;
    let estimate = 1n << BigInt(Math.ceil(scaled.toString(2).length / 2));
    while (estimate > 0n) {
      const next = (estimate + scaled / estimate) / 2n;
      if (next >= estimate) break;
      estimate = next;
    }
    if (
      estimate * estimate * denominator !== numerator &&
      this.roundingMode !== RoundingMode.Floor
    ) {
      const boundary = estimate * 2n + 1n;
      const halfway = numerator * 4n - boundary * boundary * denominator;
      if (
        this.roundingMode === RoundingMode.Ceil ||
        halfway > 0n ||
        (halfway === 0n && (this.roundingMode === RoundingMode.HalfUp || estimate % 2n !== 0n))
      ) {
        estimate += 1n;
      }
    }
    return this.result(estimate, this.divisionScale);
  }
}
