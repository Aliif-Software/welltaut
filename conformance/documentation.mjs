import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { current, pages, root } from '../apps/docs/src/catalog.mjs';
import { languages, readExample, snippets } from '../apps/docs/src/examples.mjs';

const dir = mkdtempSync(join(tmpdir(), 'welltaut docs '));
const sdk = join(dir, 'sdk');
const python = process.env.WT_WASMTIME_PYTHON || 'python3';
const invoice = '24.98\n37.47';
const guides = pages().filter((page) => page.path.startsWith('apps/docs/content/'));
const samples = (syntax, kind) =>
  guides.flatMap(({ slug, source }) =>
    snippets(source)
      .filter((block) => block.syntax === syntax && block.kind === kind)
      .map(({ code, title }) => ({ code, slug, title })),
  );

// Check names in the releases themselves. Adding a method should also give
// readers a way to find it, even when no getting-started program uses it.
function checkReference(slug, symbols) {
  const { source } = guides.find((guide) => guide.slug === slug + '-api');
  const documented = new Set(source.match(/[A-Za-z_]\w*/g));
  const names = new Set(symbols);
  const missing = [...names].filter((name) => !documented.has(name));
  assert.ok(names.size > 0, slug + ' public symbol list is empty');
  assert.deepEqual(missing, [], slug + ' reference misses public names');
  console.log(slug + ' reference covers ' + names.size + ' distinct names.');
}

function verifyOutput(slug, output) {
  if (slug === 'state') {
    const [inputs, total] = output.split('\n');
    assert.deepEqual(JSON.parse(inputs), { order: { qty: 3 } });
    assert.equal(Number(total), 15);
    return;
  }
  const expected = {
    transactions: ['37.47', '24.98', '37.47', '24.98'],
    validation: [false, true],
    collections: [1, 30, 20],
    extensions: [30],
  };
  const lines = output.split('\n');
  assert.deepEqual(
    slug === 'transactions' ? lines : lines.map((line) => JSON.parse(line.toLowerCase())),
    expected[slug],
    slug,
  );
}
const env = {
  ...process.env,
  npm_config_cache: join(dir, 'npm-cache'),
  NUGET_PACKAGES: join(dir, 'nuget-cache'),
  DOTNET_CLI_HOME: join(dir, 'dotnet'),
  DOTNET_CLI_TELEMETRY_OPTOUT: '1',
  DOTNET_NOLOGO: '1',
  DOTNET_CLI_USE_MSBUILD_SERVER: '0',
};

function run(bin, args, cwd = sdk, vars = env) {
  try {
    return execFileSync(bin, args, { cwd, env: vars, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
      .replaceAll('\r\n', '\n')
      .trim();
  } catch (error) {
    if (error.stdout) console.error(error.stdout);
    throw error;
  }
}

function typescript({ file, program, blocks }) {
  const pkg = `npm/welltaut-core-${current}.tgz`;
  const published = run('tar', ['-xOf', pkg, 'package/README.md']);
  assert.equal(published, readFileSync(join(sdk, 'bindings/typescript/README.md'), 'utf8').trim());
  const archives = ['core', 'json-schema', 'angular', 'react'].map(
    (name) => './npm/welltaut-' + name + '-' + current + '.tgz',
  );
  run('npm', [
    'install',
    '--offline',
    '--no-audit',
    '--no-fund',
    '--legacy-peer-deps',
    '--ignore-scripts',
    ...archives,
  ]);
  writeFileSync(join(sdk, file), program);
  const tsc = fileURLToPath(new URL('../packages/core/node_modules/typescript/bin/tsc', import.meta.url));
  const check = () =>
    run(process.execPath, [
      tsc,
      '--ignoreConfig',
      '--strict',
      '--noEmit',
      '--target',
      'es2022',
      '--module',
      'nodenext',
      file,
    ]);
  check();
  assert.equal(run(process.execPath, [file]), invoice);
  for (const { slug, code } of samples('ts', 'example')) {
    const name = slug + '.mts';
    writeFileSync(join(sdk, name), code);
    verifyOutput(slug, run(process.execPath, [name]));
  }
  run(process.execPath, [
    tsc,
    '--ignoreConfig',
    '--strict',
    '--noEmit',
    '--target',
    'es2022',
    '--module',
    'nodenext',
    ...samples('ts', 'example').map(({ slug }) => slug + '.mts'),
  ]);
  const preview = blocks.find(({ title }) => title === 'Preview a change').code;
  writeFileSync(
    join(sdk, file),
    program.replace('console.log(engine.dispatch', preview + '\nconsole.log(engine.dispatch'),
  );
  check();
  assert.equal(run(process.execPath, [file]), '24.98\n37.47\n24.98\n37.47');
}

// Type-check the exact UI examples against the extracted tarballs, resolving
// framework peers from the same demo projects that exercise them in the browser.
function integrations() {
  const peers = [
    ['angular', ['@angular', 'rxjs']],
    ['react', ['react', 'react-dom', '@types']],
  ];
  for (const [host, names] of peers) {
    const from = join(root, 'apps', host, 'invoice-demo/node_modules');
    for (const name of names) symlinkSync(join(from, name), join(sdk, 'node_modules', name), 'dir');
  }
  const files = [];
  for (const lang of ['ts', 'tsx']) {
    for (const { slug, code } of samples(lang)) {
      const path = slug + '.' + lang;
      files.push(path);
      writeFileSync(join(sdk, path), code);
    }
  }
  const compilerOptions = {
    target: 'ES2022',
    module: 'ESNext',
    moduleResolution: 'bundler',
    jsx: 'react-jsx',
    experimentalDecorators: true,
    strict: true,
    skipLibCheck: true,
    noEmit: true,
  };
  writeFileSync(
    join(sdk, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions,
      angularCompilerOptions: { strictTemplates: true },
      files,
    }),
  );
  run(join(root, 'node_modules/.bin/ngc'), ['-p', 'tsconfig.json']);
  const schema = samples('ts').find((entry) => entry.slug === 'json-schema');
  writeFileSync(join(sdk, 'schema.mts'), schema.code);
  assert.equal(run(process.execPath, ['schema.mts']), '24.98');
  const wasm = samples('js').find((entry) => entry.slug === 'webassembly');
  writeFileSync(join(sdk, 'quote.mjs'), wasm.code);
  assert.equal(run(process.execPath, ['quote.mjs']), '24.98');
  console.log('Angular templates, React TSX, JSON Schema and standalone WebAssembly examples passed.');
}

function pythonGuide({ blocks }) {
  const wheel = `python/welltaut-${current}-py3-none-any.whl`;
  const target = join(dir, 'site-packages');
  run('uv', ['pip', 'install', '--offline', '--no-deps', '--no-cache', '--python', python, '--target', target, wheel]);
  const metadata = readFileSync(join(target, `welltaut-${current}.dist-info/METADATA`), 'utf8').replaceAll(
    '\r\n',
    '\n',
  );
  const inspect = `import welltaut as wt
print(*wt.__all__, sep="\\n")
for api in (wt.WtEngine, wt.ReadonlyEngineView, wt.Runtime, wt.Plugin):
    for name in vars(api):
        if not name.startswith("_"):
            print(name)`;
  checkReference('python', run(python, ['-B', '-c', inspect], sdk, { ...env, PYTHONPATH: target }).split('\n'));
  const installed = metadata.slice(metadata.indexOf('\n\n') + 2).trim();
  assert.equal(installed, readFileSync(join(sdk, 'bindings/python/README.md'), 'utf8').trim());
  for (const { code, title, slug } of [
    ...blocks.filter((block) => block.syntax === 'python'),
    ...samples('python', 'example'),
  ]) {
    const output = run(python, ['-B', '-c', code], sdk, { ...env, PYTHONPATH: target });
    if (slug) verifyOutput(slug, output);
    else assert.equal(output, title === 'Calculate an invoice' ? invoice : '', title);
  }
}

function dotnet({ file, blocks, program }) {
  const nupkg = `nuget/WellTaut.${current}.nupkg`;
  const readme = run(python, [
    '-c',
    'import zipfile,sys; print(zipfile.ZipFile(sys.argv[1]).read("README.md").decode())',
    nupkg,
  ]);
  assert.equal(readme, readFileSync(join(sdk, 'bindings/dotnet/README.md'), 'utf8').trim());
  const app = join(dir, 'Invoice');
  run('dotnet', ['new', 'console', '-o', app, '--no-restore']);
  run('dotnet', ['add', 'package', 'WellTaut', '--version', current, '--source', join(sdk, 'nuget')], app);
  writeFileSync(
    join(app, file),
    `using WellTaut;
using System.Reflection;
var api = typeof(WtEngine).Assembly.GetExportedTypes();
foreach(var type in api) Console.WriteLine(type.Name);
foreach(var type in new[] {typeof(WtEngine), typeof(IReadOnlyEngineView), typeof(WtRuntime), typeof(Session), typeof(IWtPlugin), typeof(EngineCommand)}) {
    var flags = BindingFlags.Public | BindingFlags.DeclaredOnly | BindingFlags.Static;
    if (type != typeof(EngineCommand)) flags |= BindingFlags.Instance;
    foreach(var method in type.GetMethods(flags).Where(m => !m.IsSpecialName)) Console.WriteLine(method.Name);
    foreach(var prop in type.GetProperties(flags)) Console.WriteLine(prop.Name);
}`,
  );
  checkReference(
    'dotnet',
    run('dotnet', ['run', '--no-restore', '--no-launch-profile', '--disable-build-servers'], app).split('\n'),
  );
  const expected = new Map([
    ['Calculate an invoice', invoice],
    ['Stateless calculations', '10'],
    ['When to use WtRuntime', '15'],
    ['Register an extension', '17.0\nFalse'],
    ['Read and exchange data', '24.98\n37.47\n37.47'],
    ['NativeAOT and trimming', '24.98'],
    ['Async validators', 'In use'],
    ['Direct session requests', '20.0'],
  ]);
  for (const { code, syntax, title } of blocks) {
    if (syntax !== 'cs') continue;
    const source =
      title === 'Read and exchange data'
        ? program.replace('engine.SetValue', code + '\nConsole.WriteLine(proposedTotal);\nengine.SetValue')
        : code;
    writeFileSync(join(app, file), source);
    const output = run(
      'dotnet',
      ['run', '--no-restore', '--no-launch-profile', '--disable-build-servers', '-p:TreatWarningsAsErrors=true'],
      app,
    );
    assert.equal(output, expected.get(title), title);
    expected.delete(title);
  }
  assert.equal(expected.size, 0, 'Missing C# program');
  for (const { slug, code } of samples('cs', 'example')) {
    writeFileSync(join(app, file), code);
    verifyOutput(
      slug,
      run(
        'dotnet',
        ['run', '--no-restore', '--no-launch-profile', '--disable-build-servers', '-p:TreatWarningsAsErrors=true'],
        app,
      ),
    );
  }
  const json = blocks.find(({ syntax }) => syntax === 'json').code.trim();
  const simple = blocks.find(({ title }) => title === 'Stateless calculations').code;
  writeFileSync(join(app, file), simple.replace(/""".*"""u8/, '"""' + json + '"""u8'));
  assert.equal(run('dotnet', ['run', '--no-restore', '--no-launch-profile', '--disable-build-servers'], app), '10');
}

function c({ file, program, blocks }) {
  const header = readFileSync(join(sdk, 'bindings/c/welltaut_extensions.h'), 'utf8');
  const functions = [
    ...header.matchAll(/^(?:bool |uint64_t |(?:const )?(?:char|wt_json|wt_engine|wt_view) \*|void )(wt_\w+)\(/gm),
  ];
  checkReference(
    'c',
    functions.map((match) => match[1]),
  );
  const cc = process.env.CC || 'cc';
  const prefix = process.env.JSON_C_PREFIX ?? ['/opt/homebrew/opt/json-c', '/usr/local/opt/json-c'].find(existsSync);
  const flags = ['-std=c11', '-Wall', '-Wextra', '-Wpedantic', '-Werror', '-Ibindings/c', '-I.'];
  const sources = readdirSync(join(sdk, 'bindings/c'))
    .filter((name) => name.endsWith('.c'))
    .map((name) => 'bindings/c/' + name);
  const origin = process.platform === 'darwin' ? '@loader_path' : '$ORIGIN';
  for (const { code, slug } of [{ code: program }, ...samples('c', 'example')]) {
    writeFileSync(join(sdk, file), code);
    run(cc, [
      ...flags,
      file,
      ...sources,
      ...(prefix ? ['-I' + join(prefix, 'include'), '-L' + join(prefix, 'lib')] : []),
      '-ljson-c',
      './welltaut.native',
      '-Wl,-rpath,' + origin,
      '-o',
      'invoice',
    ]);
    const output = run('./invoice', []);
    if (slug) verifyOutput(slug, output);
    else assert.equal(output, invoice);
  }
  for (const { code, syntax } of blocks) {
    if (syntax !== 'c' || code === program) continue;
    writeFileSync(join(sdk, 'snippet.c'), code);
    run(cc, [...flags, '-fsyntax-only', 'snippet.c']);
  }
}

try {
  const archive = `welltaut-sdk-${current}-${process.platform}-${process.arch}.tar.gz`;
  run('tar', ['-xzf', join(root, 'build/blood', archive)], dir);
  const guide = readFileSync(join(sdk, 'README.md'), 'utf8');
  for (const [, href] of guide.matchAll(/\]\(([^)\s]+)\)/g)) {
    if (href.startsWith('https://')) continue;
    const path = href.split('#')[0];
    assert.ok(!path.startsWith('..') && existsSync(join(sdk, path)), 'Broken SDK link ' + href);
  }
  const tests = { typescript, python: pythonGuide, dotnet, c };
  for (const language of languages) {
    const example = readExample(sdk, language);
    assert.deepEqual(
      example,
      readExample(root, language),
      'Rebuild the SDK after changing the ' + language.title + ' guide',
    );
    tests[language.id](example);
    console.log(language.title + ' guide passed against the extracted SDK.');
  }
  integrations();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
