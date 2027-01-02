import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { pages } from '../apps/docs/src/catalog.mjs';
import { renderChangelog } from './changelog.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const output = path.join(root, 'llms-full.txt');

const allowedSources = [
  'README.md',
  // The overview and installation pages reuse the binding programs and setup blocks.
  ...pages()
    .filter(({ path, slug }) => path !== 'API.md' && !['overview', 'getting-started'].includes(slug))
    .map(({ path }) => path),
  'DESIGN.md',
  'API.md',
  'packages/json-schema/README.md',
  'apps/react/ai-by-hand/README.md',
  'docs/BENCHMARKS.md',
  'docs/COMPARISON.md',
  'docs/MIGRATION-0.3.md',
  'ROADMAP.md',
  'CHANGELOG.md',
  'CONTRIBUTING.md',
  'SECURITY.md',
];

const parts = [
  '# WellTaut, consolidated source for language models',
  '',
  'This file concatenates the public documentation of this repository. It is generated from the Markdown sources listed below.',
  '',
];

for (const source of allowedSources) {
  const filePath = path.join(root, source);
  if (!fs.existsSync(filePath)) {
    throw new Error(`[generate-llms] missing public source: ${source}`);
  }
  parts.push(`## Source: ${source}`);
  parts.push('');
  const content = source === 'CHANGELOG.md' ? renderChangelog() : fs.readFileSync(filePath, 'utf8');
  parts.push(content.trimEnd());
  parts.push('');
}

const generated = `${parts.join('\n')}\n`;

if (process.argv.includes('--check')) {
  const current = fs.existsSync(output) ? fs.readFileSync(output, 'utf8') : '';
  if (current !== generated) {
    console.error('[generate-llms] llms-full.txt is stale. Run pnpm run docs:generate.');
    process.exit(1);
  }
  console.log('[generate-llms] llms-full.txt is current.');
} else {
  fs.writeFileSync(output, generated);
  console.log('[generate-llms] wrote llms-full.txt');
}
