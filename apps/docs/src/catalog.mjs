import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { languages } from './examples.mjs';

export const root = fileURLToPath(new URL('../../../', import.meta.url));
export const read = (path) => readFileSync(join(root, path), 'utf8');
export const current = read('core/package.blood').match(/^\s*version: "([^"]+)"/m)[1];
export const previous = '0.3.1';
export const site = 'https://welltaut.aliif.dev';
export const repository = 'https://github.com/aliif-software/welltaut';
export const basePath = (edition) => (edition ? '/docs/' + edition : '/docs');
export const pagePath = (base, slug) => (slug === 'overview' ? base : base + '/' + slug);

// Full source examples linked from the guides are available on static hosts as well.
export const sourceFiles = new Set([
  'examples/blood/ExtensionCheck.cs',
  'examples/blood/extensions.py',
  'examples/blood/extensions.json',
  'examples/blood/extensions.c',
  'examples/blood/wasmtime_host.py',
  'conformance/worker.capnp',
  'conformance/extensions.mjs',
]);
const content = 'apps/docs/content';
function page(group, slug, label, path = content + '/' + slug + '.md') {
  return { group, slug, label, path, source: read(path) };
}

// Split the existing API at named boundaries. These headings are part of
// the published reference and fail the build if renamed without a matching edit.
const chapters = [
  ['engine', 'Engine API', '### `WtEngine`'],
  ['structured', 'Structured data', '### Structured domain data'],
  ['evaluation', 'Previews and evaluation', '### Projecting a scenario'],
  ['checks', 'Validation API', '### `WtValidation`'],
  ['authoring', 'Schema tools and history', '### `SchemaTransform` & `AuthoringSchema`'],
  ['compiler', 'JSON Schema API', '## `@welltaut/json-schema`'],
  ['adapter', 'Adapter API', '## `@welltaut/core/adapter`'],
  ['types', 'Core types', '## Core Types'],
  ['functions', 'Built-in functions', '## Built-in Functions'],
  ['angular-api', 'Angular API', '## `@welltaut/angular`'],
  ['react-api', 'React API', '## `@welltaut/react`'],
  ['errors', 'Error codes', '## Error Codes'],
];

function apiPages() {
  const lines = read('API.md').split('\n');
  const starts = chapters.map(([, , heading]) => lines.indexOf(heading));
  return chapters.map(([slug, label, heading], index) => {
    const start = starts[index],
      end = starts[index + 1] ?? lines.length;
    if (start < 0 || start >= end) throw new Error('Missing API chapter ' + heading);
    const body = lines.slice(heading.startsWith('###') ? start : start + 1, end).join('\n');
    const source = '# ' + label + '\n\n' + body.trim().replace(/^###/gm, '##');
    // GitHub removes punctuation from anchors such as `@welltaut/core/adapter`.
    const sourceId = heading
      .slice(heading.indexOf(' ') + 1)
      .toLowerCase()
      .replace(/[^\w -]/g, '')
      .replaceAll(' ', '-');
    return { group: 'Reference', slug, label, path: 'API.md', source, sourceId };
  });
}

export function pages(edition) {
  if (edition === previous) {
    return ['overview', 'getting-started', 'core', 'angular', 'react', 'api', 'resources'].map((slug) => {
      const item = page('WellTaut ' + previous, slug, '', `${content}/${previous}/${slug}.md`);
      item.label = item.source.split('\n')[0].slice(2);
      return item;
    });
  }
  return [
    page('Start here', 'overview', 'First calculation'),
    page('Start here', 'getting-started', 'Installation'),
    ...languages.map(({ id, title }) => page('Languages', id, title, `bindings/${id}/README.md`)),
    page('Guides', 'core', 'Core engine'),
    page('Guides', 'expressions', 'Writing rules'),
    page('Guides', 'precision', 'Decimals and rounding'),
    page('Guides', 'transactions', 'Edits and previews'),
    page('Guides', 'validation', 'Validation and visibility'),
    page('Guides', 'collections', 'Collections'),
    page('Guides', 'state', 'Saving and restoring'),
    page('Guides', 'extensions', 'Functions and plugins'),
    page('Guides', 'troubleshooting', 'Troubleshooting'),
    page('Integrations', 'angular', 'Angular'),
    page('Integrations', 'react', 'React'),
    page('Integrations', 'json-schema', 'JSON Schema'),
    page('Integrations', 'webassembly', 'WebAssembly and workers'),
    page('Reference', 'api', 'API by task'),
    page('Reference', 'python-api', 'Python API'),
    page('Reference', 'dotnet-api', '.NET API'),
    page('Reference', 'c-api', 'C API'),
    ...apiPages(),
    page('Reference', 'abi', 'JSON protocol', 'docs/BLOOD-ABI.md'),
    page('Reference', 'limits', 'Known limitations', 'docs/LIMITATIONS.md'),
    page('Reference', 'benchmarks', 'Benchmarks', 'docs/BLOOD-BENCHMARKS.md'),
    page('Reference', 'build', 'Build the SDK', 'docs/BLOOD.md'),
    page('Reference', 'resources', 'Resources'),
  ];
}
