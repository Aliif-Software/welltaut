#!/usr/bin/env node
/**
 * Version-agnostic release hygiene gate for @welltaut/{core,json-schema,angular,react} and welltaut. Usage: node
 * scripts/verify-release.mjs
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';

import { renderChangelog } from './changelog.mjs';
import { checkDocumentVersions, prereleasePattern } from './release-documents.mjs';

const WORKSPACE_NODE_ENGINE = '^24.15.0 || ^26.0.0';
const CONSUMER_NODE_ENGINE = `^22.12.0 || ${WORKSPACE_NODE_ENGINE}`;
const ANGULAR_NODE_ENGINE = `^22.22.3 || ${WORKSPACE_NODE_ENGINE}`;
const PACKAGES = ['core', 'json-schema', 'angular', 'react', 'welltaut'];
const FORBIDDEN_CORE_IMPORTS = ['@angular/', 'react', 'react-dom'];
const REQUIRED_PARTIAL_IVY_SERVICE_DECLS = ['ɵɵngDeclareFactory', 'ɵɵngDeclareInjectable'];
const REQUIRED_PARTIAL_IVY_RUNTIME_DECLS = [
  ...REQUIRED_PARTIAL_IVY_SERVICE_DECLS,
  'ɵɵngDeclareComponent',
  'ɵɵngDeclareDirective',
];
const ANGULAR_RUNTIME_BUNDLES = new Map([
  ['dist/runtime.js', REQUIRED_PARTIAL_IVY_RUNTIME_DECLS],
  ['dist/runtime.mjs', []],
  ['dist/editors.mjs', []],
  ['dist/engine-service.mjs', REQUIRED_PARTIAL_IVY_SERVICE_DECLS],
  ['dist/history-service.mjs', REQUIRED_PARTIAL_IVY_SERVICE_DECLS],
  ['dist/form-service.mjs', REQUIRED_PARTIAL_IVY_SERVICE_DECLS],
  ['dist/form-ui.mjs', REQUIRED_PARTIAL_IVY_RUNTIME_DECLS],
]);
const ANGULAR_LIGHT_ENTRYPOINTS = [
  'dist/index.mjs',
  'dist/index.js',
  'dist/schema-transform.mjs',
  'dist/schema-transform.js',
];
const VERSIONED_DOC_FILES = [
  { relPath: 'README.md', label: 'README.md' },
  { relPath: 'API.md', label: 'API.md' },
  { relPath: 'ROADMAP.md', label: 'ROADMAP.md' },
  { relPath: 'SECURITY.md', label: 'SECURITY.md' },
  { relPath: 'CITATION.cff', label: 'CITATION.cff' },
  { relPath: 'docs/LIMITATIONS.md', label: 'docs/LIMITATIONS.md' },
  { relPath: 'docs/MIGRATION-0.3.md', label: 'docs/MIGRATION-0.3.md', allowHistoricalPrereleases: true },
  { relPath: 'llms.txt', label: 'llms.txt', allowHistoricalPrereleases: true },
  { relPath: 'packages/core/README.md', label: 'packages/core/README.md' },
  { relPath: 'packages/json-schema/README.md', label: 'packages/json-schema/README.md' },
  { relPath: 'packages/angular/README.md', label: 'packages/angular/README.md' },
  { relPath: 'packages/react/README.md', label: 'packages/react/README.md' },
  { relPath: 'packages/welltaut/README.md', label: 'packages/welltaut/README.md' },
];
const DEMO_VERSION_SOURCES = [
  { relPath: 'apps/shared/playground/constants.ts', label: 'apps/shared/playground/constants.ts' },
  {
    relPath: 'apps/angular/invoice-demo/src/app/app.component.ts',
    label: 'apps/angular/invoice-demo/src/app/app.component.ts',
  },
  {
    relPath: 'apps/site/src/App.tsx',
    label: 'apps/site/src/App.tsx',
  },
  {
    relPath: 'apps/react/invoice-demo/src/App.tsx',
    label: 'apps/react/invoice-demo/src/App.tsx',
  },
];
const BUNDLE_SIZE_TARGETS = [
  {
    label: '@welltaut/core (ESM, all root chunks)',
    relPath: 'packages/core/dist/index.mjs',
    exclude: ['adapter.mjs', 'adapter-internal.mjs'],
  },
  { label: '@welltaut/core (CJS)', relPath: 'packages/core/dist/index.js' },
  { label: '@welltaut/json-schema (ESM)', relPath: 'packages/json-schema/dist/index.mjs' },
  { label: '@welltaut/json-schema (CJS)', relPath: 'packages/json-schema/dist/index.js' },
  { label: '@welltaut/core/adapter (ESM)', relPath: 'packages/core/dist/adapter.mjs' },
  { label: '@welltaut/core/adapter (CJS)', relPath: 'packages/core/dist/adapter.js' },
  { label: 'Core shared symbols (ESM)', relPath: 'packages/core/dist/adapter-internal.mjs' },
  { label: 'Core shared symbols (CJS)', relPath: 'packages/core/dist/adapter-internal.js' },
  {
    label: '@welltaut/angular/runtime (ESM, all runtime chunks)',
    exclude: ['index.mjs', 'schema-transform.mjs'],
    relPath: 'packages/angular/dist/runtime.mjs',
  },
  { label: '@welltaut/react (ESM)', relPath: 'packages/react/dist/index.mjs' },
];
const SITE_CHUNK_BUDGET_BYTES = 500_000;

function verifyReactDemoChunkBudget() {
  const directory = path.join(root, 'apps/site/dist/assets');
  const chunks = fs.existsSync(directory)
    ? fs.readdirSync(directory).filter((filename) => filename.endsWith('.js'))
    : [];
  if (chunks.length === 0) {
    errors.push('Build the WellTaut site before verifying its chunk budget');
    return;
  }
  for (const chunk of chunks) {
    const bytes = fs.statSync(path.join(directory, chunk)).size;
    if (bytes > SITE_CHUNK_BUDGET_BYTES) {
      errors.push(
        `WellTaut site: ${chunk} is ${bytes} bytes and exceeds the ${SITE_CHUNK_BUDGET_BYTES}-byte chunk budget`,
      );
    }
  }
}

function formatBytesKb(bytes) {
  return `${(bytes / 1024).toFixed(2)} kB`;
}

function verifyDocumentVersions(targetVersion) {
  for (const { relPath, label, allowHistoricalPrereleases } of VERSIONED_DOC_FILES) {
    const fullPath = path.join(root, relPath);
    if (!fs.existsSync(fullPath)) {
      errors.push(`Missing versioned document: ${label}`);
      continue;
    }
    const content = fs.readFileSync(fullPath, 'utf8');
    for (const issue of checkDocumentVersions(content, targetVersion, EXPECTED_PUBLISH_TAG, {
      relPath,
      allowHistoricalPrereleases,
    })) {
      errors.push(`${label}: ${issue}`);
    }
  }
  for (const { relPath, label } of DEMO_VERSION_SOURCES) {
    const fullPath = path.join(root, relPath);
    if (!fs.existsSync(fullPath)) {
      errors.push(`Missing demo source file: ${label}`);
      continue;
    }
    const content = fs.readFileSync(fullPath, 'utf8');
    for (const match of content.matchAll(prereleasePattern)) {
      errors.push(
        `${label}: contains hardcoded "${match[0]}" version reference; read from @welltaut/core/package.json instead`,
      );
    }
  }
}

function reportBundleSizes() {
  console.log('\nPublished bundle sizes:');
  for (const { label, relPath, exclude } of BUNDLE_SIZE_TARGETS) {
    const fullPath = path.join(root, relPath);
    if (!fs.existsSync(fullPath)) continue;
    // Exclude sibling entry points and shared files. Compress each published chunk independently.
    const dir = path.dirname(fullPath);
    const files = exclude
      ? fs.readdirSync(dir).filter((file) => file.endsWith('.mjs') && !exclude.includes(file))
      : [path.basename(fullPath)];
    let bytes = 0;
    let compressed = 0;
    for (const file of files) {
      const raw = fs.readFileSync(path.join(dir, file));
      bytes += raw.length;
      compressed += zlib.gzipSync(raw, { level: 9 }).length;
    }
    console.log(`  - ${label}: ${formatBytesKb(bytes)} (${formatBytesKb(compressed)} gzipped)`);
  }
}

const root = process.cwd();
const errors = [];
const expectedChangelog = renderChangelog();

function resolveExpectedPublishTag(version) {
  if (typeof version !== 'string' || version.trim().length === 0) {
    return null;
  }
  if (!version.includes('-')) {
    return 'latest';
  }
  const tag = version.includes('-beta.') ? 'beta' : version.includes('-rc.') ? 'rc' : 'next';
  return /^0\.1\.[1-9]\d*-/.test(version) ? `${tag}-0.1` : tag;
}

function walkTsFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkTsFiles(full));
    } else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) {
      results.push(full);
    }
  }
  return results;
}

function collectExportTargets(exportsField) {
  const targets = [];
  if (!exportsField || typeof exportsField !== 'object') return targets;

  const visit = (node, label) => {
    if (typeof node === 'string') {
      targets.push({ label, relPath: node });
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((item, index) => visit(item, `${label}[${index}]`));
      return;
    }
    if (node && typeof node === 'object') {
      for (const [condition, condTarget] of Object.entries(node)) {
        visit(condTarget, `${label}.${condition}`);
      }
    }
  };

  for (const [subpath, target] of Object.entries(exportsField)) {
    visit(target, `exports["${subpath}"]`);
  }
  return targets;
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasForbiddenImport(content, pkgPrefix) {
  const escaped = escapeRegex(pkgPrefix);
  const boundary = pkgPrefix.endsWith('/') ? '' : '(?:/|[\'"])';
  const patterns = [
    new RegExp(`\\bfrom\\s+['"]${escaped}${boundary}`),
    new RegExp(`\\bimport\\s+['"]${escaped}${boundary}`),
    new RegExp(`\\bimport\\s*\\(\\s*['"]${escaped}${boundary}`),
    new RegExp(`\\brequire\\s*\\(\\s*['"]${escaped}${boundary}`),
  ];
  return patterns.some((pattern) => pattern.test(content));
}

function verifyPackedManifest(pkgDir, pkgName, isAdapter, targetVersion) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-release-pack-'));
  try {
    const output = execFileSync('pnpm', ['pack', '--pack-destination', tempDir], {
      cwd: pkgDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const tarballName = output
      .trim()
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.endsWith('.tgz'));
    if (!tarballName) {
      errors.push(`${pkgName}: failed to locate packed tarball from pnpm pack output`);
      return;
    }
    const tarballPath = path.isAbsolute(tarballName) ? tarballName : path.join(tempDir, path.basename(tarballName));
    const packedEntries = execFileSync('tar', ['-tf', tarballPath], {
      encoding: 'utf8',
    })
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    for (const requiredEntry of ['package/README.md', 'package/CHANGELOG.md']) {
      if (!packedEntries.includes(requiredEntry)) {
        errors.push(`${pkgName}: packed tarball is missing "${requiredEntry}"`);
      }
    }
    const declarationMaps = packedEntries.filter((entry) => /\.d\.[cm]?ts\.map$/.test(entry));
    if (declarationMaps.length > 0) {
      errors.push(
        `${pkgName}: packed tarball shipped broken declaration map(s) referencing excluded src files: ${declarationMaps.slice(0, 3).join(', ')}`,
      );
    }
    if (pkgName === 'welltaut') {
      for (const entry of [
        'package/index.js',
        'package/index.mjs',
        'package/index.d.ts',
        'package/index.d.mts',
        'package/adapter.js',
        'package/adapter.mjs',
        'package/adapter.d.ts',
        'package/adapter.d.mts',
      ]) {
        if (!packedEntries.includes(entry)) {
          errors.push(`${pkgName}: packed tarball is missing "${entry}"`);
        }
      }
    }
    if (packedEntries.includes('package/CHANGELOG.md')) {
      const packedChangelog = execFileSync('tar', ['-xOf', tarballPath, 'package/CHANGELOG.md'], {
        encoding: 'utf8',
      });
      if (packedChangelog !== expectedChangelog) {
        errors.push(`${pkgName}: packed CHANGELOG.md does not match the full release history`);
      }
      const headings = Array.from(packedChangelog.matchAll(/^## \[([^\]]+)\]/gm), (m) => m[1]);
      const unreleasedIdx = headings.indexOf('Unreleased');
      const firstReleaseHeading = unreleasedIdx >= 0 ? headings[unreleasedIdx + 1] : headings[0];
      if (firstReleaseHeading !== targetVersion) {
        errors.push(
          `${pkgName}: packed CHANGELOG.md must list "## [${targetVersion}]" as the first release section after "## [Unreleased]" (found: ${firstReleaseHeading ?? 'none'})`,
        );
      }
    }

    const packedManifestRaw = execFileSync('tar', ['-xOf', tarballPath, 'package/package.json'], {
      encoding: 'utf8',
    });
    const packedManifest = JSON.parse(packedManifestRaw);

    for (const section of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
      const deps = packedManifest[section];
      if (!deps || typeof deps !== 'object') continue;
      for (const [depName, spec] of Object.entries(deps)) {
        if (typeof spec === 'string' && spec.includes('workspace:')) {
          errors.push(`${pkgName}: packed ${section}["${depName}"] leaked unresolved specifier "${spec}"`);
        }
      }
    }

    if (pkgName === '@welltaut/json-schema') {
      if (
        packedManifest.dependencies?.['@welltaut/core'] !== `^${targetVersion}` ||
        Object.keys(packedManifest.dependencies ?? {}).length !== 1 ||
        Object.keys(packedManifest.peerDependencies ?? {}).length ||
        Object.keys(packedManifest.optionalDependencies ?? {}).length
      ) {
        errors.push(`${pkgName}: expected @welltaut/core@^${targetVersion} as the only runtime dependency`);
      }
      for (const ext of ['mjs', 'js', 'd.ts', 'd.mts']) {
        if (!packedEntries.includes('package/dist/index.' + ext)) {
          errors.push(`${pkgName}: missing dist/index.${ext}`);
        }
      }
    }
    if (isAdapter) {
      const specs = [
        packedManifest.dependencies?.['@welltaut/core'],
        packedManifest.peerDependencies?.['@welltaut/core'],
      ].filter((spec) => spec !== undefined);
      if (!specs.length) errors.push(`${pkgName}: missing packed @welltaut/core dependency`);
      for (const resolvedCore of specs)
        if (resolvedCore !== targetVersion && resolvedCore !== `^${targetVersion}`) {
          errors.push(
            `${pkgName}: packed @welltaut/core dependency must resolve to ${targetVersion} or ^${targetVersion} (found: ${resolvedCore})`,
          );
        }
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

async function verifyAngularPartialIvyArtifacts(angularDir) {
  for (const [relPath, declarations] of ANGULAR_RUNTIME_BUNDLES) {
    const fullPath = path.join(angularDir, relPath);
    if (!fs.existsSync(fullPath)) {
      errors.push(`@welltaut/angular: missing runtime bundle "${relPath}"`);
      continue;
    }
    const content = fs.readFileSync(fullPath, 'utf8');
    for (const decl of declarations) {
      if (!content.includes(decl)) {
        errors.push(`@welltaut/angular: "${relPath}" is missing partial Ivy declaration "${decl}"`);
      }
    }
  }

  const engineDtsPath = path.join(angularDir, 'dist/services/wt-engine.service.d.ts');
  if (!fs.existsSync(engineDtsPath)) {
    errors.push('@welltaut/angular: missing "dist/services/wt-engine.service.d.ts"');
  } else {
    const dts = fs.readFileSync(engineDtsPath, 'utf8');
    for (const sym of ['ɵfac', 'ɵprov']) {
      if (!dts.includes(sym)) {
        errors.push(`@welltaut/angular: "dist/services/wt-engine.service.d.ts" is missing "${sym}"`);
      }
    }
  }

  const formDtsPath = path.join(angularDir, 'dist/components/wt-form.component.d.ts');
  if (!fs.existsSync(formDtsPath)) {
    errors.push('@welltaut/angular: missing "dist/components/wt-form.component.d.ts"');
  } else {
    const dts = fs.readFileSync(formDtsPath, 'utf8');
    if (!dts.includes('ɵcmp')) {
      errors.push('@welltaut/angular: "dist/components/wt-form.component.d.ts" is missing "ɵcmp"');
    }
  }

  for (const relPath of ANGULAR_LIGHT_ENTRYPOINTS) {
    const fullPath = path.join(angularDir, relPath);
    if (!fs.existsSync(fullPath)) {
      errors.push(`@welltaut/angular: missing entrypoint bundle "${relPath}"`);
      continue;
    }
    const content = fs.readFileSync(fullPath, 'utf8');
    if (content.includes('@angular/core') || hasForbiddenImport(content, '@angular/')) {
      errors.push(`@welltaut/angular: "${relPath}" must not reference @angular/core or @angular/*`);
    }
  }

  // Run Angular's official partial-Ivy Babel linker resolved from packages/angular
  try {
    const angularRequire = createRequire(path.join(angularDir, 'package.json'));
    const linkerBabelUrl = pathToFileURL(angularRequire.resolve('@angular/compiler-cli/linker/babel')).href;
    const compilerCliUrl = pathToFileURL(angularRequire.resolve('@angular/compiler-cli')).href;
    const { createEs2015LinkerPlugin } = await import(linkerBabelUrl);
    const { ConsoleLogger, LogLevel, NodeJSFileSystem } = await import(compilerCliUrl);

    let babel;
    try {
      babel = angularRequire('@babel/core');
    } catch {
      const demoRequire = createRequire(path.join(root, 'apps/angular/invoice-demo', 'package.json'));
      const angularBuildPath = demoRequire.resolve('@angular/build');
      babel = createRequire(angularBuildPath)('@babel/core');
    }

    const linkerPlugin = createEs2015LinkerPlugin({
      fileSystem: new NodeJSFileSystem(),
      logger: new ConsoleLogger(LogLevel.error),
      sourceMapping: false,
    });
    for (const relPath of ANGULAR_RUNTIME_BUNDLES.keys()) {
      const fullPath = path.join(angularDir, relPath);
      if (!fs.existsSync(fullPath)) continue;
      const code = fs.readFileSync(fullPath, 'utf8');
      const result = babel.transformSync(code, {
        filename: fullPath,
        plugins: [linkerPlugin],
        compact: false,
      });
      if (!result?.code || result.code.includes('ɵɵngDeclare')) {
        errors.push(`@welltaut/angular: Angular linker left unlinked ɵɵngDeclare calls in "${relPath}"`);
      }
    }
  } catch (err) {
    errors.push(
      `@welltaut/angular: Angular partial Ivy linker verification failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

async function verifyEdgeDecimalArtifact() {
  try {
    const workerPath = path.join(root, 'apps/edge/rules-api/dist/index.mjs');
    if (!fs.existsSync(workerPath)) {
      errors.push('Missing Edge Worker bundle. Run pnpm --filter @welltaut/edge-rules-api run build.');
      return;
    }
    const { default: worker } = await import(pathToFileURL(workerPath).href);
    const response = await worker.request('/evaluate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        items: [
          {
            description: 'Exact consumer check',
            quantity: 4,
            unitPrice: '100000000000000000001.25',
          },
        ],
      }),
    });
    const result = await response.json();
    if (response.status !== 200 || result.values?.['items[0].lineTotal'] !== '400000000000000000005') {
      errors.push(`Edge Worker exact decimal response failed (HTTP ${response.status}): ${JSON.stringify(result)}`);
    }
  } catch (error) {
    errors.push(`Edge Worker smoke check failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const rootPkgPath = path.join(root, 'package.json');
if (!fs.existsSync(rootPkgPath)) {
  errors.push(`Missing ${rootPkgPath}`);
} else {
  const rootManifest = JSON.parse(fs.readFileSync(rootPkgPath, 'utf8'));
  if (rootManifest.engines?.node !== WORKSPACE_NODE_ENGINE) {
    errors.push(
      `root package.json: expected engines.node "${WORKSPACE_NODE_ENGINE}", found "${rootManifest.engines?.node}"`,
    );
  }
}

const corePkgPath = path.join(root, 'packages', 'core', 'package.json');
if (!fs.existsSync(corePkgPath)) {
  console.error(`Release verification failed: missing ${corePkgPath}`);
  process.exit(1);
}
const coreManifest = JSON.parse(fs.readFileSync(corePkgPath, 'utf8'));
const TARGET_VERSION = coreManifest.version;
const EXPECTED_PUBLISH_TAG = resolveExpectedPublishTag(TARGET_VERSION);

if (!TARGET_VERSION || !EXPECTED_PUBLISH_TAG) {
  console.error(`Release verification failed: invalid core package version "${TARGET_VERSION}"`);
  process.exit(1);
}

for (const pkg of PACKAGES) {
  const pkgDir = path.join(root, 'packages', pkg);
  const pkgJsonPath = path.join(pkgDir, 'package.json');
  if (!fs.existsSync(pkgJsonPath)) {
    errors.push(`Missing ${pkgJsonPath}`);
    continue;
  }

  const manifest = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
  if (manifest.version !== TARGET_VERSION) {
    errors.push(`${manifest.name}: expected version ${TARGET_VERSION}, found ${manifest.version}`);
  }

  if (pkg === 'react' || pkg === 'angular') {
    const validCssSideEffects =
      Array.isArray(manifest.sideEffects) &&
      manifest.sideEffects.length > 0 &&
      manifest.sideEffects.every((entry) => typeof entry === 'string' && entry.endsWith('.css'));
    if (!validCssSideEffects) {
      errors.push(
        `${manifest.name}: expected CSS-only "sideEffects" array (e.g. ["*.css"]), found ${JSON.stringify(manifest.sideEffects)}`,
      );
    }
  } else if (manifest.sideEffects !== false) {
    errors.push(`${manifest.name}: expected "sideEffects": false for clean tree-shaking`);
  }

  const configuredTag = manifest.publishConfig?.tag;
  const tagMatches =
    EXPECTED_PUBLISH_TAG === 'latest'
      ? configuredTag === 'latest' || configuredTag === undefined
      : configuredTag === EXPECTED_PUBLISH_TAG;
  if (!tagMatches) {
    errors.push(
      `${manifest.name}: expected publishConfig.tag "${EXPECTED_PUBLISH_TAG}" for version ${TARGET_VERSION}, found "${configuredTag}"`,
    );
  }

  if (!manifest.exports) {
    errors.push(`${manifest.name}: missing "exports" map`);
  } else {
    if (manifest.exports['./package.json'] !== './package.json') {
      errors.push(`${manifest.name}: exports["./package.json"] must be "./package.json"`);
    }
    for (const { label, relPath } of collectExportTargets(manifest.exports)) {
      const fullPath = path.resolve(pkgDir, relPath);
      if (!fs.existsSync(fullPath)) {
        errors.push(`${manifest.name}: missing ${label} target "${relPath}"`);
      }
    }
  }

  const expectedNode = pkg === 'angular' ? ANGULAR_NODE_ENGINE : CONSUMER_NODE_ENGINE;
  if (manifest.engines?.node !== expectedNode) {
    errors.push(`${manifest.name}: expected engines.node "${expectedNode}", found "${manifest.engines?.node}"`);
  }

  if (pkg !== 'core') {
    const depCore = manifest.dependencies?.['@welltaut/core'];
    const peerCore = manifest.peerDependencies?.['@welltaut/core'];
    if (!depCore && !peerCore) {
      errors.push(`${manifest.name}: missing @welltaut/core dependency declaration`);
    }
  }

  verifyPackedManifest(pkgDir, manifest.name, pkg !== 'core', TARGET_VERSION);
}

await verifyAngularPartialIvyArtifacts(path.join(root, 'packages', 'angular'));
await verifyEdgeDecimalArtifact();
verifyReactDemoChunkBudget();
verifyDocumentVersions(TARGET_VERSION);

// Strict zero-framework boundary check in packages/core/src
const coreSrcDir = path.join(root, 'packages', 'core', 'src');
for (const file of walkTsFiles(coreSrcDir)) {
  const content = fs.readFileSync(file, 'utf8');
  for (const forbidden of FORBIDDEN_CORE_IMPORTS) {
    if (hasForbiddenImport(content, forbidden)) {
      errors.push(`Framework leak in ${path.relative(root, file)}: references "${forbidden}"`);
    }
  }
}

if (errors.length > 0) {
  console.error(`${TARGET_VERSION} release verification failed:\n`);
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}

console.log(
  `All ${PACKAGES.length} packages passed ${TARGET_VERSION} (tag: ${EXPECTED_PUBLISH_TAG}) release hygiene, doc version sync, and Angular partial Ivy checks.`,
);
reportBundleSizes();
