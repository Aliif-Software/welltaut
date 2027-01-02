import { Link } from 'react-router-dom';

import { demos, type Demo } from './registry';

export function intent(demo: Demo) {
  const preload = () => {
    void demo.load().catch(() => {
      /* The workspace boundary handles a failed navigation. */
    });
  };
  return { onPointerEnter: preload, onFocus: preload };
}

export function DemoIcon({ demo }: { demo: Demo }) {
  return (
    <svg
      aria-hidden="true"
      className="shrink-0 text-brand-text"
      width="22"
      height="22"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinejoin="round"
      strokeLinecap="round"
    >
      <path d={demo.icon} />
    </svg>
  );
}

export function DemoCards({ compact = false }: { compact?: boolean }) {
  return (
    <div className="grid gap-5 md:grid-cols-2">
      {demos.map((demo) => (
        <Link
          key={demo.path}
          to={demo.path}
          {...intent(demo)}
          className="group min-w-0 overflow-hidden rounded-xl border border-line bg-surface transition-colors hover:border-brand"
        >
          {!compact && (
            <div aria-hidden="true" className="border-b border-line bg-inset px-4 py-8 sm:px-8">
              <table className="mx-auto w-full max-w-sm border-collapse bg-surface text-right font-mono text-sm tabular-nums shadow-sm">
                <tbody>
                  {demo.preview.map((row, i) => (
                    <tr key={i} className="first:bg-brand-soft first:text-brand-text last:font-semibold">
                      {row.map((cell, j) => (
                        <td key={j} className="border border-line px-2 py-2 first:text-left sm:px-3">
                          {cell}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="space-y-2 p-5">
            <h2 className="flex items-center gap-3 text-lg font-semibold">
              <DemoIcon demo={demo} />
              {demo.label}
              <span className="ml-auto text-brand-text" aria-hidden="true">
                →
              </span>
            </h2>
            <p className="text-sm text-dim">{demo.description}</p>
            {!compact && (
              <ul className="flex flex-wrap gap-x-4 gap-y-1 pt-3 text-xs font-medium text-brand-text">
                {demo.capabilities.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            )}
          </div>
        </Link>
      ))}
    </div>
  );
}

export function Gallery() {
  return (
    <section className="mx-auto max-w-5xl space-y-6 text-foreground">
      <h1 className="text-3xl font-bold tracking-tight">Interactive demos</h1>
      <p className="max-w-prose text-dim">
        Change an input, then open the engine inspector to see which formulas ran and what changed.
      </p>
      <DemoCards />
      {demos
        .filter((d) => d.lessons.length)
        .map((demo) => (
          <section key={demo.path} className="pt-4">
            <h2 className="mb-3 text-lg font-semibold">{demo.label} worksheets</h2>
            <div className="grid gap-x-8 sm:grid-cols-2">
              {demo.lessons.map(({ slug, title }, i) => (
                <Link
                  {...intent(demo)}
                  key={slug}
                  to={demo.path + '/' + slug}
                  className="flex items-center gap-3 border-t border-line py-3 text-sm font-medium hover:text-brand-text"
                >
                  <span className="font-mono text-muted">{String(i + 1).padStart(2, '0')}</span>
                  {title}
                  <span className="ml-auto text-brand-text" aria-hidden="true">
                    →
                  </span>
                </Link>
              ))}
            </div>
          </section>
        ))}
    </section>
  );
}
