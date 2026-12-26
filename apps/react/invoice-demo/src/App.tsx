import { version as coreVersion } from '@welltaut/core/package.json';
import { lazy, Suspense, useState } from 'react';
import { Navigate, NavLink, Route, Routes } from 'react-router-dom';

import { GITHUB_URL } from '../../../shared/docs-model';

const DocsPanel = lazy(async () => ({ default: (await import('./DocsPanel')).DocsPanel }));
const InvoiceWorkspace = lazy(async () => ({
  default: (await import('./InvoiceWorkspace')).InvoiceWorkspace,
}));
const PlaygroundWorkspace = lazy(async () => ({
  default: (await import('./playground/PlaygroundWorkspace')).PlaygroundWorkspace,
}));

export function App() {
  const [isDark, setIsDark] = useState(() =>
    typeof document !== 'undefined' ? document.documentElement.classList.contains('dark') : false,
  );

  const toggleDark = () => {
    const next = document.documentElement.classList.toggle('dark');
    setIsDark(next);
    try {
      localStorage.setItem('theme', next ? 'dark' : 'light');
    } catch {
      /* ignore storage failures */
    }
  };

  return (
    <div className="min-h-screen flex flex-col bg-page">
      {/* Header */}
      <header className="sticky top-0 z-50 bg-surface/80 backdrop-blur border-b border-line">
        <div className="mx-auto px-4 sm:px-6 lg:px-12 xl:px-24 2xl:px-32 h-14 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-8 h-8 rounded-lg bg-logo text-on-brand flex items-center justify-center">
              <svg
                xmlns="http://www.w3.org/2000/svg"
                width="16"
                height="16"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth="2"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M9 7h6m0 10v-3m-3 3h.01M9 17h.01M9 14h.01M12 14h.01M15 11h.01M12 11h.01M9 11h.01M7 21h10a2 2 0 002-2V5a2 2 0 00-2-2H7a2 2 0 00-2 2v14a2 2 0 002 2z"
                />
              </svg>
            </div>
            <span className="text-sm font-semibold text-foreground">WellTaut React Invoice Demo</span>
            <nav className="ml-3 flex items-center gap-1">
              <NavLink
                to="/"
                end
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
          <div className="flex items-center gap-1">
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
              title={isDark ? 'Switch to light mode' : 'Switch to dark mode'}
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

      {/* Main Content */}
      <main className="flex-1 mx-auto w-full px-4 sm:px-6 lg:px-12 xl:px-24 2xl:px-32 py-8">
        <Suspense fallback={<p role="status">Loading page</p>}>
          <Routes>
            <Route path="/" element={<InvoiceWorkspace />} />
            <Route path="/playground" element={<PlaygroundWorkspace />} />
            <Route path="/docs" element={<DocsPanel />} />
            <Route path="/docs/:page" element={<DocsPanel />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </Suspense>
      </main>

      {/* Footer */}
      <footer className="border-t border-line bg-surface">
        <div className="mx-auto px-4 sm:px-6 lg:px-12 xl:px-24 2xl:px-32 h-12 flex items-center justify-between">
          <span className="text-xs text-muted">
            Built with WellTaut React &middot; {new Date().getFullYear()} &middot; MIT License
          </span>
          <span className="text-xs font-mono text-muted">v{coreVersion}</span>
        </div>
      </footer>
    </div>
  );
}
