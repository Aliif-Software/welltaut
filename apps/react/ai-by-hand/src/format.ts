// Preserve the underlying decimal strings for inspection and editing.
const grid = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2, useGrouping: false });
const detailed = new Intl.NumberFormat('en-US', { maximumFractionDigits: 10, useGrouping: false });
export function format(value: string, detail = false) {
  if (!value || !Number.isFinite(Number(value))) return value;
  const text = (detail ? detailed : grid).format(Number(value));
  return text === '-0' ? '0' : text;
}
