import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { verifyLazyBundle } from './blood-lazy.mjs';
import { verifyConsumerBundles } from './consumer-bundles.mjs';
import { consumerEsmSmokeScript, consumerCjsSmokeScript } from './consumer-runtime.mjs';
import { consumerTsSource, verifyMigrationDiagnostics } from './consumer-types.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

const packageDirs = [
  'packages/core',
  'packages/json-schema',
  'packages/angular',
  'packages/react',
  'packages/welltaut',
];
const expectedRepositoryUrl = 'https://github.com/Aliif-Software/welltaut';
const consumerTempPrefix = 'wt-consumer-';
const consumerSmokeOk = 'PASS';

const consumerPeerPackages = [
  'react@19.3.1',
  'react-dom@19.3.1',
  '@types/react@19.3.3',
  '@types/react-dom@19.3.0',
  '@angular/core@22.3.0',
  '@angular/common@22.3.0',
  '@angular/compiler@22.3.0',
  '@angular/forms@22.3.0',
  'rxjs@7.8.2',
  'typescript@6.0.3',
  'jsdom@31.0.1',
];

function assertFileExists(pkgName, label, relPath, pkgDir) {
  const fullPath = path.resolve(pkgDir, relPath);
  if (!fs.existsSync(fullPath)) {
    throw new Error(`[verify-pack] ${pkgName}: missing ${label} target "${relPath}" (${fullPath})`);
  }
}

function packWorkspacePackage(relPkgDir, destDir) {
  const pkgDir = path.resolve(rootDir, relPkgDir);
  const output = execFileSync(
    'pnpm',
    ['--config.verify-deps-before-run=false', 'pack', '--pack-destination', destDir],
    {
      cwd: pkgDir,
      encoding: 'utf8',
    },
  );
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const lastLine = lines[lines.length - 1];
  if (!lastLine) {
    throw new Error(`[verify-pack] Failed to locate packed tarball for ${relPkgDir}`);
  }
  return path.isAbsolute(lastLine) ? lastLine : path.resolve(pkgDir, lastLine);
}

function packAndLint(tempDir, env) {
  const tarballs = packageDirs.map((relPkgDir) => packWorkspacePackage(relPkgDir, tempDir));
  // Check exactly what will be installed, including pnpm's rewritten workspace dependencies.
  const binDir = path.join(rootDir, 'node_modules', '.bin');
  for (const tarball of tarballs) {
    const options = { cwd: rootDir, env, stdio: 'inherit' };
    execFileSync(path.join(binDir, 'publint'), [tarball, '--strict', '--level', 'warning'], options);
    execFileSync(path.join(binDir, 'attw'), [tarball, '--profile', 'strict'], options);
  }
  return tarballs;
}

function checkIsolatedConsumerInstall(packed, options) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), consumerTempPrefix));
  const cleanEnv = { ...process.env };
  delete cleanEnv.NODE_PATH;
  try {
    const tarballs = packed ?? packAndLint(tempDir, cleanEnv);
    fs.writeFileSync(
      path.join(tempDir, 'package.json'),
      JSON.stringify({ name: 'wt-isolated-consumer', version: '0.0.0', private: true }, null, 2),
      'utf8',
    );

    execFileSync(
      'npm',
      ['install', '--prefix', tempDir, ...consumerPeerPackages, '--ignore-scripts', '--no-audit', '--no-fund'],
      { cwd: tempDir, stdio: 'pipe', env: cleanEnv },
    );

    execFileSync('npm', ['install', '--prefix', tempDir, ...tarballs, '--ignore-scripts', '--no-audit', '--no-fund'], {
      cwd: tempDir,
      stdio: 'pipe',
      env: cleanEnv,
    });

    const consumer = createRequire(path.join(tempDir, 'package.json'));
    const compiler = consumer.resolve('@welltaut/json-schema/package.json');
    const coreId = '@welltaut/core/package.json';
    if (createRequire(compiler).resolve(coreId) !== consumer.resolve(coreId)) {
      throw new Error('[verify-pack] The compiler and consumer must resolve the same Core installation');
    }
    const expectedRange = `^${consumer(coreId).version}`;
    if (consumer(compiler).dependencies?.['@welltaut/core'] !== expectedRange) {
      throw new Error(`[verify-pack] Expected the compiler to declare @welltaut/core@${expectedRange}`);
    }
    for (const name of [
      '@welltaut/core',
      '@welltaut/json-schema',
      '@welltaut/react',
      '@welltaut/angular',
      'welltaut',
    ]) {
      const installedPath = path.join(tempDir, 'node_modules', name);
      if (fs.lstatSync(installedPath).isSymbolicLink()) {
        throw new Error(`[verify-pack] Unexpected symlink for ${name}`);
      }
      checkPackageTargets(installedPath);
      // Package builds exclude sources and disable declaration maps in both formats.
      for (const file of fs.readdirSync(installedPath, { recursive: true })) {
        if (/^node_modules[\\/]/.test(file)) continue;
        if (name === '@welltaut/json-schema' && /(?:^|[\\/])(?:tests|benchmarks|src)(?:[\\/]|$)/.test(file)) {
          throw new Error('[verify-pack] Compiler test or source leakage: ' + file);
        }
        if ((name === '@welltaut/angular' || name === '@welltaut/react') && /\.(?:[cm]?js|d\.[cm]?ts)$/.test(file)) {
          const source = fs.readFileSync(path.join(installedPath, file), 'utf8');
          if (source.includes('@welltaut/internal-focus')) {
            throw new Error(`[verify-pack] ${name} leaks the private focus workspace in ${file}`);
          }
        }
        if ((name === '@welltaut/core' || name === '@welltaut/json-schema') && /\.[cm]?js$/.test(file)) {
          const code = fs.readFileSync(path.join(installedPath, file), 'utf8');
          if (/\bRegExp\s*\(/.test(code)) {
            throw new Error(`[verify-pack] Unexpected RegExp constructor in ${file}`);
          }
        }
        if (/\.d\.[cm]?ts\.map$/.test(file)) {
          throw new Error(`[verify-pack] ${name} ships an unexpected declaration map: ${file}`);
        }
        if (/\.d\.[cm]?ts$/.test(file)) {
          const declaration = fs.readFileSync(path.join(installedPath, file), 'utf8');
          if (/^\s*\/\/[#@]\s*sourceMappingURL=/m.test(declaration)) {
            throw new Error(`[verify-pack] ${name} ships a dangling declaration map reference: ${file}`);
          }
        }
      }
    }

    // Force declaration emit in each resolution mode so leaked private types fail the build.
    verifyConsumerBundles(tempDir, options);
    if (options?.blood) verifyLazyBundle(tempDir);

    const tscBin = path.join(tempDir, 'node_modules', 'typescript', 'bin', 'tsc');
    for (const [resolution, module, extensions] of [
      ['bundler', 'ESNext', ['ts']],
      ['NodeNext', 'NodeNext', ['mts', 'cts']],
    ]) {
      const files = extensions.map((ext) => 'consumer-check.' + ext);
      const lazyTypes = options?.blood
        ? "\nimport { preloadEngine } from '@welltaut/core/lazy';\nexport const loadEngine: () => Promise<void> = preloadEngine;\n"
        : '';
      for (const file of files) fs.writeFileSync(path.join(tempDir, file), consumerTsSource + lazyTypes);
      const config = path.join(tempDir, 'tsconfig.' + resolution + '.json');
      const outDir = resolution + '-types';
      fs.writeFileSync(
        config,
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module,
            moduleResolution: resolution,
            jsx: 'react-jsx',
            strict: true,
            skipLibCheck: false,
            noUncheckedSideEffectImports: true,
            declaration: true,
            emitDeclarationOnly: true,
            outDir,
          },
          files,
        }),
      );
      execFileSync(process.execPath, [tscBin, '-p', config], {
        cwd: tempDir,
        stdio: 'inherit',
        env: cleanEnv,
      });
      for (const ext of extensions) {
        assertFileExists(resolution, 'declaration', 'consumer-check.d.' + ext, path.join(tempDir, outDir));
      }
    }

    verifyMigrationDiagnostics(tempDir, tscBin, cleanEnv);

    // Run ESM smoke strictly inside tempDir with zero NODE_PATH fallback.
    const esmScriptPath = path.join(tempDir, 'smoke-esm.mjs');
    fs.writeFileSync(esmScriptPath, consumerEsmSmokeScript, 'utf8');
    const esmResult = execFileSync('node', [esmScriptPath], {
      cwd: tempDir,
      encoding: 'utf8',
      env: cleanEnv,
    }).trim();
    if (esmResult !== consumerSmokeOk) {
      throw new Error(`[verify-pack] isolated ESM consumer smoke returned "${esmResult}"`);
    }

    // Run CJS smoke strictly inside tempDir with zero NODE_PATH fallback.
    const cjsScriptPath = path.join(tempDir, 'smoke-cjs.cjs');
    fs.writeFileSync(cjsScriptPath, consumerCjsSmokeScript, 'utf8');
    const cjsResult = execFileSync('node', [cjsScriptPath], {
      cwd: tempDir,
      encoding: 'utf8',
      env: cleanEnv,
    }).trim();
    if (cjsResult !== consumerSmokeOk) {
      throw new Error(`[verify-pack] isolated CJS consumer smoke returned "${cjsResult}"`);
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function checkPackageTargets(pkgDir) {
  const pkgJsonPath = path.join(pkgDir, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));

  if (pkg.repository?.url !== expectedRepositoryUrl) {
    throw new Error(`[verify-pack] ${pkg.name}: repository.url must be "${expectedRepositoryUrl}" for npm provenance`);
  }

  if (pkg.name === '@welltaut/json-schema') {
    for (const ext of ['mjs', 'js']) {
      const entry = path.join(pkgDir, 'dist', 'index.' + ext);
      const code = fs.readFileSync(entry, 'utf8');
      const { sources } = JSON.parse(fs.readFileSync(entry + '.map', 'utf8'));
      const external = ext === 'mjs' ? /from\s*["']@welltaut\/core["']/ : /require\(\s*["']@welltaut\/core["']\s*\)/;
      if (
        !external.test(code) ||
        sources.length === 0 ||
        sources.some((source) => !/^\.\.\/src\/[\w/-]+\.ts$/.test(source)) ||
        /\b(?:ajv|vitest|fast-check|decimal\.js|@jsonforms)\b/i.test(code)
      ) {
        throw new Error('[verify-pack] Compiler must externalize Core and contain only production sources: ' + entry);
      }
    }
  }

  if (pkg.main) assertFileExists(pkg.name, 'main', pkg.main, pkgDir);
  if (pkg.module) assertFileExists(pkg.name, 'module', pkg.module, pkgDir);
  if (pkg.types) assertFileExists(pkg.name, 'types', pkg.types, pkgDir);

  if (pkg.exports?.['./package.json'] !== './package.json') {
    throw new Error(`[verify-pack] ${pkg.name}: exports["./package.json"] must be "./package.json"`);
  }

  const verifyExportTarget = (label, target) => {
    if (typeof target === 'string') {
      assertFileExists(pkg.name, label, target, pkgDir);
      return;
    }
    if (target && typeof target === 'object') {
      for (const [condition, condTarget] of Object.entries(target)) {
        verifyExportTarget(`${label}.${condition}`, condTarget);
      }
    }
  };

  if (pkg.exports && typeof pkg.exports === 'object') {
    for (const [subpath, target] of Object.entries(pkg.exports)) {
      verifyExportTarget(`exports["${subpath}"]`, target);
    }
  }
}

async function main() {
  if (process.argv[2] === '--consumer' || process.argv[2] === '--blood-consumer') {
    const packed = process.argv.slice(3).map((file) => path.resolve(file));
    if (packed.length !== packageDirs.length) throw new Error('Expected all five package tarballs');
    checkIsolatedConsumerInstall(packed, { blood: process.argv[2] === '--blood-consumer' });
    process.stdout.write(`[verify-pack] Node ${process.version} isolated ESM and CJS consumer checks passed.\n`);
    return;
  }
  for (const relPkgDir of packageDirs) {
    checkPackageTargets(path.resolve(rootDir, relPkgDir));
  }

  // React styles are self-contained and exported for isolated consumers.
  const reactPkg = JSON.parse(fs.readFileSync(path.resolve(rootDir, 'packages/react/package.json'), 'utf8'));
  if (!reactPkg.exports?.['./styles.css']) {
    throw new Error('[verify-pack] @welltaut/react does not export ./styles.css');
  }
  const stylesPath = path.resolve(rootDir, 'packages/react/styles.css');
  if (!fs.existsSync(stylesPath)) {
    throw new Error('[verify-pack] @welltaut/react styles.css is missing');
  }
  const styles = fs.readFileSync(stylesPath, 'utf8');
  if (!styles.includes('--wt-color-danger')) {
    throw new Error('[verify-pack] styles.css does not define --wt-* tokens');
  }
  const angularPkg = JSON.parse(fs.readFileSync(path.resolve(rootDir, 'packages/angular/package.json'), 'utf8'));
  if (!angularPkg.exports?.['./styles.css']) {
    throw new Error('[verify-pack] @welltaut/angular does not export ./styles.css');
  }
  const angularStylesPath = path.resolve(rootDir, 'packages/angular/styles.css');
  if (!fs.existsSync(angularStylesPath)) {
    throw new Error('[verify-pack] @welltaut/angular styles.css is missing');
  }
  const angularStyles = fs.readFileSync(angularStylesPath, 'utf8');
  if (
    !angularStyles.includes('.wt-input') ||
    !angularStyles.includes('.wt-node-root') ||
    angularStyles.includes('.wt-collection-table')
  ) {
    throw new Error(
      '[verify-pack] @welltaut/angular styles.css is missing component classes or retains removed collection table styles',
    );
  }
  const reactUiDir = path.resolve(rootDir, 'packages/react/src/ui');
  for (const file of fs.readdirSync(reactUiDir)) {
    if (!file.endsWith('.tsx')) continue;
    const source = fs.readFileSync(path.join(reactUiDir, file), 'utf8');
    if (source.includes('var(--color-')) {
      throw new Error(`[verify-pack] ${file} references unshipped --color-* tokens`);
    }
  }

  // Smoke check @welltaut/core CJS + ESM
  const coreCjs = require(path.resolve(rootDir, 'packages/core/dist/index.js'));
  const coreEsm = await import(pathToFileURL(path.resolve(rootDir, 'packages/core/dist/index.mjs')).href);
  for (const [format, mod] of [
    ['CJS', coreCjs],
    ['ESM', coreEsm],
  ]) {
    const engine = new mod.WtEngine();
    const validation = new mod.WtValidation(engine);
    engine.compile({
      a: { value: 2 },
      b: { value: 3 },
      sum: { rule: 'a + b', validations: [{ rule: 'value > 0', message: 'positive' }] },
    });
    const node = engine.getBlackboard().get('sum');
    if (!node || node.kind !== 'value' || node.value !== 5 || !validation.validateField('sum').valid) {
      throw new Error(`[verify-pack] @welltaut/core ${format} smoke evaluation failed`);
    }
    validation.destroy();
    engine.destroy();
  }

  // Smoke check unscoped welltaut re-exports CJS + ESM
  const unscopedCjs = require(path.resolve(rootDir, 'packages/welltaut/index.js'));
  const unscopedEsm = await import(pathToFileURL(path.resolve(rootDir, 'packages/welltaut/index.mjs')).href);
  const unscopedAdapterCjs = require(path.resolve(rootDir, 'packages/welltaut/adapter.js'));
  const unscopedAdapterEsm = await import(pathToFileURL(path.resolve(rootDir, 'packages/welltaut/adapter.mjs')).href);
  for (const [format, mod] of [
    ['CJS', unscopedCjs],
    ['ESM', unscopedEsm],
  ]) {
    if (typeof mod.WtEngine !== 'function' || typeof mod.WtValidation !== 'function') {
      throw new Error(`[verify-pack] welltaut ${format} missing expected re-exports`);
    }
  }
  for (const [format, mod] of [
    ['@welltaut/core/adapter CJS', require(path.resolve(rootDir, 'packages/core/dist/adapter.js'))],
    [
      '@welltaut/core/adapter ESM',
      await import(pathToFileURL(path.resolve(rootDir, 'packages/core/dist/adapter.mjs')).href),
    ],
    ['welltaut/adapter CJS', unscopedAdapterCjs],
    ['welltaut/adapter ESM', unscopedAdapterEsm],
  ]) {
    if (
      typeof mod.captureFunctionRegistryRollback !== 'function' ||
      typeof mod.subscribeToDraftChanges !== 'function' ||
      typeof mod.compileWithExtensions !== 'function' ||
      typeof mod.hasValidationRule !== 'function'
    ) {
      throw new Error(`[verify-pack] ${format} missing expected adapter exports`);
    }
  }

  // Smoke check @welltaut/react CJS + ESM
  const reactCjs = require(path.resolve(rootDir, 'packages/react/dist/index.js'));
  const reactEsm = await import(pathToFileURL(path.resolve(rootDir, 'packages/react/dist/index.mjs')).href);
  for (const [format, mod] of [
    ['CJS', reactCjs],
    ['ESM', reactEsm],
  ]) {
    for (const exportName of ['useWtEngine', 'useWtField', 'WtForm', 'WtField']) {
      if (typeof mod[exportName] !== 'function') {
        throw new Error(`[verify-pack] @welltaut/react ${format} missing export "${exportName}"`);
      }
    }
  }

  // Smoke check @welltaut/angular default + schema-transform + runtime CJS + ESM
  const ngCjs = require(path.resolve(rootDir, 'packages/angular/dist/index.js'));
  const ngEsm = await import(pathToFileURL(path.resolve(rootDir, 'packages/angular/dist/index.mjs')).href);
  const ngTransformCjs = require(path.resolve(rootDir, 'packages/angular/dist/schema-transform.js'));
  const ngTransformEsm = await import(
    pathToFileURL(path.resolve(rootDir, 'packages/angular/dist/schema-transform.mjs')).href
  );
  for (const [format, mod] of [
    ['CJS (default)', ngCjs],
    ['ESM (default)', ngEsm],
    ['CJS (schema-transform)', ngTransformCjs],
    ['ESM (schema-transform)', ngTransformEsm],
  ]) {
    if (typeof mod.SchemaTransform !== 'function') {
      throw new Error(`[verify-pack] @welltaut/angular ${format} missing SchemaTransform export`);
    }
    const tx = new mod.SchemaTransform();
    const res = tx.transform({
      version: '1.0',
      fields: { x: { type: 'number', value: 1, visibility: { rule: 'x > 0' } } },
    });
    if (!res.coreSchema.x?.visibility) {
      throw new Error(`[verify-pack] @welltaut/angular ${format} SchemaTransform dropped visibility`);
    }
  }

  await import('@angular/compiler');
  const ngRuntimeEsm = await import(pathToFileURL(path.resolve(rootDir, 'packages/angular/dist/runtime.mjs')).href);
  for (const exportName of ['WtEngineService', 'WtFormService', 'provideWtForm']) {
    if (typeof ngRuntimeEsm[exportName] !== 'function') {
      throw new Error(`[verify-pack] @welltaut/angular ESM (runtime) missing export "${exportName}"`);
    }
  }
  execFileSync(
    'node',
    [
      '-e',
      "require('@angular/compiler'); const m = require('./dist/runtime.js'); for (const k of ['WtEngineService', 'WtFormService', 'provideWtForm']) { if (typeof m[k] !== 'function') process.exit(1); }",
    ],
    { cwd: path.resolve(rootDir, 'packages/angular'), stdio: 'pipe' },
  );

  // Smoke check dual-package CJS/ESM interop for WtValidation(WtEngine) via shared Symbol.for key.
  const coreCjsInterop = require(path.resolve(rootDir, 'packages/core/dist/index.js'));
  const coreEsmInterop = await import(pathToFileURL(path.resolve(rootDir, 'packages/core/dist/index.mjs')).href);
  const wtCjsInterop = require(path.resolve(rootDir, 'packages/welltaut/index.js'));
  const wtEsmInterop = await import(pathToFileURL(path.resolve(rootDir, 'packages/welltaut/index.mjs')).href);
  for (const [label, EngineCtor, ValidationCtor] of [
    ['core CJS validation + ESM engine', coreEsmInterop.WtEngine, coreCjsInterop.WtValidation],
    ['core ESM validation + CJS engine', coreCjsInterop.WtEngine, coreEsmInterop.WtValidation],
    ['welltaut CJS validation + ESM engine', wtEsmInterop.WtEngine, wtCjsInterop.WtValidation],
    ['welltaut ESM validation + CJS engine', wtCjsInterop.WtEngine, wtEsmInterop.WtValidation],
  ]) {
    const engine = new EngineCtor();
    const validation = new ValidationCtor(engine);
    engine.compile({
      x: {
        value: '',
        validations: [{ rule: coreEsmInterop.ValidationRuleName.Required, message: 'req' }],
      },
    });
    if (validation.validateField('x').valid !== false) {
      throw new Error(`[verify-pack] Dual-package interop failed for ${label}`);
    }
    validation.destroy();
    engine.destroy();
  }

  for (const [label, Left, Right] of [
    ['core ESM vs CJS', coreEsmInterop, coreCjsInterop],
    ['core CJS vs ESM', coreCjsInterop, coreEsmInterop],
    ['welltaut ESM vs CJS', wtEsmInterop, wtCjsInterop],
    ['welltaut CJS vs ESM', wtCjsInterop, wtEsmInterop],
  ]) {
    const proto = new Right.WtProtocolError(Right.ErrorCode.InvalidCommand, 'bad');
    const dec = new Right.DecimalError(Right.ErrorCode.EvalNumericOverflow, 'overflow');
    if (!(proto instanceof Left.WtProtocolError)) {
      throw new Error(`[verify-pack] Cross-format WtProtocolError instanceof failed for ${label}`);
    }
    if (dec.name !== 'DecimalError' || !(dec instanceof Left.DecimalError)) {
      throw new Error(`[verify-pack] Cross-format DecimalError instanceof failed for ${label}`);
    }
  }

  checkIsolatedConsumerInstall();

  console.log('[verify-pack] All tarball lint, export, CJS/ESM smoke and isolated consumer checks passed.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
