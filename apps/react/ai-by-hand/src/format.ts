/// <reference lib="es2023.intl" />
// Preserve the underlying decimal strings for inspection and editing.
const grid = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2, useGrouping: false });
const detailed = new Intl.NumberFormat('en-US', { maximumFractionDigits: 10, useGrouping: false });
export function format(value: string, detail = false) {
  if (!value || !Number.isFinite(Number(value))) return value;
  const text = (detail ? detailed : grid).format(value as `${number}`);
  return text === '-0' ? '0' : text;
}

export function formulaTokens(rule: string) {
  return rule.replaceAll('*', '×').split(/(\b[A-Za-z_]\w*\b)/g);
}

export function operand(value: string) {
  return value.startsWith('-') ? '(' + value + ')' : value;
}

export function substitute(
  rule: string,
  dependencies: readonly string[],
  hidden: Set<string>,
  read: (field: string) => string,
) {
  return formulaTokens(rule)
    .map((token) => (dependencies.includes(token) ? (hidden.has(token) ? '?' : operand(read(token))) : token))
    .join('');
}
