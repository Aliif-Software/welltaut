import { useLayoutEffect, useRef, useState } from 'react';
import type { WtEngine } from 'welltaut';

import { pseudocode, purpose } from '../engine/pseudocode';
import { substitute } from '../format';
import { CalculationSteps } from './CalculationSteps';

import s from './inspector.module.css';

type Props = {
  path: string;
  engine: WtEngine;
  hidden: Set<string>;
  select: (path: string) => void;
  read: (path: string) => string;
  close: () => void;
};

type View = { path: string; expanded: string[]; scroll: number; step: number };

export function Inspector({ path, engine, hidden, select, read, close }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const [history, setHistory] = useState<View[]>([]);
  const previous = history.at(-1);
  const restore = useRef<View | null>(null);
  const [expanded, setExpanded] = useState([path]);
  useLayoutEffect(() => {
    ref.current?.showModal();
  }, []);
  useLayoutEffect(() => {
    const view = restore.current;
    if (!list.current) return;
    list.current.scrollTop = view?.scroll ?? 0;
    if (view) {
      list.current.children[view.step]?.querySelector('button')?.focus({ preventScroll: true });
      restore.current = null;
    } else if (previous) back.current?.focus();
  }, [path, previous]);

  function navigate(field: string, step: number) {
    setHistory([...history, { path, expanded, scroll: list.current?.scrollTop ?? 0, step }]);
    setExpanded([field]);
    select(field);
  }
  function goBack() {
    setHistory(history.slice(0, -1));
    if (!previous) return;
    restore.current = previous;
    setExpanded(previous.expanded);
    select(previous.path);
  }
  const root = engine.explain(path);
  const fields = hidden.has(path) ? [path] : [...root.dependencies, path];

  return (
    <dialog onClose={close} ref={ref} className={s.tree} aria-label="Calculation debugger">
      <div className={s.debugHeader}>
        <strong>Calculation debugger</strong>
        <button onClick={() => ref.current?.close()}>Close</button>
      </div>
      <div className={s.debugTarget}>
        <button ref={back} disabled={!previous} onClick={goBack} title={previous && 'Back to ' + previous.path}>
          ← Back
        </button>
        <code aria-live="polite">{path}</code>
      </div>
      <p>
        {hidden.has(path)
          ? 'This answer is hidden during practice.'
          : root.dependencies.length
            ? 'Expand a calculation to follow each operation. The arrow (←) stores a result. Select a field to trace its inputs.'
            : root.rule
              ? 'This formula uses no other fields.'
              : 'This field supplies an input value directly.'}
      </p>
      <ol ref={list} className={s.debugSteps}>
        {fields.map((field, index) => {
          const final = field === path;
          const { dependencies, rule, error } = final ? root : engine.explain(field);
          const masked = hidden.has(field);
          const open = expanded.includes(field);
          const formula = masked ? undefined : rule?.replaceAll('*', '×');
          const numeric = open && formula && substitute(formula, dependencies, hidden, read);
          const steps = open && formula ? pseudocode(engine, field, hidden) : [];
          const summary = open && !masked && rule && purpose(field, rule);
          return (
            <li key={field} className={s.step} data-result={final || undefined}>
              <span>{index + 1}</span>
              <span>{masked ? 'Hidden' : !rule ? 'Read input' : final ? 'Result' : 'Calculate'}</span>
              {final || masked ? <code>{field}</code> : <button onClick={() => navigate(field, index)}>{field}</button>}
              <code>{masked ? '?' : (error?.message ?? read(field))}</code>
              {formula && (
                <button
                  aria-label={(open ? 'Collapse ' : 'Expand ') + field}
                  aria-expanded={open}
                  onClick={() => setExpanded(open ? expanded.filter((item) => item !== field) : [...expanded, field])}
                >
                  {open ? '−' : '+'}
                </button>
              )}
              {open && formula && (
                <dl>
                  {summary && (
                    <>
                      <dt>Purpose</dt>
                      <dd>{summary}</dd>
                    </>
                  )}
                  {steps.length > 0 && (
                    <>
                      <dt>Pseudocode</dt>
                      <dd>
                        <CalculationSteps steps={steps} />
                      </dd>
                    </>
                  )}
                  <dt>Formula</dt>
                  <dd>
                    <code>{formula}</code>
                  </dd>
                  {dependencies.length > 0 && (
                    <>
                      <dt>With values</dt>
                      <dd>
                        <code>{numeric}</code>
                      </dd>
                    </>
                  )}
                </dl>
              )}
            </li>
          );
        })}
      </ol>
    </dialog>
  );
}
