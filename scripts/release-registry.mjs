import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const registry = 'https://registry.npmjs.org';
const packageNames = ['@welltaut/core', '@welltaut/json-schema', '@welltaut/react', '@welltaut/angular', 'welltaut'];
const requestTimeoutMs = 10_000;
const pollIntervalMs = 30_000;
const maxChecks = 60;

export async function getPublishedPackage(name, version, request = fetch) {
  const url = `${registry}/${encodeURIComponent(name)}/${encodeURIComponent(version)}`;
  const response = await request(url, { signal: AbortSignal.timeout(requestTimeoutMs) });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`npm returned ${response.status} for ${name}@${version}`);
  const data = await response.json();
  if (data.name !== name || data.version !== version || !data.dist?.tarball) {
    throw new Error(`npm returned unexpected package metadata for ${name}@${version}`);
  }
  return data;
}

export async function stagePackage({ name, version, tag, tarball }, stage, request = fetch) {
  const published = await getPublishedPackage(name, version, request);
  if (!published) {
    await stage(tarball, tag);
    return 'staged';
  }

  const integrity = `sha512-${createHash('sha512').update(readFileSync(tarball)).digest('base64')}`;
  if (published.dist.integrity !== integrity) {
    throw new Error(`Published package ${name}@${version} differs from this release tarball`);
  }
  return 'already published';
}

export async function findUnpublishedPackages(version, request = fetch) {
  const published = await Promise.all(
    packageNames.map((name) => getPublishedPackage(name, version, request)),
  );
  return packageNames.filter((_, index) => published[index] === null);
}

export async function waitForPublishedPackages(
  version,
  {
    request = fetch,
    checks = maxChecks,
    pause = () => setTimeout(pollIntervalMs),
    log = console.log,
  } = {},
) {
  for (let check = 1; check <= checks; check += 1) {
    try {
      const missing = await findUnpublishedPackages(version, request);
      if (missing.length === 0) return;
      log(`Awaiting npm publication of ${version} for ${missing.join(', ')}`);
    } catch (error) {
      log(`Could not check npm publication for ${version}: ${error.message}`);
    }
    if (check < checks) await pause();
  }
  throw new Error(
    `npm release ${version} is incomplete. Approve the remaining packages and rerun the failed job.`,
  );
}

function npmStage(tarball, tag) {
  const result = spawnSync(
    'npm',
    ['stage', 'publish', tarball, '--access', 'public', '--tag', tag],
    {
      stdio: 'inherit',
    },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`npm stage publish failed for ${tarball}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, first, version, tag, tarball] = process.argv.slice(2);
  if (command === 'stage' && packageNames.includes(first) && version && tag && tarball) {
    const result = await stagePackage({ name: first, version, tag, tarball }, npmStage);
    console.log(`${first}@${version} ${result}`);
  } else if (command === 'wait' && first) {
    await waitForPublishedPackages(first);
  } else {
    throw new Error(
      'Use release-registry.mjs stage <package> <version> <tag> <tarball> or wait <version>',
    );
  }
}
