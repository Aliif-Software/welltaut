import { useCallback, useState } from 'react';
import { Link, useParams } from 'react-router-dom';

import { docsGroups, docsPages, sectionId } from '../../../shared/docs-content';
import { prefersReducedMotion } from '../../../shared/site-meta';

function isHttp(href: string): boolean {
  return href.startsWith('http');
}

function isNativeLink(href: string): boolean {
  return isHttp(href) || href.endsWith('.txt');
}

export function DocsPanel() {
  const { page: pageSlug } = useParams<{ page?: string }>();
  const defaultPage = docsPages[0];
  const matchedPage = defaultPage ? docsPages.find((item) => item.slug === (pageSlug ?? 'overview')) : undefined;
  const page = matchedPage ?? defaultPage;
  const isUnknownSlug = Boolean(pageSlug && !matchedPage);
  const firstSectionId = page?.sections[0] ? sectionId(page.sections[0].title) : '';
  const [activeSectionState, setActiveSectionState] = useState<{ slug: string; id: string }>({
    slug: page?.slug ?? '',
    id: firstSectionId,
  });
  const activeSection = page && activeSectionState.slug === page.slug ? activeSectionState.id : firstSectionId;

  const observeSections = useCallback(
    (container: HTMLElement | null) => {
      if (!container || !page || typeof IntersectionObserver === 'undefined') {
        return;
      }
      const slug = page.slug;
      const observer = new IntersectionObserver(
        (entries) => {
          const visible = entries
            .filter((entry) => entry.isIntersecting)
            .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
          const top = visible[0]?.target.id;
          if (top) {
            setActiveSectionState({ slug, id: top });
          }
        },
        { rootMargin: '-15% 0px -70% 0px', threshold: 0 },
      );
      for (const section of container.querySelectorAll('section[id]')) {
        observer.observe(section);
      }
      return () => observer.disconnect();
    },
    [page],
  );

  if (!page) return null;

  const pageIndex = docsPages.findIndex((item) => item.slug === page.slug);
  const previousPage = pageIndex > 0 ? docsPages[pageIndex - 1] : undefined;
  const nextPage = pageIndex >= 0 && pageIndex < docsPages.length - 1 ? docsPages[pageIndex + 1] : undefined;
  const groups = docsGroups.map((name) => ({
    name,
    pages: docsPages.filter((item) => item.group === name),
  }));

  const scrollToTop = () => {
    window.scrollTo({ top: 0 });
  };

  const scrollTo = (event: React.MouseEvent, title: string) => {
    event.preventDefault();
    const id = sectionId(title);
    setActiveSectionState({ slug: page.slug, id });
    document.getElementById(id)?.scrollIntoView({
      behavior: prefersReducedMotion() ? 'auto' : 'smooth',
      block: 'start',
    });
    history.replaceState(null, '', `${location.pathname}#${id}`);
  };

  return (
    <div className="w-full pb-12">
      <details className="mb-6 rounded-lg border border-line bg-surface lg:hidden">
        <summary className="cursor-pointer px-4 py-3 text-sm font-medium text-foreground">Documentation menu</summary>
        <nav className="grid grid-cols-2 gap-4 border-t border-line p-4">
          {groups.map((group) => (
            <div key={group.name}>
              <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted">{group.name}</p>
              <ul className="space-y-1">
                {group.pages.map((item) => (
                  <li key={item.slug}>
                    <Link
                      to={`/docs/${item.slug}`}
                      aria-current={item.slug === page.slug ? 'page' : undefined}
                      onClick={scrollToTop}
                      className={`block rounded-md px-2 py-1 text-xs leading-5 transition-colors ${item.slug === page.slug ? 'bg-surface-hover font-semibold text-foreground shadow-[inset_2px_0_0_var(--color-brand)]' : 'text-dim hover:bg-surface-hover hover:text-foreground'}`}
                    >
                      {item.title}
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </nav>
      </details>

      <div className="grid grid-cols-1 gap-10 lg:grid-cols-[180px_minmax(0,1fr)] xl:grid-cols-[180px_minmax(0,1fr)_200px]">
        <aside className="hidden lg:block">
          <div className="sticky top-20">
            {groups.map((group) => (
              <div key={group.name} className="mb-6">
                <p className="mb-2 px-2 text-xs font-semibold uppercase tracking-wide text-muted">{group.name}</p>
                <ul className="space-y-1">
                  {group.pages.map((item) => (
                    <li key={item.slug}>
                      <Link
                        to={`/docs/${item.slug}`}
                        aria-current={item.slug === page.slug ? 'page' : undefined}
                        onClick={scrollToTop}
                        data-cy={`docs-nav-${item.slug}`}
                        className={`block rounded-md px-2 py-1 text-xs leading-5 transition-colors ${item.slug === page.slug ? 'bg-surface-hover font-semibold text-foreground shadow-[inset_2px_0_0_var(--color-brand)]' : 'text-dim hover:bg-surface-hover hover:text-foreground'}`}
                      >
                        {item.title}
                      </Link>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </aside>

        <article key={page.slug} ref={observeSections} className="min-w-0 max-w-3xl">
          {isUnknownSlug ? (
            <p role="status" className="mb-6 rounded-lg border border-line bg-surface px-4 py-3 text-xs text-dim">
              No documentation page found for <code className="font-mono text-foreground">{pageSlug}</code>. Showing
              Overview instead.
            </p>
          ) : null}

          <header className="mb-8 border-b border-line pb-6">
            <p className="text-xs font-semibold uppercase tracking-wide text-muted">{page.group}</p>
            <h1 className="mt-1 text-2xl font-semibold tracking-tight text-foreground">{page.title}</h1>
            <p className="mt-2 text-sm text-muted">{page.summary}</p>
          </header>

          <div className="space-y-10">
            {page.sections.map((section) => (
              <section key={section.title} id={sectionId(section.title)} className="scroll-mt-20 space-y-3">
                <h2 className="text-lg font-semibold tracking-tight text-foreground">{section.title}</h2>

                {section.paragraphs?.map((paragraph) => (
                  <p key={paragraph} className="text-sm leading-relaxed text-dim">
                    {paragraph}
                  </p>
                ))}

                {section.bullets ? (
                  <ul className="list-disc space-y-1.5 pl-5 text-sm leading-relaxed text-dim">
                    {section.bullets.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                ) : null}

                {section.table ? (
                  <div className="overflow-x-auto rounded-lg border border-line">
                    <table className="w-full text-sm">
                      <thead className="bg-surface-hover text-left text-xs uppercase tracking-wide text-muted">
                        <tr>
                          {section.table.columns.map((column) => (
                            <th key={column} className="px-3 py-2 font-semibold">
                              {column}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-line">
                        {section.table.rows.map((row) => (
                          <tr key={row.join('|')}>
                            {row.map((cell, index) => (
                              <td
                                key={`${row.join('|')}-${index}`}
                                className={`px-3 py-2 align-top text-dim${index === 0 ? ' font-mono whitespace-nowrap' : ''}`}
                              >
                                {cell}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : null}

                {section.code ? (
                  <pre className="overflow-x-auto rounded-lg border border-line bg-surface p-4 text-xs leading-relaxed text-foreground">
                    <code>{section.code}</code>
                  </pre>
                ) : null}

                {section.links ? (
                  <ul className="grid gap-2 sm:grid-cols-2">
                    {section.links.map((link) => (
                      <li key={link.href}>
                        {isNativeLink(link.href) ? (
                          <a
                            href={link.href}
                            target={isHttp(link.href) ? '_blank' : undefined}
                            rel={isHttp(link.href) ? 'noopener noreferrer' : undefined}
                            className="block h-full rounded-lg border border-line bg-surface p-3 transition-colors hover:border-line-hover hover:bg-surface-hover"
                          >
                            <span className="flex items-center gap-1 font-medium text-foreground">
                              {link.label}
                              {isHttp(link.href) ? (
                                <svg
                                  xmlns="http://www.w3.org/2000/svg"
                                  width="12"
                                  height="12"
                                  fill="none"
                                  viewBox="0 0 24 24"
                                  stroke="currentColor"
                                  strokeWidth="2"
                                  className="text-muted"
                                  aria-hidden="true"
                                >
                                  <path strokeLinecap="round" strokeLinejoin="round" d="M14 5h5v5M19 5l-9 9" />
                                  <path
                                    strokeLinecap="round"
                                    strokeLinejoin="round"
                                    d="M10 6H6a1 1 0 00-1 1v11a1 1 0 001 1h11a1 1 0 001-1v-4"
                                  />
                                </svg>
                              ) : null}
                            </span>
                            {link.description ? (
                              <span className="mt-1 block text-xs text-muted">{link.description}</span>
                            ) : null}
                          </a>
                        ) : (
                          <Link
                            to={link.href}
                            onClick={scrollToTop}
                            className="block h-full rounded-lg border border-line bg-surface p-3 transition-colors hover:border-line-hover hover:bg-surface-hover"
                          >
                            <span className="flex items-center gap-1 font-medium text-foreground">{link.label}</span>
                            {link.description ? (
                              <span className="mt-1 block text-xs text-muted">{link.description}</span>
                            ) : null}
                          </Link>
                        )}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </section>
            ))}
          </div>

          <nav className="mt-12 flex items-stretch justify-between gap-4 border-t border-line pt-6">
            {previousPage ? (
              <Link
                to={`/docs/${previousPage.slug}`}
                onClick={scrollToTop}
                className="block h-full rounded-lg border border-line bg-surface p-3 transition-colors hover:border-line-hover hover:bg-surface-hover w-1/2"
              >
                <span className="text-xs text-muted">Previous</span>
                <span className="mt-1 block text-sm font-medium text-foreground">{previousPage.title}</span>
              </Link>
            ) : (
              <span className="w-1/2" />
            )}
            {nextPage ? (
              <Link
                to={`/docs/${nextPage.slug}`}
                onClick={scrollToTop}
                className="block h-full rounded-lg border border-line bg-surface p-3 transition-colors hover:border-line-hover hover:bg-surface-hover w-1/2 text-right"
              >
                <span className="text-xs text-muted">Next</span>
                <span className="mt-1 block text-sm font-medium text-foreground">{nextPage.title}</span>
              </Link>
            ) : null}
          </nav>
        </article>

        <aside className="hidden xl:block">
          <div className="sticky top-20 border-l border-line pl-4">
            <p className="mb-3 text-xs font-semibold uppercase tracking-wide text-muted">On this page</p>
            <ul className="space-y-2">
              {page.sections.map((section) => {
                const id = sectionId(section.title);
                const isActive = activeSection === id;
                return (
                  <li key={section.title}>
                    <a
                      aria-current={isActive ? 'location' : undefined}
                      className={
                        isActive
                          ? '-ml-[17px] block border-l-2 border-brand pl-[15px] text-xs leading-5 font-semibold text-foreground'
                          : 'block text-xs leading-5 text-dim hover:text-foreground'
                      }
                      href={`#${id}`}
                      onClick={(event) => scrollTo(event, section.title)}
                    >
                      {section.title}
                    </a>
                  </li>
                );
              })}
            </ul>
          </div>
        </aside>
      </div>
    </div>
  );
}
