import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { rolldown } from 'rolldown';
import { describe, expect, it } from 'vitest';

const EDGE_API_SOURCE_PATH = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const SHARED_SCHEMA_SOURCE_PATH = fileURLToPath(new URL('../../../shared/invoice-schema.ts', import.meta.url));
const CORE_ENTRY_PATH = fileURLToPath(new URL('../../../../packages/core/src/index.ts', import.meta.url));

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

describe('Cloudflare Workers Hono rules API', () => {
  it('bundles Core for workers without a runtime regular expression constructor', async () => {
    // The HTTP router generates its own route expressions. Inspect just Core.
    const bundle = await rolldown({ input: CORE_ENTRY_PATH, platform: 'neutral' });
    try {
      const { output } = await bundle.generate({ format: 'esm' });
      const chunks = output.filter((item) => item.type === 'chunk');
      expect(chunks.some((chunk) => chunk.exports.includes('testPattern'))).toBe(true);
      for (const chunk of chunks) expect(/\bRegExp\s*\(/.test(chunk.code)).toBe(false);
    } finally {
      await bundle.close();
    }
  });

  it('bundles as a platform-neutral ESM Worker with zero node:* imports and zero DOM globals', async () => {
    expect('window' in globalThis).toBe(false);
    expect('document' in globalThis).toBe(false);

    const sources = [
      readFileSync(EDGE_API_SOURCE_PATH, 'utf8'),
      readFileSync(new URL('../src/request.ts', import.meta.url), 'utf8'),
      readFileSync(SHARED_SCHEMA_SOURCE_PATH, 'utf8'),
    ];
    for (const source of sources) {
      const code = stripComments(source);
      expect(code).not.toMatch(/['"]node:/);
      expect(code).not.toMatch(/\b(window|document|localStorage|process|Buffer)\b/);
    }

    const bundle = await rolldown({
      input: EDGE_API_SOURCE_PATH,
      platform: 'neutral',
      treeshake: true,
      resolve: {
        alias: {
          '@welltaut/core': CORE_ENTRY_PATH,
        },
      },
    });
    try {
      const { output } = await bundle.generate({ format: 'esm' });
      const bundledCode = output
        .filter((item) => item.type === 'chunk')
        .map((chunk) => stripComments(chunk.code))
        .join('\n');

      expect(bundledCode.length).toBeGreaterThan(0);
      expect(bundledCode).not.toMatch(/['"]node:/);
      expect(bundledCode).not.toMatch(/\b(window|document|localStorage|process|Buffer)\b/);
    } finally {
      await bundle.close();
    }
  });
});
