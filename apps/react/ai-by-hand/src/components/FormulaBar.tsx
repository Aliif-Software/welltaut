import type { WtEngine } from 'welltaut';

import { format } from '../format';
import { Inspector } from './Inspector';

import s from './matrix.module.css';

type FormulaProps = {
  select: (path: string) => void;
  info: ReturnType<WtEngine['explain']>;
  read: (path: string) => string;
  hidden: Set<string>;
  trial: boolean;
  hint: number;
  engine: WtEngine;
};

export function FormulaBar({ select, info, read, hidden, trial, hint, engine }: FormulaProps) {
  const { rule, path, dependencies } = info;
  const masked = hidden.has(path);
  const number = (path: string) => (hidden.has(path) ? '?' : format(read(path)));
  const symbolic = rule?.replaceAll('*', '×');
  const numeric = symbolic?.replace(/\b[A-Za-z_]\w*\b/g, (path) => (dependencies.includes(path) ? number(path) : path));
  return (
    <aside className={s.formula}>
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
                    <button key={i} onClick={() => select(token)}>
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
        <code>= {number(path)}</code>
      </div>
      <div className={s.legend}>
        <span className={s.input}>Editable</span>
        <span className={s.up}>Upstream</span>
        <span className={s.down}>Downstream</span>
      </div>
      <Inspector {...{ engine, path, hidden, read, select }} />
    </aside>
  );
}
