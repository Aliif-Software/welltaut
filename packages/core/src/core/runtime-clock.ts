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

export function formatUtcIsoDate(epochMs: number): string {
  const date = new Date(epochMs);
  const year = String(date.getUTCFullYear()).padStart(DateConstant.IsoYearLength, '0');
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
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });

  return (epochMs: number): string => {
    let year = '';
    let month = '';
    let day = '';
    for (const part of formatter.formatToParts(new Date(epochMs))) {
      if (part.type === 'year') year = part.value;
      else if (part.type === 'month') month = part.value;
      else if (part.type === 'day') day = part.value;
    }
    return `${year.padStart(DateConstant.IsoYearLength, '0')}-${month.padStart(DateConstant.IsoDatePartLength, '0')}-${day.padStart(DateConstant.IsoDatePartLength, '0')}`;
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
