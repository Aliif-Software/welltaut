import type { EvaluationTraceEvent, WtEngine, WtValidation } from '@welltaut/core';
import { useState, useSyncExternalStore } from 'react';
import { Link } from 'react-router-dom';

// Keep engine notifications out of the workspace render loop while the inspector is closed.
export function createTraceStore() {
  let latest: EvaluationTraceEvent | undefined;
  const listeners = new Set<() => void>();
  return {
    record(event: EvaluationTraceEvent) {
      latest = event;
      listeners.forEach((notify) => notify());
    },
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => {
        listeners.delete(notify);
      };
    },
    read: () => latest,
  };
}

interface Props {
  engine: WtEngine;
  validation: WtValidation;
  trace: ReturnType<typeof createTraceStore>;
}

function Inspection({ engine, validation, trace }: Props) {
  const event = useSyncExternalStore(trace.subscribe, trace.read);
  const [showSchema, setShowSchema] = useState(false);
  const schema = engine.getSchema();
  const fields = Array.from(new Set([...Object.keys(engine.getBlackboard().snapshot()), ...Object.keys(schema)]));
  const [selected, select] = useState('');
  const path = fields.includes(selected) ? selected : (fields.find((key) => engine.explain(key).rule) ?? fields[0]);
  const info = path ? engine.explain(path) : undefined;
  const results = validation.validateAll();
  const issues = results.filter((result) => !result.valid);
  function nodes(title: string, paths: string[]) {
    return (
      <div className="min-w-0">
        <h3 className="mb-1 font-medium text-muted">{title}</h3>
        <div className="flex max-h-32 flex-wrap gap-1 overflow-auto">
          {paths.length === 0
            ? 'None'
            : paths.map((key) => (
                <button
                  type="button"
                  key={key}
                  onClick={() => select(key)}
                  className="max-w-full truncate rounded border border-muted bg-surface px-2 py-1 font-mono text-brand-text hover:border-brand-text"
                >
                  {key}
                </button>
              ))}
        </div>
      </div>
    );
  }
  return (
    <div className="space-y-3 border-t border-line py-4 text-sm">
      <div className="flex flex-wrap gap-x-6 gap-y-1 font-mono text-xs">
        <span>{fields.length} fields</span>
        <span>
          {event
            ? `Last calculation · ${event.evaluatedPaths.length} evaluated in ${event.durationMs.toFixed(2)} ms`
            : 'Waiting for an edit'}
        </span>
        <span>
          {results.length - issues.length} of {results.length} fields valid
        </span>
      </div>
      {issues.length > 0 && (
        <ul className="max-h-28 overflow-auto text-danger">
          {issues.map((issue) => (
            <li key={issue.path}>
              <button type="button" onClick={() => select(issue.path)}>
                {issue.path} · {issue.errors.map((error) => error.message).join(', ')}
              </button>
            </li>
          ))}
        </ul>
      )}
      {info && (
        <div className="grid items-center gap-3 rounded-lg border border-line bg-inset p-3 md:grid-cols-[1fr_1.3fr_1fr]">
          {nodes('Inputs →', info.dependencies)}
          <div className="min-w-0 space-y-2">
            <select
              aria-label="Inspect field"
              className="w-full rounded border border-muted bg-surface p-2 font-mono"
              value={path}
              onChange={(e) => select(e.target.value)}
            >
              {fields.map((key) => (
                <option key={key}>{key}</option>
              ))}
            </select>
            <code className="block break-all">
              {info.rule ?? 'Input'} = {info.error?.message ?? String(info.value ?? '—')}
            </code>
          </div>
          {nodes('→ Dependents', info.dependents)}
        </div>
      )}
      <details onToggle={(e) => setShowSchema(e.currentTarget.open)}>
        <summary className="cursor-pointer font-medium text-brand-text">Live schema</summary>
        {showSchema && (
          <pre className="mt-2 max-h-64 overflow-auto rounded bg-inset p-3 text-xs">
            {JSON.stringify(schema, null, 2)}
          </pre>
        )}
      </details>
    </div>
  );
}

export function WorkspaceTools(props: Props & { label: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="mx-auto mb-4 border-b border-line text-foreground print:hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
        <span className="font-medium">
          <Link className="text-brand-text underline underline-offset-2" to="/demos">
            Demos
          </Link>{' '}
          <span className="mx-1 text-muted">/</span> {props.label}
        </span>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="min-h-10 rounded-md border border-muted bg-surface px-3 font-medium text-brand-text hover:border-brand-text"
        >
          {open ? 'Close inspector' : 'Inspect engine'}
        </button>
      </div>
      {open && <Inspection {...props} />}
    </div>
  );
}
