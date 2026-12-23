import assert from 'node:assert/strict';
import { test } from 'node:test';

import { checkDocumentVersions } from './release-documents.mjs';

const readme = { relPath: 'packages/core/README.md' };
const check = (content) => checkDocumentVersions(content, '0.3.0', 'latest', readme);

test('stable documentation requires a complete version and rejects stale tagged links', () => {
  for (const ref of ['0.3.0-rc.3', 'v0.3.0-beta.2', 'v0.3.0-alpha.1']) {
    assert.equal(check('/blob/' + ref + '/API.md').length, 2);
    assert.equal(check('0.3.0 and ' + ref).length, 1);
  }
  for (const ref of ['v0.3.01', '10.3.0', 'v0.3.0.1', 'x0.3.0']) assert.equal(check(ref).length, 1);
  assert.deepEqual(check('/blob/v0.3.0/API.md'), []);
  assert.deepEqual(checkDocumentVersions('v0.3.0-rc.3 pnpm add welltaut@rc', '0.3.0-rc.3', 'rc', readme), []);
});

test('stable package installation examples cannot use prerelease tags', () => {
  for (const cmd of [
    'pnpm add @welltaut/core@rc',
    'npm install welltaut@beta',
    'yarn add react @welltaut/react@next',
  ]) {
    assert.equal(check('0.3.0\n' + cmd).length, 1);
  }
  assert.deepEqual(check('v0.3.0\npnpm add @welltaut/core@latest'), []);
});
