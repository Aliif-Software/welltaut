import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';

import { App } from '../src/App';
import { demos } from '../src/demos/registry';
import { resolveRouteMeta } from '../src/routes';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  document.documentElement.classList.remove('dark');
  localStorage.clear();
});

function mount(path: string) {
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  render(
    <MemoryRouter initialEntries={[path]}>
      <App />
    </MemoryRouter>,
  );
}

function openDemo(label: string) {
  const nav = within(screen.getByRole('navigation', { name: 'Primary navigation' }));
  fireEvent.click(nav.getByRole('button', { name: 'Demos' }));
  fireEvent.click(nav.getByRole('link', { name: label }));
}

it.each(demos)('opens $label from the gallery and exposes the live engine in both themes', async (demo) => {
  mount('/demos');
  const link = within(screen.getByRole('main')).getByRole('link', { name: new RegExp(demo.label) });
  expect(link.getAttribute('href')).toBe(demo.path);
  fireEvent.click(link);
  const inspect = await screen.findByRole('button', { name: 'Inspect engine' });
  expect(document.title).toBe(resolveRouteMeta(demo.path).title);
  expect(document.querySelector('link[rel=canonical]')?.getAttribute('href')).toBe(
    resolveRouteMeta(demo.path).canonicalUrl,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Switch to dark mode' }));
  expect(document.documentElement.classList.contains('dark')).toBe(true);
  fireEvent.click(inspect);
  expect(screen.getByRole('combobox', { name: 'Inspect field' })).toBeTruthy();
  expect(screen.getByText('Live schema')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Switch to light mode' }));
  expect(document.documentElement.classList.contains('dark')).toBe(false);
});

it.each(demos.flatMap((demo) => demo.lessons.map((lesson) => ({ ...lesson, path: demo.path + '/' + lesson.slug }))))(
  'opens $title directly',
  async ({ path, title }) => {
    mount(path);
    expect(await screen.findByRole('heading', { name: title })).toBeTruthy();
    expect(document.title).toBe(resolveRouteMeta(path).title);
  },
);

it('preserves invoice rows and training history while navigating between demos', async () => {
  mount('/demo');
  fireEvent.click(await screen.findByRole('button', { name: '+ Add' }));
  expect(screen.getByText('Line Items (11)')).toBeTruthy();
  openDemo('AI by Hand');
  fireEvent.click(await screen.findByRole('button', { name: /Backpropagation/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Step SGD' }));
  expect(screen.getByText('Step 1')).toBeTruthy();
  openDemo('Invoice');
  expect(screen.getByRole('heading', { name: 'Line Items (11)' })).toBeTruthy();
  fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true });
  openDemo('AI by Hand');
  expect(await screen.findByRole('heading', { name: 'Backpropagation' })).toBeTruthy();
  expect(screen.getByText('Step 1')).toBeTruthy();
  fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true });
  expect(screen.getByText('Step 0')).toBeTruthy();
});

it('preloads on focus and moves through the disclosure with arrows, Home, End and Escape', () => {
  const load = vi.spyOn(demos[0]!, 'load');
  mount('/');
  const trigger = screen.getByRole('button', { name: 'Demos' });
  expect(load).not.toHaveBeenCalled();
  fireEvent.keyDown(trigger, { key: 'ArrowDown' });
  expect(load).toHaveBeenCalledOnce();
  const first = document.activeElement!;
  fireEvent.keyDown(first, { key: 'End' });
  expect(document.activeElement?.getAttribute('href')).toBe('/demos');
  fireEvent.keyDown(document.activeElement!, { key: 'Home' });
  expect(document.activeElement).toBe(first);
  fireEvent.keyDown(first, { key: 'Escape' });
  expect(document.activeElement).toBe(trigger);
});

it('retries a failed workspace import independently', async () => {
  const demo = demos[0]!;
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(demo, 'load').mockRejectedValueOnce(new Error('Load failed'));
  mount(demo.path);
  fireEvent.click(await screen.findByRole('button', { name: 'Restart demo' }));
  expect(await screen.findByRole('button', { name: 'Inspect engine' })).toBeTruthy();
});
