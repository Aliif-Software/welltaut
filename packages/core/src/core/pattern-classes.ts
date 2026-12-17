import { PatternLimit, PatternReason, rejectPattern } from './pattern-limits';

type Range = readonly [number, number];
const LastUnit = 0xffff;
const digit: Range[] = [[48, 57]];
const word: Range[] = [...digit, [65, 90], [95, 95], [97, 122]];
const space: Range[] = [
  [9, 13],
  [32, 32],
  [0xa0, 0xa0],
  [0x1680, 0x1680],
  [0x2000, 0x200a],
  [0x2028, 0x2029],
  [0x202f, 0x202f],
  [0x205f, 0x205f],
  [0x3000, 0x3000],
  [0xfeff, 0xfeff],
];
const controls = { n: 10, r: 13, t: 9, f: 12, v: 11 } as const;

function complement(ranges: readonly Range[]): Range[] {
  const result: Range[] = [];
  let start = 0;
  for (const [a, b] of ranges) {
    if (start < a) result.push([start, a - 1]);
    start = b + 1;
  }
  if (start <= LastUnit) result.push([start, LastUnit]);
  return result;
}

const classes = {
  d: digit,
  D: complement(digit),
  w: word,
  W: complement(word),
  s: space,
  S: complement(space),
};

export function mergeRanges(ranges: Range[], negated: boolean, offset: number): Range[] {
  const sorted: Range[] = [];
  for (const [a, b] of ranges.sort((x, y) => x[0] - y[0])) {
    const last = sorted.at(-1);
    if (last && a <= last[1] + 1) sorted[sorted.length - 1] = [last[0], Math.max(last[1], b)];
    else sorted.push([a, b]);
  }
  const result = negated ? complement(sorted) : sorted;
  if (result.length > PatternLimit.Intervals) rejectPattern(PatternReason.Storage, offset);
  return result;
}

/** All offsets address UTF-16 units, including the two halves of a surrogate pair. */
export class PatternSource {
  pos = 0;
  constructor(readonly text: string) {}

  peek(ahead = 0): string {
    return this.text.charAt(this.pos + ahead);
  }

  take(token: string): boolean {
    if (this.peek() !== token) return false;
    this.pos++;
    return true;
  }

  unit(inClass: boolean): number | Range[] {
    const start = this.pos;
    if (!this.take('\\')) {
      if (
        inClass &&
        (this.peek() === '[' ||
          this.text.startsWith('&&', start) ||
          this.text.startsWith('--', start))
      )
        rejectPattern(PatternReason.Unsupported, start);
      return this.text.charCodeAt(this.pos++);
    }
    const code = this.peek();
    if (!code) rejectPattern(PatternReason.Syntax, this.pos);
    this.pos++;
    if ('^$\\.*+?()[]{}|/'.includes(code) || (inClass && code === '-')) return code.charCodeAt(0);
    if (Object.hasOwn(controls, code)) return controls[code as keyof typeof controls];
    if (Object.hasOwn(classes, code)) return classes[code as keyof typeof classes];
    if ((code !== 'u' && code !== 'x') || (code === 'u' && this.peek() === '{'))
      rejectPattern(PatternReason.Unsupported, start);
    let value = 0;
    const width = code === 'x' ? 2 : 4;
    for (let i = 0; i < width; i++) {
      const ch = this.text.charCodeAt(this.pos);
      const digit =
        ch >= 48 && ch <= 57
          ? ch - 48
          : ch >= 65 && ch <= 70
            ? ch - 55
            : ch >= 97 && ch <= 102
              ? ch - 87
              : -1;
      if (digit < 0) rejectPattern(PatternReason.Syntax, this.pos);
      value = value * 16 + digit;
      this.pos++;
    }
    return value;
  }

  /** A shorthand denotes a set, even when one of its intervals has a single unit. */
  characterClass(start: number): Range[] {
    const negated = this.take('^');
    const ranges: Range[] = [];
    while (this.peek() && this.peek() !== ']') {
      const left = this.pos;
      const a = this.unit(true);
      if (this.text.charAt(left) === '-' && ranges.length && this.peek() !== ']')
        rejectPattern(PatternReason.Syntax, left);
      if (this.peek() === '-' && this.peek(1) !== ']') {
        const dash = this.pos++;
        if (this.peek() === '-' || typeof a !== 'number')
          rejectPattern(PatternReason.Unsupported, dash);
        if (!this.peek()) rejectPattern(PatternReason.Syntax, this.pos);
        const b = this.unit(true);
        if (typeof b !== 'number') rejectPattern(PatternReason.Unsupported, dash);
        if (a > b) rejectPattern(PatternReason.Syntax, dash);
        ranges.push([a, b]);
      } else if (typeof a === 'number') ranges.push([a, a]);
      else ranges.push(...a);
    }
    if (!ranges.length || !this.take(']')) rejectPattern(PatternReason.Syntax, this.pos);
    return mergeRanges(ranges, negated, start);
  }
}
