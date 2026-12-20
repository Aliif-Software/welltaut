import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const check = fileURLToPath(new URL('./check-file-length.mjs', import.meta.url));

test('file length counts each file once, reports at 600 lines and fails above 800', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'wt-file-length-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  function fixture(name, lines, ending = '\n') {
    const path = join(cwd, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '// line\r\n'.repeat(lines - 1) + 'last' + ending);
  }
  const run = () => spawnSync(process.execPath, [check], { cwd, encoding: 'utf8' });

  fixture('packages/core/src/small.ts', 599);
  fixture('apps/react/demo/src/view.tsx', 600, '');
  fixture('apps/shared/playground/overlap.ts', 600);
  fixture('packages/core/tests/limit.spec.ts', 800);
  fixture('packages/core/dist/generated.mjs', 801);
  const accepted = run();
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.doesNotMatch(accepted.stdout, /small\.ts|generated\.mjs/);
  assert.match(accepted.stdout, /view\.tsx has 600 lines/);
  assert.equal(accepted.stdout.match(/overlap\.ts has 600 lines/g)?.length, 1);
  assert.match(accepted.stdout, /limit\.spec\.ts has 800 lines/);
  assert.match(accepted.stdout, /Checked 4 files\. 3 have 600 or more lines\. 0 exceed 800\./);

  fixture('scripts/large.mjs', 801, '');
  const rejected = run();
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /large\.mjs has 801 lines/);
});
