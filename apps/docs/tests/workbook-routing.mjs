import assert from 'node:assert/strict';
import { once } from 'node:events';
import { join } from 'node:path';

import { chromium } from 'playwright';

import { preview } from '../serve.mjs';
import { root } from '../src/catalog.mjs';

// Run in the browser so the test sees rendered positions, including compact
// cells, wrapped rows and the final rounding of each connector bend.
async function inspectLesson(quick) {
  const orientation = ([x, y], [u, v], [a, b]) => (u - x) * (b - y) - (v - y) * (a - x);
  const minimumTipGap = 7;
  const minimumLaneGap = 5;
  function checkPair(a, b, c, d, issues) {
    if (orientation(a, b, c) * orientation(a, b, d) < 0 && orientation(c, d, a) * orientation(c, d, b) < 0)
      issues.add('crossing');
    for (const axis of [0, 1]) {
      if (a[axis] !== b[axis] || c[axis] !== d[axis] || Math.abs(a[axis] - c[axis]) >= minimumLaneGap) continue;
      const along = 1 - axis;
      const start = Math.max(Math.min(a[along], b[along]), Math.min(c[along], d[along]));
      const end = Math.min(Math.max(a[along], b[along]), Math.max(c[along], d[along]));
      if (end - start > 4) issues.add('overlap');
    }
  }
  function sample(path) {
    const points = [];
    for (const [, command, args] of path.getAttribute('d').matchAll(/([MLQ])([^MLQ]+)/g)) {
      const values = args.trim().split(/\s+/).map(Number);
      if (command === 'Q') {
        const start = points.at(-1);
        for (const t of [0.25, 0.5, 0.75]) {
          points.push(start.map((v, k) => (1 - t) ** 2 * v + 2 * t * (1 - t) * values[k] + t * t * values[k + 2]));
        }
      }
      points.push(values.slice(-2));
    }
    return { points, tip: path.hasAttribute('data-shared') ? null : points.at(-1) };
  }

  const cells = Array.from(document.querySelectorAll('main [data-path]')).filter(
    (cell) =>
      !quick ||
      /^(?:[ab]_)?(?:K_1_1|A_1_2|A_2_1|A_1_0|weight_A_2_1|out_1_0|Z_1_3|h_[12]_[123]|result_0_1|score_2_1|mask_2_1)$/.test(
        cell.dataset.path,
      ),
  );
  const failures = [];
  for (const cell of cells) {
    cell.click();
    await Promise.resolve();
    const field = cell.dataset.path;
    if (document.querySelector('main aside code')?.textContent !== field)
      throw new Error('Selection failed for ' + field);
    const svg = document.querySelector('main svg:has(marker)');
    const { width, height } = svg.getBoundingClientRect();
    const issues = new Set();
    const paths = Array.from(svg.querySelectorAll(':scope > path:is([data-tone=up],[data-tone=down])'), sample);
    for (const [i, a] of paths.entries()) {
      if (a.points.some(([x, y]) => x < 1 || y < 1 || x > width - 1 || y > height - 1)) issues.add('clipping');
      for (const b of paths.slice(i + 1)) {
        if (a.tip && b.tip && Math.hypot(a.tip[0] - b.tip[0], a.tip[1] - b.tip[1]) < minimumTipGap)
          issues.add('crowded tips');
        for (let j = 1; j < a.points.length; j++) {
          for (let k = 1; k < b.points.length; k++)
            checkPair(a.points[j - 1], a.points[j], b.points[k - 1], b.points[k], issues);
        }
      }
    }
    if (issues.size) failures.push({ field, issues: [...issues] });
  }
  return { checked: cells.length, failures };
}

const browser = await chromium.launch();
const server = preview(join(root, 'apps/site/dist')).listen(0, '127.0.0.1');
try {
  await once(server, 'listening');
  const baseURL = 'http://127.0.0.1:' + server.address().port;
  const failures = [];
  let total = 0;
  for (const [width, height] of [
    [1792, 978],
    [1440, 900],
    [1280, 800],
    [390, 844],
  ]) {
    const page = await browser.newPage({ baseURL, viewport: { width, height } });
    await page.goto('/demos/ai-by-hand');
    const tabs = page.locator('main nav button');
    await tabs.first().waitFor();
    await page.evaluate(() => document.fonts.ready);
    const quick = process.argv.includes('--quick');
    const count = await tabs.count();
    for (let i = 0; i < count; i++) {
      if (quick && (i < 3 || i > 5)) continue;
      const lesson = (await tabs.nth(i).innerText()).replace(/^(?:0[1-6]|Lab)\s*/, '').trim();
      await tabs.nth(i).evaluate((tab) => tab.click());
      await page.getByRole('heading', { level: 1, name: lesson, exact: true }).waitFor();
      await page.locator('main [data-path]').first().waitFor();
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const { checked, failures: issues } = await page.evaluate(inspectLesson, quick);
      assert.ok(checked > 0, lesson);
      total += checked;
      failures.push(...issues.map((issue) => ({ width, lesson, ...issue })));
      console.log(width, lesson, checked, JSON.stringify(issues));
    }
    await page.close();
  }
  console.log('Checked ' + total + ' workbook selections.');
  assert.deepEqual(failures, []);
} finally {
  await browser.close();
  server.close();
  server.closeAllConnections();
}
