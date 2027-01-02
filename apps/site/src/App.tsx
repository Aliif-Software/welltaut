import { version as coreVersion } from '@welltaut/core/package.json';
import { Component, type ReactNode, lazy, Suspense, useCallback, useMemo, useState } from 'react';
import { Link, Navigate, NavLink, Route, Routes, useLocation } from 'react-router-dom';

import {
  FOOTER_SECTIONS,
  GITHUB_URL,
  TAUTQUOTE_URL,
  applyDocumentMeta,
  resolveRouteMeta,
  syncThemeColorMeta,
} from '../../shared/site-meta';
import { DocsSearchDialog, getSearchShortcutLabel } from './docs/DocsSearchDialog';
import { LandingPage } from './landing/LandingPage';

const HOME_TITLE = 'WellTaut: Exact Rules for Complex Forms and Pricing';
const HOME_DESCRIPTION =
  'Deterministic rule and exact-decimal computation engine across TypeScript, Python, .NET, C, and WebAssembly with interactive quote graph, invoice demo, playground, and docs.';
const DEMO_META = {
  title: 'WellTaut Invoice Demo: Exact-Decimal Form Engine',
  description:
    'Interactive React demo of the WellTaut rule engine with nested collections, exact-decimal computed fields, validation, and undo and redo.',
};

const InvoiceWorkspace = lazy(async () => ({
  default: (await import('../../react/invoice-demo/src/InvoiceWorkspace')).InvoiceWorkspace,
}));
const PlaygroundWorkspace = lazy(async () => ({
  default: (await import('./playground/PlaygroundWorkspace')).PlaygroundWorkspace,
}));
const DocsPage = lazy(async () => ({
  default: (await import('./docs/DocsPage')).DocsPage,
}));

function ExternalArrowIcon({ size = 11, className }: { size?: number; className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth="2"
      className={className}
      aria-hidden="true"
    >
      <path strokeLinecap="round" strokeLinejoin="round" d="M14 5h5v5M19 5l-9 9" />
      <path strokeLinecap="round" strokeLinejoin="round" d="M10 6H6a1 1 0 00-1 1v11a1 1 0 001 1h11a1 1 0 001-1v-4" />
    </svg>
  );
}

function scrollToTop() {
  window.scrollTo({ top: 0 });
}

class DocsBoundary extends Component<{ children: ReactNode }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? (
      <p role="alert">
        This chapter could not be loaded. <Link to="/docs">Browse documentation</Link>
      </p>
    ) : (
      this.props.children
    );
  }
}

export function App() {
  const location = useLocation();
  const isDocsRoute = location.pathname === '/docs' || location.pathname.startsWith('/docs/');
  const routeMeta = useMemo(
    () => resolveRouteMeta(location.pathname, HOME_TITLE, HOME_DESCRIPTION, DEMO_META),
    [location.pathname],
  );
  const [searchOpenSignal, setSearchOpenSignal] = useState(0);
  const [docsDrawerOpen, setDocsDrawerOpen] = useState(false);
  const [isDark, setIsDark] = useState(() =>
    typeof document !== 'undefined' ? document.documentElement.classList.contains('dark') : false,
  );
  const shortcutLabel = getSearchShortcutLabel();

  const openSearch = useCallback(() => {
    setSearchOpenSignal((prev) => prev + 1);
  }, []);

  const closeSearch = useCallback(() => {
    setSearchOpenSignal(0);
  }, []);

  const shortcutRef = useCallback(
    (root: HTMLDivElement | null) => {
      if (!root) return;
      if (!isDocsRoute) {
        applyDocumentMeta(routeMeta);
      }
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.isComposing || docsDrawerOpen) return;
        const shortcut = (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k';
        const target = event.target instanceof Element ? event.target : null;
        const typing = Boolean(target?.closest('input, textarea, [contenteditable]'));
        const slash = event.key === '/' && !typing;
        if (shortcut || slash) {
          event.preventDefault();
          openSearch();
        }
      };
      document.addEventListener('keydown', onKeyDown);
      return () => document.removeEventListener('keydown', onKeyDown);
    },
    [docsDrawerOpen, isDocsRoute, openSearch, routeMeta],
  );

  const toggleDark = () => {
    const next = document.documentElement.classList.toggle('dark');
    document.documentElement.dataset.theme = next ? 'dark' : 'light';
    setIsDark(next);
    syncThemeColorMeta();
    try {
      localStorage.setItem('theme', next ? 'dark' : 'light');
    } catch {
      /* ignore storage failures */
    }
  };

  const themeLabel = isDark ? 'Switch to light mode' : 'Switch to dark mode';

  return (
    <div ref={shortcutRef} className="min-h-screen flex flex-col bg-page">
      <header className="masthead sticky top-0 z-50 bg-surface/95 backdrop-blur border-b border-line print:hidden">
        <div className="mx-auto px-4 sm:px-6 lg:px-10 xl:px-16 2xl:px-24 min-h-14 py-2 sm:py-0 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 min-w-0">
            <Link
              to="/"
              onClick={scrollToTop}
              className="inline-flex items-center gap-2.5 min-w-0 text-foreground hover:opacity-90"
            >
              <div className="w-8 h-8 shrink-0 rounded-lg bg-logo text-on-brand flex items-center justify-center">
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  width="16"
                  height="16"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth="2"
                  aria-hidden="true"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d="M9 7h6m0 10v-3m-3 3h.01M9 17h.01M9 14h.01M12 14h.01M15 11h.01M12 11h.01M9 11h.01M7 21h10a2 2 0 002-2V5a2 2 0 00-2-2H7a2 2 0 00-2 2v14a2 2 0 002 2z"
                  />
                </svg>
              </div>
              <span className="text-sm font-semibold text-foreground whitespace-nowrap">WellTaut</span>
            </Link>
            <nav aria-label="Primary navigation" className="flex items-center gap-1 sm:ml-2">
              <NavLink
                to="/"
                end
                onClick={scrollToTop}
                data-cy="view-home"
                className={({ isActive }) =>
                  `inline-flex h-7 items-center border-b-2 px-2 text-xs font-medium transition-colors ${
                    isActive ? 'border-brand text-foreground' : 'border-transparent text-muted hover:text-foreground'
                  }`
                }
              >
                Home
              </NavLink>
              <NavLink
                to="/demo"
                onClick={scrollToTop}
                data-cy="view-demo"
                className={({ isActive }) =>
                  `inline-flex h-7 items-center border-b-2 px-2 text-xs font-medium transition-colors ${
                    isActive ? 'border-brand text-foreground' : 'border-transparent text-muted hover:text-foreground'
                  }`
                }
              >
                Demo
              </NavLink>
              <NavLink
                to="/playground"
                onClick={scrollToTop}
                data-cy="view-playground"
                className={({ isActive }) =>
                  `inline-flex h-7 items-center border-b-2 px-2 text-xs font-medium transition-colors ${
                    isActive ? 'border-brand text-foreground' : 'border-transparent text-muted hover:text-foreground'
                  }`
                }
              >
                Playground
              </NavLink>
              <NavLink
                to="/docs"
                onClick={scrollToTop}
                data-cy="view-docs"
                className={({ isActive }) =>
                  `inline-flex h-7 items-center border-b-2 px-2 text-xs font-medium transition-colors ${
                    isActive ? 'border-brand text-foreground' : 'border-transparent text-muted hover:text-foreground'
                  }`
                }
              >
                Docs
              </NavLink>
            </nav>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={openSearch}
              aria-keyshortcuts="Control+k Meta+k /"
              className="inline-flex h-8 items-center gap-2 rounded-md border border-line bg-inset px-2.5 text-xs font-medium text-muted transition-colors hover:border-line-hover hover:bg-surface-hover hover:text-foreground"
            >
              <svg
                xmlns="http://www.w3.org/2000/svg"
                width="14"
                height="14"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth="2"
                aria-hidden="true"
              >
                <circle cx="11" cy="11" r="7" />
                <path strokeLinecap="round" strokeLinejoin="round" d="m20 20-3.5-3.5" />
              </svg>
              <span className="sr-only md:hidden">Search documentation</span>
              <span className="hidden md:inline">Search</span>
              <kbd className="hidden rounded border border-line bg-surface px-1.5 py-0.5 font-mono text-[11px] font-medium text-muted md:inline">
                {shortcutLabel}
              </kbd>
            </button>
            <a
              data-cy="github-link"
              href={GITHUB_URL}
              target="_blank"
              rel="noopener noreferrer"
              aria-label="View WellTaut on GitHub"
              title="View WellTaut on GitHub"
              className="inline-flex h-8 items-center gap-1.5 rounded-md px-2 text-xs font-medium text-muted hover:text-foreground hover:bg-surface-hover transition-colors"
            >
              <svg
                xmlns="http://www.w3.org/2000/svg"
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="currentColor"
                aria-hidden="true"
              >
                <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
              </svg>
              <span className="hidden sm:inline">GitHub</span>
            </a>
            <button
              type="button"
              data-cy="theme-toggle"
              onClick={toggleDark}
              className="p-2 rounded-md text-muted hover:text-foreground hover:bg-surface-hover transition-colors"
              aria-label={themeLabel}
              title={themeLabel}
            >
              {isDark ? (
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  width="16"
                  height="16"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth="2"
                  aria-hidden="true"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d="M12 3v1m0 16v1m9-9h-1M4 12H3m15.364 6.364l-.707-.707M6.343 6.343l-.707-.707m12.728 0l-.707.707M6.343 17.657l-.707.707M16 12a4 4 0 11-8 0 4 4 0 018 0z"
                  />
                </svg>
              ) : (
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  width="16"
                  height="16"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth="2"
                  aria-hidden="true"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d="M20.354 15.354A9 9 0 018.646 3.646 9.003 9.003 0 0012 21a9.003 9.003 0 008.354-5.646z"
                  />
                </svg>
              )}
            </button>
          </div>
        </div>
      </header>

      <main
        className={`flex-1 min-h-[100dvh] mx-auto w-full px-4 sm:px-6 lg:px-10 xl:px-16 2xl:px-24 ${isDocsRoute ? 'py-0' : 'py-8'}`}
      >
        <Suspense fallback={<p role="status">Loading page</p>}>
          <Routes>
            <Route path="/" element={<LandingPage />} />
            <Route path="/demo" element={<InvoiceWorkspace playgroundUrl="/playground" />} />
            <Route path="/playground" element={<PlaygroundWorkspace />} />
            <Route
              path="/docs"
              element={
                <DocsBoundary key={location.pathname}>
                  <DocsPage onDrawerChange={setDocsDrawerOpen} />
                </DocsBoundary>
              }
            />
            <Route
              path="/docs/*"
              element={
                <DocsBoundary key={location.pathname}>
                  <DocsPage onDrawerChange={setDocsDrawerOpen} />
                </DocsBoundary>
              }
            />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </Suspense>
      </main>

      <footer className="border-t border-line bg-surface print:hidden">
        <div className="mx-auto px-4 sm:px-6 lg:px-10 xl:px-16 2xl:px-24 py-10">
          <div className="grid grid-cols-1 gap-8 md:grid-cols-[minmax(0,1.4fr)_repeat(3,minmax(0,1fr))]">
            <div className="space-y-3">
              <div className="flex items-center gap-2.5">
                <div className="w-7 h-7 shrink-0 rounded-md bg-logo text-on-brand flex items-center justify-center">
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    width="14"
                    height="14"
                    fill="none"
                    viewBox="0 0 24 24"
                    stroke="currentColor"
                    strokeWidth="2"
                    aria-hidden="true"
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      d="M9 7h6m0 10v-3m-3 3h.01M9 17h.01M9 14h.01M12 14h.01M15 11h.01M12 11h.01M9 11h.01M7 21h10a2 2 0 002-2V5a2 2 0 00-2-2H7a2 2 0 00-2 2v14a2 2 0 002 2z"
                    />
                  </svg>
                </div>
                <span className="text-sm font-semibold text-foreground">WellTaut</span>
              </div>
              <p className="max-w-xs text-xs leading-relaxed text-muted">
                Deterministic rule and exact-decimal computation engine across TypeScript, Python, .NET, C, and
                WebAssembly.
              </p>
              <a
                href={TAUTQUOTE_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 rounded-md border border-line bg-inset px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:border-line-hover hover:bg-surface-hover"
              >
                Try TautQuote CPQ demo
                <ExternalArrowIcon size={12} />
              </a>
            </div>

            {FOOTER_SECTIONS.map((section) => (
              <div key={section.heading}>
                <h2 className="text-xs font-semibold uppercase tracking-wide text-muted">{section.heading}</h2>
                <ul className="mt-3 space-y-2">
                  {section.links.map((link) => {
                    const isHttp = link.href.startsWith('http');
                    return (
                      <li key={link.href}>
                        {link.external ? (
                          <a
                            href={link.href}
                            target={isHttp ? '_blank' : undefined}
                            rel={isHttp ? 'noopener noreferrer' : undefined}
                            className="inline-flex items-center gap-1 text-xs text-dim transition-colors hover:text-foreground"
                          >
                            {link.label}
                            {isHttp ? <ExternalArrowIcon className="text-muted" /> : null}
                          </a>
                        ) : (
                          <Link
                            to={link.href}
                            onClick={scrollToTop}
                            className="text-xs text-dim transition-colors hover:text-foreground"
                          >
                            {link.label}
                          </Link>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </div>

          <div className="mt-8 flex flex-wrap items-center justify-between gap-2 border-t border-line pt-5 text-xs text-muted">
            <span>WellTaut {new Date().getFullYear()}, MIT License</span>
            <span className="font-mono">Core v{coreVersion}</span>
          </div>
        </div>
      </footer>

      <DocsSearchDialog openSignal={searchOpenSignal} onClose={closeSearch} />
    </div>
  );
}
