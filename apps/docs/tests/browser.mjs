import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

import { chromium } from 'playwright';

import { buildDocs } from '../build.mjs';
import { preview } from '../serve.mjs';
import { current, pagePath, pages, previous, root } from '../src/catalog.mjs';
import { workbookContrast } from './workbook-contrast.mjs';

const require = createRequire(import.meta.url);
const output = join(root, 'apps/docs/dist');
const demo = process.argv[2] ? resolve(process.argv[2]) : join(root, 'apps/site/dist');
assert.ok(
  existsSync(join(demo, 'index.html')),
  'Build the WellTaut site first (pnpm --filter @welltaut/site run build)',
);
await buildDocs(output);

const browser = await chromium.launch();
const server = preview(demo, demo).listen(0, '127.0.0.1');
const auditFailures = new Map();
const errors = [];
async function audit(page, name) {
  if (!(await page.evaluate(() => Boolean(window.axe))))
    await page.addScriptTag({ path: require.resolve('axe-core/axe.min.js') });
  const violations = await page.evaluate(async () => {
    const report = await window.axe.run();
    return report.violations.map((rule) => ({
      id: rule.id,
      targets: rule.nodes.map((node) => node.target[0]).slice(0, 2),
      detail: rule.nodes[0].failureSummary,
    }));
  });
  for (const issue of violations) if (!auditFailures.has(issue.id)) auditFailures.set(issue.id, { name, ...issue });
}

async function searchLabel(context, platform, shortcut) {
  const page = await context.newPage();
  await page.addInitScript((value) => Object.defineProperty(navigator, 'platform', { value }), platform);
  await page.goto('/docs');
  await page.getByRole('heading', { level: 1 }).waitFor();
  const trigger = page.getByRole('button', { name: 'Search ' + shortcut, exact: true });
  assert.equal(await trigger.locator('kbd').innerText(), shortcut);
  await audit(page, 'search button on ' + platform);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'Search documentation', exact: true }).click();
  await page.getByRole('combobox').waitFor();
  await page.close();
}

async function interactive(page) {
  await page.goto('/docs');
  const value = page.locator('.invoice output');
  const quantity = page.getByLabel('Quantity', { exact: true });
  assert.equal(await value.innerText(), '24.98');
  await page.getByRole('button', { name: 'Increase quantity' }).click();
  assert.equal(await value.innerText(), '37.47');
  await quantity.fill('13');
  assert.equal(await quantity.getAttribute('aria-invalid'), 'true');
  assert.equal(await page.locator('[data-play]').getAttribute('href'), null);
  await page.getByRole('button', { name: 'Reset' }).click();
  assert.equal(await quantity.inputValue(), '2');
  await quantity.fill('3');
  await page.getByRole('tab', { name: 'TypeScript' }).focus();
  await page.keyboard.press('ArrowRight');
  const program = page.getByRole('tabpanel');
  assert.match(await program.innerText(), /engine.set_value/);
  await program.getByRole('button', { name: 'Copy invoice.py' }).click();
  assert.equal(
    await page.evaluate(() => navigator.clipboard.readText()),
    await program.locator('code').first().textContent(),
  );
  await page.getByRole('link', { name: 'Install for Python' }).click();
  await page.waitForURL('**/docs/getting-started?lang=python#install');
  await page.getByRole('heading', { name: 'Install WellTaut' }).waitFor();
  assert.match(await page.getByRole('tabpanel').innerText(), /pip install/);
  assert.equal(await page.getByRole('tab', { name: 'Python' }).getAttribute('aria-selected'), 'true');
  await page.getByRole('tab', { name: '.NET' }).click();
  assert.match(await page.getByRole('tabpanel').innerText(), /dotnet add package WellTaut/);
  await page.getByRole('link', { name: 'View program' }).click();
  await page.waitForURL('**/docs?lang=dotnet#run-the-invoice');
  await page.getByRole('heading', { name: 'First calculation' }).waitFor();
  assert.match(await page.getByRole('tabpanel').innerText(), /new WtEngine/);
  await page.getByRole('link', { name: 'Copy versioned link' }).click();
  await page
    .waitForFunction(
      (suffix) => navigator.clipboard.readText().then((t) => t.endsWith(suffix)),
      '/docs/' + current + '?lang=dotnet#run-the-invoice',
    )
    .catch(async () => {
      assert.ok(
        (await page.evaluate(() => navigator.clipboard.readText())).endsWith(
          '/docs/' + current + '?lang=dotnet#run-the-invoice',
        ),
      );
    });
  await page.keyboard.press('Control+k');
  const box = page.getByRole('combobox');
  await box.fill('set_value');
  const first = page.getByRole('option').first();
  await first.waitFor();
  assert.match(await first.getAttribute('href'), /python-api#set-value/);
  await page.keyboard.press('ArrowDown');
  assert.equal(await box.getAttribute('aria-activedescendant'), 'result-1');
  await audit(page, 'search');
  await box.fill('querywhichhasnomatches');
  assert.match(await page.locator('.search-status').innerText(), /No matches/);
  await page.keyboard.press('Escape');
  await box.waitFor({ state: 'hidden' });
  await page.keyboard.press('/');
  await box.fill('withPreview');
  await page.keyboard.press('Enter');
  await page.waitForURL('**/docs/engine#withpreview');
  const sigTarget = page.locator('#withpreview[data-wt-target="true"]');
  await sigTarget.waitFor();
  assert.match(await sigTarget.textContent(), /withPreview<Result>/);
  const clearance = await sigTarget.evaluate((el) => {
    const toolbar = el.closest('.code').querySelector('.code-tools');
    return el.getBoundingClientRect().top - toolbar.getBoundingClientRect().bottom;
  });
  assert.ok(clearance >= 0, 'The selected signature must clear the sticky code controls');
  // Reload once to clear the in-memory search cache, then hold back the first index until Enter.
  await page.reload();
  const firstRequest = Promise.withResolvers();
  await page.route('**/docs/assets/search-*.json', (route) => firstRequest.resolve(route), { times: 1 });
  await page.keyboard.press('/');
  await box.fill('WT_READONLY_COMPUTED_FIELD');
  await page.keyboard.press('Enter');
  await (await firstRequest.promise).continue();
  await page.waitForURL('**/docs/errors#wt-readonly-computed-field');
  const errTarget = page.locator('#wt-readonly-computed-field[data-wt-target="true"]');
  await errTarget.waitFor();
  assert.match(await errTarget.innerText(), /WT_READONLY_COMPUTED_FIELD/);
  await page.keyboard.press('/');
  await box.fill('wt_command_remove_key');
  await page.locator('[role="option"][href*="/collections?lang=c"]').click();
  await page.waitForURL('**/collections?lang=c#*');
  assert.match(await program.innerText(), /wt_command_remove_key/);
  const downloaded = page.waitForEvent('download');
  await program.getByRole('link', { name: 'Download invoice.c' }).click();
  const file = await downloaded;
  assert.equal(file.suggestedFilename(), 'invoice.c');
  assert.equal(await file.failure(), null);
  await page.locator('[data-cy=docs-nav-state]').click();
  await page.waitForURL('**/docs/state');
  await page.getByRole('heading', { name: /Saving and restoring/i }).waitFor();
  assert.match(await program.innerText(), /wt_engine_import/);
  await page.locator('.versions summary').click();
  await page.locator('.versions a').filter({ hasText: previous }).click();
  await page.waitForURL('**/docs/' + previous);
  await page.locator('[data-cy=docs-nav-core]').click();
  await page.waitForURL('**/docs/' + previous + '/core');
  await page.locator('.versions summary').click();
  await page.locator('.versions a').filter({ hasText: current }).click();
  await page.waitForURL('**/docs/' + current + '/core');
  await page.locator('aside [href="#validation"]').click();
  assert.equal(new URL(page.url()).hash, '#validation');

  for (const guide of ['core', 'expressions', 'precision', 'validation']) {
    await page.goto('/docs/' + guide);
    await page.getByRole('link', { name: 'Try in playground' }).click();
    await page.waitForURL('**/playground#pg=**');
    await page.getByText('Loaded shared inputs payload.', { exact: false }).first().waitFor();
    if (guide === 'precision') {
      await page.getByText('2.02', { exact: false }).first().waitFor();
      await page.getByText('2.01', { exact: false }).first().waitFor();
    }
  }
  await page.goto('/docs');
  await page.getByRole('button', { name: 'Increase quantity' }).click();
  await page.getByRole('link', { name: 'Open in playground' }).click();
  await page.waitForURL('**/playground#pg=**');
  await page.getByText('Loaded shared inputs payload.', { exact: false }).first().waitFor();
  await page.getByText('37.47', { exact: false }).first().waitFor();
  await page.locator('[data-cy=view-docs]').click();
  await page.waitForURL('**/docs');
  await page.getByRole('button', { name: 'Demos', exact: true }).click();
  await page.locator('[data-cy=view-demo]').click();
  await page.waitForURL('**/demos/invoice');
  await page.getByRole('heading', { name: 'Invoice', exact: true }).first().waitFor();
}

async function compact(page) {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/docs');
  const panel = page.getByRole('tabpanel');
  const wrap = panel.getByRole('button', { name: 'Wrap long lines' });
  await wrap.click();
  assert.equal(await wrap.getAttribute('aria-pressed'), 'true');
  assert.ok(await panel.locator('pre').evaluate((pre) => pre.scrollWidth <= pre.clientWidth));
  await wrap.click();
  assert.equal(await wrap.getAttribute('aria-pressed'), 'false');
  await page.getByRole('button', { name: 'Chapters' }).click();
  await audit(page, 'mobile navigation');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.docs-menu-trigger').getAttribute('aria-expanded'), 'false');
  await page.locator('.docs-menu-trigger').click();
  await page.locator('[data-cy=docs-nav-dotnet]').click();
  await page.waitForURL('**/docs/dotnet');
  await page.locator('.local-nav summary').waitFor();
  await page.locator('.local-nav summary').click();
  await page.locator('.local-nav [href="#when-to-use-wtruntime"]').click();
  await page.waitForURL('**/docs/dotnet#when-to-use-wtruntime');
  const top = await page.locator('#when-to-use-wtruntime').evaluate((el) => el.getBoundingClientRect().top);
  assert.ok(top > 50 && top < 185, 'Heading should clear the sticky header. Top = ' + top);
  await page.locator('[data-cy=theme-toggle]').click();
  await page.reload();
  await page.getByRole('heading', { level: 1 }).waitFor();
  assert.ok(await page.locator('html').evaluate((el) => el.classList.contains('dark')));
  await audit(page, 'dark version of .NET');
}

try {
  await once(server, 'listening');
  const baseURL = 'http://127.0.0.1:' + server.address().port;
  const context = await browser.newContext({
    baseURL,
    viewport: { width: 1366, height: 880 },
    colorScheme: 'light',
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  await searchLabel(context, 'Linux x86_64', 'Ctrl K');
  await searchLabel(context, 'MacIntel', '⌘ K');
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror', (error) =>
    errors.push(page.url() + ': ' + error.message + (error.cause ? ' <- ' + error.cause : '')),
  );
  page.on('response', (response) => {
    if (response.status() >= 400) errors.push(response.status() + ' ' + response.url());
  });
  await interactive(page);
  console.log('Invoice, language, copy, search, versions, playground and return navigation passed.');
  await workbookContrast(page);
  await compact(page);
  console.log('Mobile menu, article navigation and theme persistence passed.');
  const routes = [
    ...pages().map(({ slug }) => pagePath('/docs', slug)),
    ...pages(previous).map(({ slug }) => pagePath('/docs/' + previous, slug)),
  ];
  for (const width of [1440, 320]) {
    await page.setViewportSize({ width, height: 820 });
    if (width === 1440) await page.locator('[data-cy=theme-toggle]').click();
    for (const route of routes) {
      await page.goto(route);
      await page.getByRole('heading', { level: 1 }).waitFor();
      const overflow = await page.evaluate(async () => {
        await document.fonts.ready;
        return document.documentElement.scrollWidth - window.innerWidth;
      });
      assert.ok(overflow <= 1, route + ' overflow by ' + overflow + ' at ' + width);
      if (width === 1440 || route === '/docs') await audit(page, route + ' at ' + width);
    }
    console.log('Checked ' + routes.length + ' pages at ' + width + 'px.');
  }
  await context.close();
  const plain = await browser.newPage({ baseURL, javaScriptEnabled: false });
  await plain.goto('/docs');
  assert.equal(await plain.locator('article .example:visible').count(), 4);
  await plain.getByRole('link', { name: 'Installation', exact: true }).first().click();
  assert.equal(await plain.locator('h1').innerText(), 'Install WellTaut');
  await plain.close();
  assert.deepEqual(errors, []);
  assert.deepEqual([...auditFailures.values()], []);
  console.log('Unscripted navigation, layout and automated accessibility checks passed.');
} finally {
  await browser.close();
  server.close();
  server.closeAllConnections();
}
