import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';

import { GITHUB_URL } from '../../shared/site-meta';
import { App } from '../src/App';
import { findSearchResults } from '../src/docs/docs-store';

afterEach(cleanup);

it.each(['constructor', '__proto__'])('handles %s as a literal search term', (query) => {
  expect(findSearchResults([], query)).toEqual([]);
});

describe('Site shell', () => {
  it('renders the landing page at / and links to demo, playground, docs, and GitHub', async () => {
    render(
      <MemoryRouter initialEntries={['/']}>
        <App />
      </MemoryRouter>,
    );
    expect(await screen.findByRole('heading', { name: 'Exact rules for complex forms and pricing.' })).toBeTruthy();
    const githubLink = screen.getByRole('link', { name: 'View WellTaut on GitHub' });
    expect(githubLink.getAttribute('href')).toBe(GITHUB_URL);
    const nav = screen.getByRole('navigation', { name: 'Primary navigation' });
    expect(within(nav).getByRole('link', { name: 'Home' }).getAttribute('href')).toBe('/');
    const demos = within(nav).getByRole('button', { name: 'Demos' });
    expect(demos.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(demos);
    expect(within(nav).getByRole('link', { name: 'Invoice' }).getAttribute('href')).toBe('/demos/invoice');
    expect(within(nav).getByRole('link', { name: 'AI by Hand' }).getAttribute('href')).toBe('/demos/ai-by-hand');
    fireEvent.keyDown(within(nav).getByRole('link', { name: 'Invoice' }), { key: 'Escape' });
    expect(document.activeElement).toBe(demos);
    expect(demos.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(demos);
    fireEvent.pointerDown(document.body);
    expect(demos.getAttribute('aria-expanded')).toBe('false');
    expect(
      within(screen.getByRole('main'))
        .getByRole('link', { name: /AI by Hand/ })
        .getAttribute('href'),
    ).toBe('/demos/ai-by-hand');
    expect(within(nav).getByRole('link', { name: 'Playground' }).getAttribute('href')).toBe('/playground');
    expect(within(nav).getByRole('link', { name: 'Docs' }).getAttribute('href')).toBe('/docs');
  });

  it('mounts the shared invoice workspace at /demo', async () => {
    render(
      <MemoryRouter initialEntries={['/demo']}>
        <App />
      </MemoryRouter>,
    );
    expect(await screen.findByText('Line Items (10)')).toBeTruthy();
  });

  it('opens the attention worksheet with the shell theme and metadata', async () => {
    render(
      <MemoryRouter initialEntries={['/ai-by-hand']}>
        <App />
      </MemoryRouter>,
    );
    expect(await screen.findByRole('heading', { name: 'Self-attention' })).toBeTruthy();
    expect(screen.getByRole('main')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Dark mode' })).toBeNull();
    expect(document.title).toBe('AI by Hand | WellTaut');
  });

  it('redirects unknown routes back to the landing page', async () => {
    render(
      <MemoryRouter initialEntries={['/nonexistent-page']}>
        <App />
      </MemoryRouter>,
    );
    expect(await screen.findByRole('heading', { name: 'Exact rules for complex forms and pricing.' })).toBeTruthy();
  });

  it('renders docs inside the shared header and footer shell', async () => {
    const script = document.createElement('script');
    script.id = 'wt-docs-data';
    script.type = 'application/json';
    script.textContent = JSON.stringify({
      route: '/docs',
      payload: {
        slug: 'overview',
        edition: '',
        activeEdition: '0.0.2',
        previousEdition: '0.3.1',
        base: '/docs',
        archive: false,
        title: 'First calculation',
        pageTitle: 'First calculation | WellTaut 0.0.2',
        description: 'Quick start guide.',
        canonical: 'https://welltaut.aliif.dev/docs',
        label: 'First calculation',
        headings: [{ id: 'next-steps', text: 'Next steps' }],
        groups: [
          {
            name: 'Start here',
            items: [{ slug: 'overview', label: 'First calculation', href: '/docs' }],
          },
        ],
        versions: [{ version: '0.0.2', label: 'SDK preview', href: '/docs/0.0.2', active: true }],
        prev: null,
        next: null,
        markdownHref: '/docs/markdown/overview.md',
        permalink: '/docs/0.0.2',
        indexUrl: '/docs/assets/search-test.json',
        articleHtml: '<h1>First calculation</h1><h2 id="next-steps">Next steps</h2><p>Hello docs.</p>',
      },
    });
    document.head.appendChild(script);
    try {
      render(
        <MemoryRouter initialEntries={['/docs']}>
          <App />
        </MemoryRouter>,
      );
      expect(await screen.findByRole('heading', { name: 'First calculation' })).toBeTruthy();
      expect(screen.getByRole('navigation', { name: 'Primary navigation' })).toBeTruthy();
      expect(screen.getByRole('navigation', { name: 'Documentation' })).toBeTruthy();
      expect(screen.getByText('Hello docs.')).toBeTruthy();
      expect(document.title).toBe('First calculation | WellTaut 0.0.2');
      expect(document.head.querySelectorAll('link[rel="canonical"]').length).toBe(1);
      expect(document.head.querySelector('link[rel="canonical"]')?.getAttribute('href')).toBe(
        'https://welltaut.aliif.dev/docs',
      );
      expect(document.head.querySelector('meta[property="og:type"]')?.getAttribute('content')).toBe('article');
    } finally {
      script.remove();
    }
  });
});
