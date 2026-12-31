import { cleanup, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';

import { GITHUB_URL } from '../../shared/site-meta';
import { App } from '../src/App';

afterEach(cleanup);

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
    expect(within(nav).getByRole('link', { name: 'Demo' }).getAttribute('href')).toBe('/demo');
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

  it('redirects unknown routes back to the landing page', async () => {
    render(
      <MemoryRouter initialEntries={['/nonexistent-page']}>
        <App />
      </MemoryRouter>,
    );
    expect(await screen.findByRole('heading', { name: 'Exact rules for complex forms and pricing.' })).toBeTruthy();
  });
});
