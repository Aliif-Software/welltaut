import { useRef, useState } from 'react';
import type { WtEngine } from 'welltaut';

import s from './matrix.module.css';

type Props = {
  path: string;
  engine: WtEngine;
  hidden: Set<string>;
  select: (path: string) => void;
  read: (path: string) => string;
};

function Dependency({ path, engine, hidden, select, read, root = false }: Props & { root?: boolean }) {
  const [expanded, toggle] = useState(root);
  const { dependencies, rule, error } = engine.explain(path);
  const masked = hidden.has(path);
  return (
    <li>
      <div>
        {dependencies.length > 0 && !masked && (
          <button aria-expanded={expanded} aria-label={'Expand ' + path} onClick={() => toggle(!expanded)}>
            {expanded ? '−' : '+'}
          </button>
        )}
        <button onClick={() => select(path)}>{path}</button>
        <code>{masked ? '?' : (error?.message ?? read(path))}</code>
      </div>
      {expanded && !masked && rule && (
        <>
          <small>{rule}</small>
          <ul>
            {dependencies.map((dep) => (
              <Dependency key={dep} path={dep} {...{ engine, hidden, select, read }} />
            ))}
          </ul>
        </>
      )}
    </li>
  );
}

export function Inspector(props: Props) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDialogElement>(null);
  return (
    <>
      <button
        className={s.inspect}
        onClick={() => {
          setOpen(true);
          ref.current?.showModal();
        }}
      >
        Inspect
      </button>
      <dialog onClose={() => setOpen(false)} ref={ref} className={s.tree} aria-label="Calculation debugger">
        <div>
          <strong>Calculation debugger</strong>
          <button onClick={() => ref.current?.close()}>Close</button>
        </div>
        <p>Expand a path to trace its inputs. Select a field name to make it the root.</p>
        <ul>{open && <Dependency {...props} key={props.path} root />}</ul>
      </dialog>
    </>
  );
}
