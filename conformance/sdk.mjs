import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { extensionTrace, checkCBindings, checkPythonBindings } from './extensions.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const out = join(root, 'build/blood');
const dir = await mkdtemp(join(tmpdir(), 'welltaut SDK '));
const sdk = join(dir, 'sdk');
const { version, tarballs } = JSON.parse(await readFile(join(out, 'packages/manifest.json'), 'utf8'));
const filename = 'welltaut-sdk-' + version + '-' + process.platform + '-' + process.arch + '.tar.gz';
const env = {
  ...process.env,
  DOTNET_CLI_HOME: join(dir, 'dotnet'),
  DOTNET_CLI_TELEMETRY_OPTOUT: '1',
  DOTNET_NOLOGO: '1',
};
const run = (bin, args) => execFileSync(bin, args, { cwd: sdk, env, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
const replies = (bin, args) =>
  run(bin, args)
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));

try {
  execFileSync('tar', ['-xzf', join(out, filename)], { cwd: dir });
  const checksums = (await readFile(join(sdk, 'SHA256SUMS'), 'utf8')).trim().split('\n');
  const expected = new Map(checksums.map((line) => [line.slice(66), line.slice(0, 64)]));
  for (const entry of await readdir(sdk, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    assert.ok(entry.isFile());
    const path = join(entry.parentPath, entry.name);
    const name = path.slice(sdk.length + 1);
    if (name === 'SHA256SUMS') continue;
    const actual = createHash('sha256')
      .update(await readFile(path))
      .digest('hex');
    assert.equal(actual, expected.get(name), name);
    expected.delete(name);
  }
  assert.equal(expected.size, 0, 'Missing files in the SDK archive');
  assert.deepEqual((await readdir(join(sdk, 'npm'))).sort(), [...tarballs].sort());
  assert.deepEqual(await readdir(join(sdk, 'python')), ['welltaut-' + version + '-py3-none-any.whl']);
  assert.deepEqual(await readdir(join(sdk, 'nuget')), ['WellTaut.' + version + '.nupkg']);
  const metadata = JSON.parse(await readFile(join(sdk, 'manifest.json'), 'utf8'));
  const local = JSON.parse(await readFile(join(out, 'native.json'), 'utf8'));
  const matrix = process.env.WT_NATIVE_MATRIX;
  const hostDir = matrix ? join(matrix, local.rid) : out;
  const host = JSON.parse(await readFile(join(hostDir, 'native.json'), 'utf8'));
  assert.equal(host.rid, local.rid);
  assert.equal(host.source, local.source);
  assert.deepEqual(await readFile(join(sdk, 'welltaut.h')), await readFile(join(hostDir, 'welltaut.h')));
  if (matrix) assert.deepEqual(metadata.runtimes, (await readdir(matrix)).sort());
  assert.equal(metadata.version, version);
  assert.equal(metadata.rid, host.rid);
  assert.equal(metadata.source, host.source);
  assert.equal(metadata.cpu, 'generic');
  assert.equal(
    createHash('sha256')
      .update(await readFile(join(sdk, 'welltaut.native')))
      .digest('hex'),
    host.sha256,
  );
  const others = metadata.runtimes.filter((rid) => rid !== host.rid);
  if (others.length) assert.deepEqual((await readdir(join(sdk, 'native'))).sort(), others);

  // Repack a separate copy so consumer checks still use the original files.
  const copy = join(dir, 'copy');
  const repacked = join(dir, 'repacked.tar.gz');
  await cp(sdk, copy, { recursive: true });
  for (const folder of ['bindings/dotnet/obj', 'examples/blood/bin']) {
    await mkdir(join(copy, folder), { recursive: true });
    await writeFile(join(copy, folder, 'local.cache'), 'design-time output');
  }
  run('python3', ['-B', join(root, 'scripts/archive-blood-sdk.py'), copy, repacked]);
  assert.ok((await readFile(repacked)).equals(await readFile(join(out, filename))), 'SDK archive changed on repack');

  const commands = (await readdir(join(sdk, 'examples/blood/commands')))
    .sort()
    .map((name) => 'examples/blood/commands/' + name);
  const sample = 'examples/blood/invoice.json';
  const invoice = replies(process.execPath, ['examples/blood/invoice.mjs', 'welltaut.wasm', sample]);
  const session = replies(process.execPath, ['examples/blood/session.mjs', 'welltaut.wasm', ...commands]);
  assert.equal(invoice[0].values.total, '89.96');
  assert.deepEqual(
    session.map((r) => (r.ok ? (r.values ?? r.state.values).total : r.code)),
    ['0', '43.73', '103.7', '43.73', '0', '43.73', 'WT_READONLY_COMPUTED_FIELD', '43.73'],
  );
  assert.equal(session[3].state.version, 2);
  assert.equal(session[7].revision, 4);
  const trace = await extensionTrace(join(sdk, 'examples/blood/extensions.json'));
  run('python3', [join(root, 'conformance/verify-wheel.py'), sdk]);
  if (process.env.WT_WASMTIME_PYTHON) {
    const python = process.env.WT_WASMTIME_PYTHON;
    const host = 'examples/blood/wasmtime_host.py';
    // Exercise UTF-8 byte lengths and the short-buffer retry in both hosts.
    const large = join(dir, 'large.json');
    const label = 'دقيق İstanbul 𝄞 '.repeat(4000);
    await writeFile(large, JSON.stringify({ inputs: { label }, rules: { again: 'label' } }));
    const [largeReply] = replies(process.execPath, ['examples/blood/invoice.mjs', 'welltaut.wasm', large]);
    assert.equal(largeReply.values.again, label);
    assert.deepEqual(replies(python, [host, '--calculate', 'welltaut.wasm', sample, large]), [...invoice, largeReply]);
    assert.deepEqual(replies(python, [host, 'welltaut.wasm', ...commands]), session);
    checkPythonBindings({ python, sdk, dir, env, trace, version });
    console.log('Python and JavaScript agreed on the invoice and all session replies using the same WASM file.');
  } else {
    console.log('Verified the Python wheel. Set WT_WASMTIME_PYTHON to run the Python integration tests.');
  }

  const origin = process.platform === 'darwin' ? '@loader_path' : '$ORIGIN';
  run(process.env.CC || 'cc', [
    '-std=c11',
    '-Wall',
    '-Wextra',
    '-Werror',
    '-I.',
    'examples/blood/session.c',
    './welltaut.native',
    '-Wl,-rpath,' + origin,
    '-o',
    'session',
  ]);
  assert.deepEqual(replies('./session', commands), session);
  checkCBindings({ run, origin, trace });

  // Build the same consumer using just the extracted NuGet package, with a
  // clean package cache and no project reference or network package feed.
  await cp(join(sdk, 'examples/blood'), join(dir, 'client'), { recursive: true });
  const project = join(dir, 'client/Invoice.csproj');
  const source = await readFile(project, 'utf8');
  const consumer = source.replace(
    /<ProjectReference [^>]+\/>/,
    '<PackageReference Include="WellTaut" Version="' + version + '" />',
  );
  assert.notEqual(consumer, source);
  await writeFile(project, consumer);
  // Prefer the target SDK so a newer SDK will not need to download .NET 9
  // targeting packs into the deliberately empty consumer cache.
  const targetSdk = run('dotnet', ['--list-sdks']).match(/^9\.\d+\.\d+/m);
  if (targetSdk) {
    await writeFile(
      join(dir, 'global.json'),
      JSON.stringify({ sdk: { version: targetSdk[0], rollForward: 'latestFeature' } }),
    );
  }
  const build = join(dir, 'managed');
  const buildConsumer = (file, ...options) =>
    run('dotnet', [
      'build',
      file,
      '--source',
      join(sdk, 'nuget'),
      '--artifacts-path',
      build,
      '--disable-build-servers',
      '-m:1',
      '-p:NuGetAudit=false',
      '-p:RestorePackagesPath=' + join(dir, 'cache'),
      ...options,
      '-v:q',
    ]);
  buildConsumer(project);
  const app = [join(build, 'bin/Invoice/debug/Invoice.dll'), './welltaut.native'];
  assert.deepEqual(replies('dotnet', [...app, sample]), invoice);
  assert.deepEqual(replies('dotnet', [...app, '--session', ...commands]), session);
  run('dotnet', [...app, '--functions']);
  run('dotnet', [...app, '--async']);
  assert.deepEqual(replies('dotnet', [...app, '--extensions', 'examples/blood/extensions.json']), [trace]);
  const guards = join(dir, 'guards');
  await mkdir(guards);
  await cp(join(root, 'conformance/ExtensionGuards.cs'), join(guards, 'Program.cs'));
  await writeFile(join(guards, 'Guards.csproj'), consumer);
  buildConsumer(join(guards, 'Guards.csproj'));
  const transport = join(dir, 'managed-transport.native');
  run(process.env.CC || 'cc', [
    '-std=c11',
    '-Wall',
    '-Wextra',
    '-Werror',
    '-Wpedantic',
    '-I.',
    '-fPIC',
    process.platform === 'darwin' ? '-dynamiclib' : '-shared',
    join(root, 'conformance/managed-transport.c'),
    '-o',
    transport,
  ]);
  run('dotnet', [join(build, 'bin/Guards/debug/Guards.dll'), './welltaut.native', transport]);
  const direct = join(dir, 'direct');
  await mkdir(direct);
  for (const name of ['NativeConsumer.cs', 'NativeConsumer.csproj']) {
    await cp(join(root, 'conformance', name), join(direct, name));
  }
  buildConsumer(join(direct, 'NativeConsumer.csproj'), '-p:ConsumerTarget=net9.0');
  const managedOnly = join(build, 'bin/NativeConsumer/debug/NativeConsumer.dll');
  // Run outside the extracted SDK. Native asset discovery must use NuGet.
  assert.match(execFileSync('dotnet', [managedOnly], { cwd: direct, env, encoding: 'utf8' }), /consumer passed/);
  console.log('Installed .NET consumer passed without JSON reflection or a library path.');
  console.log('Plugin lifecycle, staged edits, validation, history, subscriptions and failure paths passed.');

  // Type-check with library checks enabled so dangling declaration imports fail.
  await writeFile(
    join(sdk, 'consumer.mts'),
    [
      "import { createRuntime, type Command } from './bindings/typescript/calculate.mjs';",
      'declare const module: WebAssembly.Module;',
      'const session = createRuntime(module).createSession();',
      'const command = { export: null } satisfies Command;',
      'const result = session.execute(command);',
      'if (result.ok) result.state.version satisfies 2;',
      'session.dispose();',
    ].join('\n'),
  );
  run(join(root, 'packages/core/node_modules/.bin/tsc'), [
    '--ignoreConfig',
    '--strict',
    '--noEmit',
    '--target',
    'es2022',
    '--module',
    'nodenext',
    'consumer.mts',
  ]);
  console.log(
    'Verified',
    checksums.length,
    'SDK files. C, NuGet and WebAssembly agreed on',
    commands.length,
    'commands.',
  );
} finally {
  await rm(dir, { recursive: true, force: true });
}
