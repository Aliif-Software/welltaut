import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { expect, it } from 'vitest';

it('uses the shared palette and declares workbook tokens only in styles.css', () => {
  const files = readdirSync('src', { recursive: true, encoding: 'utf8' }).filter((name) => /\.(css|tsx)$/.test(name));
  const theme = readFileSync('src/styles.css', 'utf8') + readFileSync('../../shared/theme.css', 'utf8');
  for (const name of files) {
    const text = readFileSync(join('src', name), 'utf8');
    expect(text, name).not.toMatch(/\bstyle\s*=|#[\da-f]{3,8}\b|\b(?:rgba?|hsla?|oklch)\(/i);
    if (name !== 'styles.css') expect(text, name).not.toMatch(/--[\w-]+\s*:/);
    for (const [, token] of text.matchAll(/var\((--[\w-]+)/g)) expect(theme, name).toContain(token + ':');
  }
});
