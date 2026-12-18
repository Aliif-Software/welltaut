import { Link, useParams } from 'react-router-dom';

import { docsGroups, docsPages, sectionId } from '../../../shared/docs-content';

export function DocsPanel() {
  const { page: pageSlug } = useParams<{ page?: string }>();
  const defaultPage = docsPages[0];
  if (!defaultPage) return null;
  const page = docsPages.find((item) => item.slug === (pageSlug ?? 'overview')) ?? defaultPage;
  const pageIndex = docsPages.findIndex((item) => item.slug === page.slug);
  const previousPage = pageIndex > 0 ? docsPages[pageIndex - 1] : undefined;
  const nextPage =
    pageIndex >= 0 && pageIndex < docsPages.length - 1 ? docsPages[pageIndex + 1] : undefined;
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
    document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    history.replaceState(null, '', `${location.pathname}#${id}`);
  };

  return (
    <div className="w-full pb-12">
      <details className="mb-6 rounded-lg border border-line bg-surface lg:hidden">
        <summary className="cursor-pointer px-4 py-3 text-sm font-medium text-foreground">
          Documentation menu
        </summary>
        <nav className="grid grid-cols-2 gap-4 border-t border-line p-4">
          {groups.map((group) => (
            <div key={group.name}>
              <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted">
                {group.name}
              </p>
              <ul className="space-y-1">
                {group.pages.map((item) => (
                  <li key={item.slug}>
                    <Link
                      to={`/docs/${item.slug}`}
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
                <p className="mb-2 px-2 text-xs font-semibold uppercase tracking-wide text-muted">
                  {group.name}
                </p>
                <ul className="space-y-1">
                  {group.pages.map((item) => (
                    <li key={item.slug}>
                      <Link
                        to={`/docs/${item.slug}`}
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

        <article className="min-w-0 max-w-3xl">
          <header className="mb-8 border-b border-line pb-6">
            <p className="text-xs font-semibold uppercase tracking-wide text-muted">{page.group}</p>
            <h1 className="mt-1 text-2xl font-semibold tracking-tight text-foreground">
              {page.title}
            </h1>
            <p className="mt-2 text-sm text-muted">{page.summary}</p>
          </header>

          <div className="space-y-10">
            {page.sections.map((section) => (
              <section
                key={section.title}
                id={sectionId(section.title)}
                className="scroll-mt-20 space-y-3"
              >
                <h2 className="text-lg font-semibold tracking-tight text-foreground">
                  {section.title}
                </h2>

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
                        {link.href.startsWith('http') ? (
                          <a
                            href={link.href}
                            target="_blank"
                            rel="noreferrer"
                            className="block h-full rounded-lg border border-line bg-surface p-3 transition-colors hover:border-line-hover hover:bg-surface-hover"
                          >
                            <span className="flex items-center gap-1 font-medium text-foreground">
                              {link.label} <span aria-hidden="true">↗</span>
                            </span>
                            {link.description ? (
                              <span className="mt-1 block text-xs text-muted">
                                {link.description}
                              </span>
                            ) : null}
                          </a>
                        ) : (
                          <Link
                            to={link.href}
                            onClick={scrollToTop}
                            className="block h-full rounded-lg border border-line bg-surface p-3 transition-colors hover:border-line-hover hover:bg-surface-hover"
                          >
                            <span className="flex items-center gap-1 font-medium text-foreground">
                              {link.label} <span aria-hidden="true">→</span>
                            </span>
                            {link.description ? (
                              <span className="mt-1 block text-xs text-muted">
                                {link.description}
                              </span>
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
                <span className="mt-1 block text-sm font-medium text-foreground">
                  ← {previousPage.title}
                </span>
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
                <span className="mt-1 block text-sm font-medium text-foreground">
                  {nextPage.title} →
                </span>
              </Link>
            ) : null}
          </nav>
        </article>

        <aside className="hidden xl:block">
          <div className="sticky top-20 border-l border-line pl-4">
            <p className="mb-3 text-xs font-semibold uppercase tracking-wide text-muted">
              On this page
            </p>
            <ul className="space-y-2">
              {page.sections.map((section) => (
                <li key={section.title}>
                  <a
                    className="block text-xs leading-5 text-dim hover:text-foreground"
                    href={`#${sectionId(section.title)}`}
                    onClick={(event) => scrollTo(event, section.title)}
                  >
                    {section.title}
                  </a>
                </li>
              ))}
            </ul>
          </div>
        </aside>
      </div>
    </div>
  );
}
