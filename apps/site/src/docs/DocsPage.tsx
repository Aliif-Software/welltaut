import { Suspense, use, useCallback, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';

import { applyDocumentMeta } from '../../../shared/site-meta';

import '../../../docs/styles/docs-embed.css';
import { getDocsPagePromise, rememberDocsSearchSource } from './docs-store';
import { attachOutlineSpy, enhanceDocsArticle } from './enhance-article';
import type { DocsPageData } from './types';

function DocsArticleBody({
  payload,
  onNotify,
}: {
  readonly payload: DocsPageData;
  readonly onNotify: (text: string) => void;
}) {
  const navigate = useNavigate();
  const articleRef = useCallback(
    (node: HTMLElement | null) => {
      if (!node) return;
      return enhanceDocsArticle(node, navigate, onNotify);
    },
    [navigate, onNotify],
  );

  return (
    <article
      key={`${payload.base}/${payload.slug}`}
      ref={articleRef}
      dangerouslySetInnerHTML={{ __html: payload.articleHtml }}
    />
  );
}

function DocsContent({
  payload,
  onDrawerChange,
}: {
  readonly payload: DocsPageData;
  readonly onDrawerChange: (open: boolean) => void;
}) {
  const location = useLocation();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [activeHeading, setActiveHeading] = useState('');
  const [toast, setToast] = useState('');
  const toastTimerRef = useRef<number | undefined>(undefined);
  const versionsRef = useRef<HTMLDetailsElement | null>(null);
  const localNavRef = useRef<HTMLDetailsElement | null>(null);

  rememberDocsSearchSource(payload.base, payload.indexUrl);

  const notify = useCallback((message: string) => {
    setToast(message);
    if (toastTimerRef.current !== undefined) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToast('');
    }, 2300);
  }, []);

  const setOpen = useCallback(
    (next: boolean) => {
      setDrawerOpen(next);
      onDrawerChange(next);
    },
    [onDrawerChange],
  );

  const outlineRef = useCallback(
    (aside: HTMLElement | null) => {
      if (!aside) return;
      return attachOutlineSpy(
        payload.headings.map((item) => item.id),
        setActiveHeading,
      );
    },
    [payload.headings],
  );

  const scrollTargetRef = useCallback(
    (node: HTMLElement | null) => {
      if (!node) return;
      for (const prev of node.querySelectorAll('[data-wt-target]')) {
        prev.removeAttribute('data-wt-target');
      }
      if (!location.hash) return;
      const targetId = location.hash.slice(1);
      const element = document.getElementById(targetId);
      if (element) {
        element.setAttribute('data-wt-target', 'true');
        element.scrollIntoView();
      }
    },
    [location.hash, payload.slug],
  );

  const routeMeta = payload.canonical;
  const pageTitle = payload.pageTitle;
  const pageDescription = payload.description;
  const pagePermalink = payload.permalink;
  const pagePriority = payload.slug === 'overview' && !payload.archive ? '0.9' : '0.7';
  const rootHandlersRef = useCallback(
    (root: HTMLDivElement | null) => {
      if (!root) return;
      applyDocumentMeta({
        path: pagePermalink,
        title: pageTitle,
        description: pageDescription,
        canonicalUrl: routeMeta,
        ogType: 'article',
        priority: pagePriority,
        changefreq: 'monthly',
      });
      const onClick = (event: MouseEvent) => {
        if (versionsRef.current && event.target instanceof Node && !versionsRef.current.contains(event.target)) {
          versionsRef.current.open = false;
        }
      };
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key !== 'Escape') return;
        if (versionsRef.current?.open) {
          versionsRef.current.open = false;
          versionsRef.current.querySelector('summary')?.focus();
        }
        if (drawerOpen) {
          setOpen(false);
        }
      };
      document.addEventListener('click', onClick);
      document.addEventListener('keydown', onKeyDown);
      return () => {
        document.removeEventListener('click', onClick);
        document.removeEventListener('keydown', onKeyDown);
      };
    },
    [drawerOpen, pageDescription, pagePermalink, pagePriority, pageTitle, routeMeta, setOpen],
  );

  const copyPermalink = async (event: React.MouseEvent<HTMLAnchorElement>) => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    if (!navigator.clipboard) return;
    event.preventDefault();
    const url = new URL(payload.permalink, window.location.origin);
    url.search = location.search;
    url.hash = location.hash;
    try {
      await navigator.clipboard.writeText(url.href);
      notify('Copied versioned link');
    } catch {
      window.location.assign(url.href);
    }
  };

  return (
    <div ref={rootHandlersRef} className="wt-docs">
      <div className="layout">
        <div className="scrim" hidden={!drawerOpen} onClick={() => setOpen(false)} />
        <nav id="chapters" className={drawerOpen ? 'open' : undefined} aria-label="Documentation" tabIndex={-1}>
          <div className="mobile-bar">
            <strong>Documentation</strong>
            <button
              type="button"
              className="tool close-menu"
              aria-label="Close navigation"
              onClick={() => setOpen(false)}
            >
              <svg
                width="20"
                height="20"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.9"
                aria-hidden="true"
              >
                <path d="m6 6 12 12M18 6 6 18" />
              </svg>
            </button>
          </div>
          {payload.groups.map((group) => (
            <div key={group.name} className="group">
              <strong>{group.name}</strong>
              {group.items.map((item) => {
                const isActive = item.slug === payload.slug;
                return (
                  <Link
                    key={item.href}
                    to={item.href}
                    data-cy={`docs-nav-${item.slug}`}
                    aria-current={isActive ? 'page' : undefined}
                    onClick={() => {
                      setOpen(false);
                      window.scrollTo({ top: 0 });
                    }}
                  >
                    {item.label}
                  </Link>
                );
              })}
            </div>
          ))}
        </nav>

        <div ref={scrollTargetRef} id="content" className="docs-content" tabIndex={-1}>
          <div className="docs-toolbar">
            <div className="docs-toolbar-left">
              <button
                type="button"
                className="docs-menu-trigger"
                aria-controls="chapters"
                aria-expanded={drawerOpen}
                onClick={() => setOpen(true)}
              >
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.9"
                  aria-hidden="true"
                >
                  <path d="M4 7h16M4 12h16M4 17h16" />
                </svg>
                <span>Chapters</span>
              </button>
              <details ref={versionsRef} className="versions">
                <summary aria-label={`Documentation version ${payload.activeEdition}`}>
                  <span>{payload.activeEdition}</span>
                  <svg
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    aria-hidden="true"
                  >
                    <path d="m6 9 6 6 6-6" />
                  </svg>
                </summary>
                <div className="versions-menu">
                  {payload.versions.map((item) => (
                    <Link
                      key={item.version}
                      to={item.href}
                      aria-current={item.active ? 'true' : undefined}
                      onClick={() => {
                        if (versionsRef.current) versionsRef.current.open = false;
                        window.scrollTo({ top: 0 });
                      }}
                    >
                      <span>
                        {item.version} <small>{item.label}</small>
                      </span>
                      {item.active ? (
                        <svg
                          width="15"
                          height="15"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2.2"
                          aria-hidden="true"
                        >
                          <path d="m5 13 4 4L19 7" />
                        </svg>
                      ) : null}
                    </Link>
                  ))}
                </div>
              </details>
            </div>
            <a
              href={payload.markdownHref}
              className="toolbar-markdown-link text-xs font-medium text-brand-text hover:text-brand-text-hover hover:underline"
            >
              View Markdown
            </a>
          </div>

          {payload.headings.length > 1 ? (
            <details ref={localNavRef} className="local-nav">
              <summary>
                <span>On this page</span>
                <svg
                  width="15"
                  height="15"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  aria-hidden="true"
                >
                  <path d="m6 9 6 6 6-6" />
                </svg>
              </summary>
              {payload.headings.map((item) => (
                <a
                  key={item.id}
                  href={`#${item.id}`}
                  onClick={() => {
                    if (localNavRef.current) localNavRef.current.open = false;
                  }}
                >
                  {item.text}
                </a>
              ))}
            </details>
          ) : null}

          {payload.archive ? (
            <p className="archive">
              You are reading the {payload.previousEdition} npm guide. <Link to="/docs">Open the SDK preview</Link>
            </p>
          ) : null}

          <DocsArticleBody payload={payload} onNotify={notify} />

          <nav className="adjacent" aria-label="Continue reading">
            {payload.prev ? (
              <Link to={payload.prev.href} rel="prev" onClick={() => window.scrollTo({ top: 0 })}>
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  aria-hidden="true"
                >
                  <path d="m15 18-6-6 6-6" />
                </svg>
                <span>
                  <small>Previous</small>
                  {payload.prev.label}
                </span>
              </Link>
            ) : (
              <span />
            )}
            {payload.next ? (
              <Link to={payload.next.href} rel="next" onClick={() => window.scrollTo({ top: 0 })}>
                <span>
                  <small>Next</small>
                  {payload.next.label}
                </span>
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  aria-hidden="true"
                >
                  <path d="m9 18 6-6-6-6" />
                </svg>
              </Link>
            ) : null}
          </nav>

          <div className="docs-meta-bar">
            <span>
              WellTaut {payload.activeEdition}
              {payload.archive ? '' : ' SDK preview'}
            </span>
            <a href={payload.markdownHref}>Markdown</a>
            <a href="#content">Back to top</a>
          </div>
        </div>

        <aside ref={outlineRef} className="outline" aria-label="In this article">
          {payload.headings.length > 0 ? (
            <nav aria-label="On this page">
              <strong>On this page</strong>
              <div>
                {payload.headings.map((item) => (
                  <a
                    key={item.id}
                    href={`#${item.id}`}
                    aria-current={activeHeading === item.id ? 'location' : undefined}
                  >
                    {item.text}
                  </a>
                ))}
              </div>
            </nav>
          ) : null}
          <div className="page-actions">
            <a href={payload.markdownHref}>
              <svg
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.9"
                aria-hidden="true"
              >
                <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                <path d="M14 2v6h6M8 13h8M8 17h6" />
              </svg>
              View Markdown
            </a>
            <a href={payload.permalink} data-permalink onClick={copyPermalink}>
              <svg
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.9"
                aria-hidden="true"
              >
                <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
                <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
              </svg>
              Copy versioned link
            </a>
          </div>
        </aside>
      </div>
      <div className="docs-toast" role="status">
        {toast}
      </div>
    </div>
  );
}

function DocsLoader({
  pathname,
  onDrawerChange,
}: {
  readonly pathname: string;
  readonly onDrawerChange: (open: boolean) => void;
}) {
  const payload = use(getDocsPagePromise(pathname));
  return <DocsContent payload={payload} onDrawerChange={onDrawerChange} />;
}

export function DocsPage({ onDrawerChange }: { readonly onDrawerChange: (open: boolean) => void }) {
  const location = useLocation();
  return (
    <Suspense
      fallback={
        <p role="status" className="py-8 text-sm text-muted">
          Loading documentation...
        </p>
      }
    >
      <DocsLoader pathname={location.pathname} onDrawerChange={onDrawerChange} />
    </Suspense>
  );
}
