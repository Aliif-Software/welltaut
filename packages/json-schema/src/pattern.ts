import { checkPattern, testPattern } from '@welltaut/core';

import { invalid, type Site } from './issue';
import { Limit } from './limits';

// Core validates the syntax and budgets. Narrow its language to atoms whose
// matches agree for UTF-16 code units and Unicode code points.
function commonAtoms(text: string): boolean {
  let inClass = false;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0x7f) return false;
    const token = text[i];
    if (token === '\\') {
      const next = text.charAt(++i);
      if ('sSDW'.includes(next)) return false;
      if (next === 'u' || next === 'x') {
        const width = next === 'u' ? 4 : 2;
        if (Number.parseInt(text.slice(i + 1, i + 1 + width), 16) > 0x7f) return false;
        i += width;
      }
    } else if (token === '[') {
      if (text[i + 1] === '^') return false;
      inClass = true;
    } else if (token === ']') inClass = false;
    else if (token === '.' && !inClass) return false;
  }
  return true;
}

export function pattern(value: unknown, site: Site) {
  if (typeof value !== 'string') invalid('schema', 'pattern', site);
  const result = checkPattern(value);
  if (!result.ok)
    invalid(
      result.reason === 'syntax' || result.reason === 'unsupported' ? 'pattern' : 'limit',
      'pattern',
      site,
    );
  if (!commonAtoms(value)) invalid('pattern', 'pattern', site);
}

export class PatternBudget {
  private calls = 0;
  private work = 0;

  match(source: string, input: string, site: Site, instance: string) {
    this.work += Math.min(Limit.patternStepCap, (input.length + 1) * Limit.patternStepsPerUnit);
    if (++this.calls > Limit.patternCalls || this.work > Limit.patternWork)
      invalid('limit', 'pattern', site, instance);
    const result = testPattern(input, source);
    if (!result.ok) invalid('limit', 'pattern', site, instance);
    if (!result.value) invalid('pattern', 'pattern', site, instance);
  }
}
