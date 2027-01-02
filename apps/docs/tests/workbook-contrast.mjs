import assert from 'node:assert/strict';

// Paint ancestor backgrounds in document order so translucent surfaces and
// color-mix() resolve over the same solid base as the dotted worksheet.
function contrastFailures() {
  const context = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const page = getComputedStyle(document.documentElement).getPropertyValue('--color-page');
  function paint(color) {
    context.fillStyle = color;
    context.fillRect(0, 0, 1, 1);
  }
  function pixel() {
    return Array.from(context.getImageData(0, 0, 1, 1).data);
  }
  function luminance(pixel) {
    const [r, g, b] = pixel.map((channel) => {
      const c = channel / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  function surface(element) {
    context.clearRect(0, 0, 1, 1);
    paint(page);
    const layers = [];
    for (let current = element; current; current = current.parentElement) {
      layers.push(getComputedStyle(current).backgroundColor);
    }
    layers.reverse().forEach(paint);
    return pixel();
  }
  const failures = [];
  function check(element, label, ink, minimum) {
    const background = surface(element);
    paint(ink);
    const a = luminance(pixel());
    const b = luminance(background);
    const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    if (ratio < minimum) failures.push({ label, ink, background, ratio });
  }
  const figure = document.querySelector('main figure[aria-label="Textbook view"]');
  const panel = document.querySelector('main aside');
  if (!figure || !panel || surface(figure).join() !== surface(panel).join())
    failures.push('Figure does not follow the formula panel theme');
  for (const element of document.querySelectorAll(
    'main :is(button, input:not([type=checkbox]), select, header, nav, footer, header span, nav span, footer span, aside code, aside small, aside p, aside summary, aside span, aside strong, figure [data-role], label, h1, p)',
  )) {
    if (!element.getClientRects().length) continue;
    const style = getComputedStyle(element);
    check(element, element.ariaLabel || element.title || element.textContent, style.color, 4.5);
  }
  const paths = document.querySelectorAll('main svg > path[data-tone]');
  if (!paths.length) failures.push('No connectors rendered');
  for (const path of paths) check(path, path.dataset.tone, getComputedStyle(path).stroke, 3);
  return failures;
}

export async function workbookContrast(page) {
  await page.goto('/demos/ai-by-hand');
  await page.getByRole('button', { name: 'Textbook view' }).click();
  await page.locator('main svg > path[data-tone=up]').first().waitFor({ state: 'attached' });
  await page
    .locator('main aside details:not([open]) summary')
    .evaluateAll((items) => items.forEach((item) => item.click()));
  const scheme = () => page.locator('html').evaluate((el) => getComputedStyle(el).colorScheme);
  const initial = await scheme();
  for (const theme of [initial, initial === 'dark' ? 'light' : 'dark']) {
    assert.equal(await scheme(), theme);
    assert.deepEqual(await page.evaluate(contrastFailures), [], theme + ' workbook contrast');
    await page.locator('[data-cy=theme-toggle]').click();
  }
}
