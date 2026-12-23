const MAX_DISPLAY_LENGTH = 256;
const MAX_DISPLAY_VISITS = 512;

function toSafeText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'object' && typeof value !== 'function') return String(value);
  try {
    return String(value);
  } catch {
    return '[Object]';
  }
}

/** Formats values for display without expanding cyclic or exponential shared arrays. */
export function formatDisplayValue(value: unknown, maxLength = MAX_DISPLAY_LENGTH): string {
  if (value === null || value === undefined) return '';
  if (!Array.isArray(value)) return toSafeText(value);
  const limit = Number.isFinite(maxLength) ? Math.max(0, Math.floor(maxLength)) : MAX_DISPLAY_LENGTH;
  const parts: string[] = [];
  let length = 0;
  let visits = 1;
  const active = new Set<readonly unknown[]>([value]);
  const stack: { readonly array: readonly unknown[]; index: number }[] = [{ array: value, index: 0 }];
  const pushText = (chunk: string): boolean => {
    if (length + chunk.length > limit) {
      let remain = Math.max(0, limit - length);
      if (remain > 0 && remain < chunk.length) {
        const prev = chunk.charCodeAt(remain - 1);
        const next = chunk.charCodeAt(remain);
        if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
          remain -= 1;
        }
      }
      parts.push(chunk.slice(0, remain), '...');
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
      if (!pushText(toSafeText(item))) return parts.join('');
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
