/** Raw decimal parts shared by expression evaluation and display rounding. */
export function parseDecimalLexeme(text: string) {
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!match || match[0] !== text || (!match[2] && !match[3])) return null;
  return {
    negative: match[1] === '-',
    integer: match[2] ?? '',
    fraction: match[3] ?? '',
    exponent: match[4] === undefined ? 0 : Number(match[4]),
  };
}
