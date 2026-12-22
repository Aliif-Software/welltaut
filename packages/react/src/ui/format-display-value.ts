const MAX_DISPLAY_LENGTH = 256;
const MAX_DISPLAY_VISITS = 512;

/** Formats values for display without expanding cyclic or exponential shared arrays. */
export function formatDisplayValue(value: unknown, maxLength = MAX_DISPLAY_LENGTH): string {
  if (value === null || value === undefined) return '';
  if (!Array.isArray(value)) return String(value);
  const parts: string[] = [];
  let length = 0;
  let visits = 1;
  const active = new Set<readonly unknown[]>([value]);
  const stack: { readonly array: readonly unknown[]; index: number }[] = [{ array: value, index: 0 }];
  const pushText = (chunk: string): boolean => {
    if (length + chunk.length > maxLength) {
      parts.push(chunk.slice(0, Math.max(0, maxLength - length)), '...');
      return false;
    }
    parts.push(chunk);
    length += chunk.length;
    return true;
  };
  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (!frame) break;
    if (frame.index >= frame.array.length) {
      active.delete(frame.array);
      stack.pop();
      continue;
    }
    const i = frame.index++;
    if (i > 0 && !pushText(',')) return parts.join('');
    const item: unknown = frame.array[i];
    if (!Array.isArray(item)) {
      if (!pushText(String(item ?? ''))) return parts.join('');
      continue;
    }
    if (++visits > MAX_DISPLAY_VISITS) {
      parts.push('...');
      return parts.join('');
    }
    if (active.has(item)) {
      if (!pushText('[Circular]')) return parts.join('');
      continue;
    }
    active.add(item);
    stack.push({ array: item, index: 0 });
  }
  return parts.join('');
}
