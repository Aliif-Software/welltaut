import { copyFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { renderChangelog } from './changelog.mjs';

const packagesDirectory = fileURLToPath(new URL('../packages', import.meta.url));
if (dirname(process.cwd()) !== packagesDirectory) {
  throw new Error('Run prepare-package-docs.mjs from a workspace package directory');
}

writeFileSync('CHANGELOG.md', renderChangelog());
copyFileSync(new URL('../LICENSE', import.meta.url), 'LICENSE');
