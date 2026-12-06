import { DateConstant, ErrorCode, TimeZone } from '../constants';
import { WtProtocolError } from './errors';
import type { EvalRuntimeContext } from './model/function';

export function validateTimeZone(timeZone: string): void {
  if (typeof timeZone !== 'string' || timeZone.length === 0 || timeZone.trim() !== timeZone) {
    throw new WtProtocolError(
      ErrorCode.InvalidTimeZone,
      `Invalid IANA timeZone: "${String(timeZone)}"`,
    );
  }
  if (timeZone === TimeZone.Utc) {
    return;
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
  } catch {
    throw new WtProtocolError(ErrorCode.InvalidTimeZone, `Invalid IANA timeZone: "${timeZone}"`);
  }
}

const MIN_ISO_YEAR = 0;
const MAX_ISO_YEAR = 9999;

export function formatUtcIsoDate(epochMs: number): string {
  if (!Number.isFinite(epochMs)) {
    throw new RangeError('Invalid timestamp');
  }
  const date = new Date(epochMs);
  const numericYear = date.getUTCFullYear();
  if (Number.isNaN(numericYear) || numericYear < MIN_ISO_YEAR || numericYear > MAX_ISO_YEAR) {
    throw new RangeError('Date year out of supported YYYY-MM-DD range [0000, 9999]');
  }
  const year = String(numericYear).padStart(DateConstant.IsoYearLength, '0');
  const month = String(date.getUTCMonth() + 1).padStart(DateConstant.IsoDatePartLength, '0');
  const day = String(date.getUTCDate()).padStart(DateConstant.IsoDatePartLength, '0');
  return `${year}-${month}-${day}`;
}

export function createDateFormatter(timeZone: string): (epochMs: number) => string {
  validateTimeZone(timeZone);
  if (timeZone === TimeZone.Utc) {
    return formatUtcIsoDate;
  }

  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    era: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });

  return (epochMs: number): string => {
    if (!Number.isFinite(epochMs)) {
      throw new RangeError('Invalid timestamp');
    }
    const date = new Date(epochMs);
    if (Number.isNaN(date.getTime())) {
      throw new RangeError('Invalid timestamp');
    }
    let era = '';
    let year = '';
    let month = '';
    let day = '';
    for (const part of formatter.formatToParts(date)) {
      if (part.type === 'era') era = part.value.toUpperCase();
      else if (part.type === 'year') year = part.value;
      else if (part.type === 'month') month = part.value;
      else if (part.type === 'day') day = part.value;
    }
    const numericYear = Number(year);
    const isBc = era.includes('B');
    // Astronomical year 0 is formatted as "1 BC" by Intl.DateTimeFormat('en-US').
    const astronomicalYear = isBc ? 1 - numericYear : numericYear;
    if (
      !Number.isInteger(astronomicalYear) ||
      astronomicalYear < MIN_ISO_YEAR ||
      astronomicalYear > MAX_ISO_YEAR
    ) {
      throw new RangeError('Date year out of supported YYYY-MM-DD range [0000, 9999]');
    }
    return `${String(astronomicalYear).padStart(DateConstant.IsoYearLength, '0')}-${month.padStart(DateConstant.IsoDatePartLength, '0')}-${day.padStart(DateConstant.IsoDatePartLength, '0')}`;
  };
}

export interface EvalRuntimeOptions {
  readonly clock?: () => number;
  readonly timeZone?: string;
}

export function createEvalRuntimeContext(options: EvalRuntimeOptions = {}): EvalRuntimeContext {
  const timeZone = options.timeZone ?? TimeZone.Utc;
  const formatDate = createDateFormatter(timeZone);
  const clock = options.clock ?? (() => Date.now());
  return { clock, timeZone, formatDate };
}
