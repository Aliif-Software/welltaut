import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  findUnpublishedPackages,
  getPublishedPackage,
  stagePackage,
  waitForPublishedPackages,
} from './release-registry.mjs';

const version = '0.2.0-alpha.2';
const core = '@welltaut/core';

function packageResponse(name, integrity) {
  return Response.json({
    name,
    version,
    dist: { tarball: 'https://registry.npmjs.org/tarball', integrity },
  });
}

function missingPackage() {
  return new Response(null, { status: 404 });
}

test('looks up the exact public version and only treats 404 as unpublished', async () => {
  const expectedUrl = `https://registry.npmjs.org/%40welltaut%2Fcore/${version}`;
  assert.equal(
    await getPublishedPackage(core, version, async (url) => {
      assert.equal(url, expectedUrl);
      return missingPackage();
    }),
    null,
  );
  await assert.rejects(
    getPublishedPackage(core, version, async () => new Response(null, { status: 503 })),
    /npm returned 503/,
  );
  await assert.rejects(
    getPublishedPackage(core, version, async () => packageResponse('other')),
    /unexpected package metadata/,
  );
});

test('stages an absent package and resumes a published match without staging again', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'welltaut-registry-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const tarball = join(directory, 'core.tgz');
  const content = 'test release artifact';
  writeFileSync(tarball, content);
  const integrity = `sha512-${createHash('sha512').update(content).digest('base64')}`;
  const options = { name: core, version, tag: 'next', tarball };
  const stage = t.mock.fn();

  assert.equal(await stagePackage(options, stage, missingPackage), 'staged');
  assert.deepEqual(stage.mock.calls[0].arguments, [tarball, 'next']);
  assert.equal(
    await stagePackage(options, stage, () => packageResponse(core, integrity)),
    'already published',
  );
  await assert.rejects(
    stagePackage(options, stage, () => packageResponse(core, 'different')),
    /differs from this release tarball/,
  );
  assert.equal(stage.mock.callCount(), 1);
});

test('waits for every package to be public before allowing the GitHub release', async (t) => {
  let pending = true;
  const delayed = ['@welltaut/json-schema', '@welltaut/angular'];
  const request = (url) => {
    const name = decodeURIComponent(new URL(url).pathname.split('/')[1]);
    return delayed.includes(name) && pending ? missingPackage() : packageResponse(name);
  };
  const pause = t.mock.fn(() => {
    pending = false;
  });
  const log = t.mock.fn();
  assert.deepEqual(await findUnpublishedPackages(version, request), delayed);
  await assert.rejects(
    waitForPublishedPackages(version, { request, checks: 1, pause, log }),
    /release .* is incomplete/,
  );
  assert.equal(pause.mock.callCount(), 0);
  await waitForPublishedPackages(version, { request, checks: 2, pause, log });
  assert.equal(pause.mock.callCount(), 1);
});
