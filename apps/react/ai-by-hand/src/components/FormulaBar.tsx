import { useRef } from 'react';
import type { WtEngine } from 'welltaut';

import { format } from '../format';

import s from './matrix.module.css';

type FormulaProps = {
  children: React.ReactNode;
  select: (path: string) => void;
  info: ReturnType<WtEngine['explain']>;
  read: (path: string) => string;
  hidden: Set<string>;
  trial: boolean;
  hint: number;
  inspect: (path: string) => void;
};

export function FormulaBar({ children, select, info, read, hidden, trial, hint, inspect }: FormulaProps) {
  const formula = useRef<HTMLElement>(null);
  const { rule, path, dependencies } = info;
  const masked = hidden.has(path);
  const number = (path: string) => (hidden.has(path) ? '?' : format(read(path)));
  const symbolic = rule?.replaceAll('*', '×');
  const numeric = symbolic?.replace(/\b[A-Za-z_]\w*\b/g, (path) =>
    dependencies.includes(path) ? (hidden.has(path) ? '?' : read(path)) : path,
  );
  return (
    <aside ref={formula} tabIndex={-1} className={s.formula}>
      <div>
        <strong>{trial ? 'Preview' : 'ƒ𝑥'}</strong>
        <code>{path}</code>
        <div className={s.math} key={path} title={info.error?.message}>
          {masked && !hint ? (
            'Enter your answer or choose Hint'
          ) : rule ? (
            <>
              <div>
                {symbolic?.split(/(\b[A-Za-z_]\w*\b)/g).map((token, i) =>
                  dependencies.includes(token) ? (
                    <button
                      key={i}
                      onClick={() => {
                        select(token);
                        formula.current?.focus({ preventScroll: true });
                      }}
                    >
                      {token}
                    </button>
                  ) : (
                    token
                  ),
                )}
              </div>
              {(!masked || hint === 2) && <small>{numeric}</small>}
            </>
          ) : (
            'Input'
          )}
        </div>
        <code>
          {!masked && number(path) !== read(path) ? '≈' : '='} {number(path)}
        </code>
      </div>
      <div className={s.toolbar}>
        {children}
        <div className={s.legend}>
          <span className={s.input}>Editable</span>
          <span className={s.up}>Upstream</span>
          <span className={s.down}>Downstream</span>
        </div>
        <button
          className={s.inspect}
          aria-haspopup="dialog"
          title="Right-click a cell or press Shift+F10 on it to inspect"
          onClick={() => inspect(path)}
        >
          Inspect
        </button>
      </div>
    </aside>
  );
}
