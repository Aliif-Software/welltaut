import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function runNativeCommands(sequence, example, nativeFile, directory, prefix) {
  const paths = await Promise.all(
    sequence.map(async (op, i) => {
      const path = join(directory, prefix + i + '.json');
      await writeFile(path, JSON.stringify(op));
      return path;
    }),
  );
  const output = execFileSync('dotnet', [example, nativeFile, '--session', ...paths], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const results = output
    .trim()
    .split(/\r?\n/)
    .map((row) => JSON.parse(row));
  assert.equal(results.length, sequence.length);
  return results;
}
