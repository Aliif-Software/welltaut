import { lazy, Suspense, useState } from 'react';
import { Link } from 'react-router-dom';

const QuoteGraph = lazy(async () => ({
  default: (await import('./QuoteGraph')).QuoteGraph,
}));

type RuntimeId = 'ts' | 'python' | 'dotnet' | 'c';

type RuntimeSnippet = {
  readonly id: RuntimeId;
  readonly label: string;
  readonly command: string;
  readonly note: string;
};

const RUNTIME_SNIPPETS: readonly RuntimeSnippet[] = [
  {
    id: 'ts',
    label: 'TypeScript',
    command: 'npm install @welltaut/core@blood',
    note: 'Embedded WebAssembly for Node, browsers, and workers. TypeScript 0.3.1 stays on latest.',
  },
  {
    id: 'python',
    label: 'Python',
    command: 'pip install welltaut==0.0.2',
    note: 'Bundles the WebAssembly engine for Wasmtime on Python 3.11+.',
  },
  {
    id: 'dotnet',
    label: '.NET',
    command: 'dotnet add package WellTaut --version 0.0.2',
    note: 'Includes native libraries for Linux, macOS, and Windows (x64 and arm64).',
  },
  {
    id: 'c',
    label: 'C',
    command: 'tar -xzf welltaut-sdk-0.0.2-linux-x64.tar.gz',
    note: 'Archive ships welltaut.h, all six native libraries, and C bindings linked with json-c.',
  },
];

export function LandingPage() {
  const [runtimeId, setRuntimeId] = useState<RuntimeId>('ts');
  const [copiedId, setCopiedId] = useState<RuntimeId | null>(null);

  const active = RUNTIME_SNIPPETS.find((item) => item.id === runtimeId) ?? (RUNTIME_SNIPPETS[0] as RuntimeSnippet);

  function selectRuntime(id: RuntimeId) {
    setRuntimeId(id);
    setCopiedId(null);
  }

  function copyCommand() {
    if (typeof navigator === 'undefined' || !navigator.clipboard) return;
    void navigator.clipboard.writeText(active.command).then(
      () => setCopiedId(active.id),
      () => setCopiedId(null),
    );
  }

  return (
    <div className="space-y-10 pb-6">
      <section className="max-w-4xl space-y-3.5 pt-1">
        <h1 className="text-[clamp(1.9rem,3.6vw,2.75rem)] font-bold leading-[1.08] tracking-[-0.025em] text-foreground">
          Exact rules for complex forms and pricing.
        </h1>
        <p className="max-w-[66ch] text-base leading-relaxed text-dim">
          Define formulas once, edit any input, and recompute only the fields that depend on it. Exact decimal math runs
          identically across TypeScript, Python, .NET, C, and WebAssembly.
        </p>
        <div className="flex flex-wrap items-center gap-3 pt-1">
          <Link
            to="/demo"
            className="inline-flex h-10 items-center rounded-md bg-brand px-4 text-sm font-medium text-on-brand transition-colors hover:bg-brand-hover"
          >
            Try the invoice demo
          </Link>
          <Link
            to="/ai-by-hand"
            className="inline-flex h-10 items-center rounded-md border border-line bg-surface px-4 text-sm font-medium text-foreground transition-colors hover:border-line-hover hover:bg-surface-hover"
          >
            Try AI by Hand
          </Link>
          <Link
            to="/playground"
            className="inline-flex h-10 items-center rounded-md border border-line bg-surface px-4 text-sm font-medium text-foreground transition-colors hover:border-line-hover hover:bg-surface-hover"
          >
            Open the playground
          </Link>
          <Link
            to="/docs"
            className="inline-flex h-10 items-center px-2 text-sm font-medium text-brand-text underline-offset-4 hover:text-brand-text-hover hover:underline"
          >
            Read the docs
          </Link>
        </div>
      </section>

      <Suspense
        fallback={
          <section
            aria-label="Interactive quote calculation graph"
            className="rounded-lg border border-line bg-surface"
          >
            <div className="border-b border-line px-4 py-3 sm:px-5">
              <h2 className="text-sm font-semibold text-foreground">Live quote graph</h2>
              <p className="text-xs text-muted">Loading interactive calculation engine...</p>
            </div>
            <div className="px-3 py-4">
              <div className="mx-auto w-full max-w-[1116px] min-h-[482px] lg:aspect-[1116/482]" />
            </div>
          </section>
        }
      >
        <QuoteGraph />
      </Suspense>

      <section aria-label="Install SDK preview" className="border-t border-line pt-8">
        <div className="flex flex-col gap-5 lg:flex-row lg:items-start lg:justify-between">
          <div className="space-y-1.5">
            <h2 className="text-base font-semibold text-foreground">Install the 0.0.2 SDK preview</h2>
            <p className="max-w-md text-xs leading-relaxed text-muted">{active.note}</p>
          </div>
          <div className="w-full max-w-xl space-y-2.5">
            <div role="tablist" aria-label="SDK runtime" className="flex flex-wrap gap-1 border-b border-line">
              {RUNTIME_SNIPPETS.map((item) => {
                const selected = item.id === active.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    onClick={() => selectRuntime(item.id)}
                    className={`border-b-2 px-3 py-1.5 text-xs font-medium transition-colors ${
                      selected ? 'border-brand text-foreground' : 'border-transparent text-muted hover:text-foreground'
                    }`}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>
            <div className="flex items-center justify-between gap-3 rounded-md border border-line bg-surface px-3.5 py-2.5">
              <code className="overflow-x-auto whitespace-nowrap font-mono text-xs text-foreground">
                {active.command}
              </code>
              <button
                type="button"
                onClick={copyCommand}
                className="shrink-0 rounded border border-line bg-inset px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:border-line-hover hover:bg-surface-hover"
              >
                {copiedId === active.id ? 'Copied' : 'Copy'}
              </button>
            </div>
          </div>
        </div>
      </section>

      <section
        aria-label="Core capabilities"
        className="grid grid-cols-1 gap-8 border-t border-line pt-8 md:grid-cols-3"
      >
        <div className="space-y-2">
          <h2 className="text-sm font-semibold text-foreground">Exact decimal arithmetic</h2>
          <p className="text-xs leading-relaxed text-muted">
            Full rational math preserves precision through intermediate divisions and rounds only at field boundaries.
            Eligible invoices stay on the 32 KiB scalar WebAssembly module (8.17 ms Chrome startup).
          </p>
        </div>
        <div className="space-y-2">
          <h2 className="text-sm font-semibold text-foreground">Incremental graph updates</h2>
          <p className="text-xs leading-relaxed text-muted">
            Edits propagate only to affected dependents with atomic rollback, previews, visibility rules, and undo/redo.
            At 50,000 fields, warmed edits average 4.5 µs in Node and 4.7 µs in C.
          </p>
        </div>
        <div className="space-y-2">
          <h2 className="text-sm font-semibold text-foreground">One ABI across runtimes</h2>
          <p className="text-xs leading-relaxed text-muted">
            Use the same schema and command protocol in TypeScript, Python, .NET, C, and WebAssembly workers. Inspect
            the{' '}
            <Link
              to="/docs/benchmarks"
              className="text-brand-text underline underline-offset-2 hover:text-brand-text-hover"
            >
              benchmarks
            </Link>{' '}
            or the{' '}
            <Link to="/docs/abi" className="text-brand-text underline underline-offset-2 hover:text-brand-text-hover">
              JSON protocol
            </Link>
            .
          </p>
        </div>
      </section>
    </div>
  );
}
