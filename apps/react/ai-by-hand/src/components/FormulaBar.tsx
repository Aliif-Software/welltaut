import { useRef, useState, useSyncExternalStore } from 'react';
import type { WtEngine } from 'welltaut';

import { type Instruction, pseudocode, purpose } from '../engine/pseudocode';
import { format, formulaTokens, substitute } from '../format';
import { CalculationSteps } from './CalculationSteps';

import s from './matrix.module.css';

const icons = {
  back: 'm15 5-7 7 7 7',
  forward: 'm9 5 7 7-7 7',
  undo: 'M9 4 3 10l6 6M3 10h11a6 6 0 0 1 6 6v3',
  redo: 'm15 4 6 6-6 6m6-6H10a6 6 0 0 0-6 6v3',
  reset: 'M3 4v6h6M3.5 10a8.5 8.5 0 1 1 1 7',
  inspect: 'M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0Zm-2 5 6 6',
};

export function ActionIcon({ name }: { name: keyof typeof icons }) {
  return (
    <svg
      aria-hidden="true"
      width="17"
      height="17"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={icons[name]} />
    </svg>
  );
}

const widePanel = '(min-width: 1280px)';
const shortCalculation = 6;
function subscribeWidth(notify: () => void) {
  const query = globalThis.matchMedia?.(widePanel);
  query?.addEventListener('change', notify);
  return () => query?.removeEventListener('change', notify);
}
const isWide = () => globalThis.matchMedia?.(widePanel).matches ?? false;

function StepDetails({
  steps,
  preference,
  remember,
}: {
  steps: Instruction[];
  preference?: boolean;
  remember: (open: boolean) => void;
}) {
  const wide = useSyncExternalStore(subscribeWidth, isWide, () => false);
  // Switching formula branches can change the number of rows mid-preview.
  const [initiallyShort] = useState(steps.length <= shortCalculation);
  const expanded = preference ?? (wide && initiallyShort);
  return (
    <details
      open={expanded}
      onToggle={(event) => {
        const open = event.currentTarget.open;
        if (open !== expanded) remember(open);
      }}
    >
      <summary>Calculation steps ({steps.length})</summary>
      <CalculationSteps steps={steps} />
    </details>
  );
}

type Destination = { field: string; visit: () => void };
type FormulaProps = {
  engine: WtEngine;
  dependents: string[];
  back?: Destination;
  forward?: Destination;
  children: React.ReactNode;
  canvas: React.ReactNode;
  select: (path: string) => void;
  info: ReturnType<WtEngine['explain']>;
  read: (path: string) => string;
  hidden: Set<string>;
  trial: boolean;
  hint: number;
  inspect: (path: string) => void;
};

export function FormulaBar({
  back,
  forward,
  engine,
  dependents,
  children,
  canvas,
  select,
  info,
  read,
  hidden,
  trial,
  hint,
  inspect,
}: FormulaProps) {
  const formula = useRef<HTMLElement>(null);
  const { rule, path, dependencies } = info;
  const masked = hidden.has(path);
  const number = (path: string) => (hidden.has(path) ? '?' : format(read(path)));
  const summary = !masked && rule && purpose(path, rule);
  const steps = !masked && rule ? pseudocode(engine, path, hidden, trial ? read : undefined) : [];
  function follow(field: string) {
    select(field);
    formula.current?.focus({ preventScroll: true });
  }
  const numeric = rule && substitute(rule, dependencies, hidden, read);
  const [preferences, setPreferences] = useState(() => new Map<string, boolean>());
  return (
    <div className={s.workspace}>
      <div className={s.toolbar} role="group" aria-label="Worksheet controls">
        <div className={s.legend}>
          <span className={s.input}>Editable</span>
          <span className={s.up}>Upstream</span>
          <span className={s.down}>Downstream</span>
        </div>
        {children}
        <button
          className={s.inspect}
          aria-haspopup="dialog"
          title="Right-click a cell or press Shift+F10 on it to inspect"
          onClick={() => inspect(path)}
        >
          <ActionIcon name="inspect" /> Inspect
        </button>
      </div>
      <aside ref={formula} tabIndex={-1} className={s.formula}>
        <div>
          <div className={s.navigation}>
            <button
              type="button"
              aria-label="Back to previous field"
              title={back ? 'Back to ' + back.field : 'Back'}
              disabled={!back}
              onClick={back?.visit}
            >
              <ActionIcon name="back" />
            </button>
            <button
              type="button"
              aria-label="Forward to next field"
              title={forward ? 'Forward to ' + forward.field : 'Forward'}
              disabled={!forward}
              onClick={forward?.visit}
            >
              <ActionIcon name="forward" />
            </button>
          </div>
          <strong>{trial ? 'Preview' : 'ƒ𝑥'}</strong>
          <code>{path}</code>
          <div className={s.math} key={path} title={info.error?.message}>
            {masked && !hint ? (
              'Enter your answer or choose Hint'
            ) : rule ? (
              <>
                <div>
                  {formulaTokens(rule).map((token, i) =>
                    dependencies.includes(token) ? (
                      <button key={i} onClick={() => follow(token)}>
                        {token}
                      </button>
                    ) : (
                      token
                    ),
                  )}
                </div>
                {(!masked || hint === 2) && <small>{numeric}</small>}
              </>
            ) : path === 'useExp' ? (
              'Softmax setting · ' + (read(path) === '1' ? 'True softmax · eᶻ' : 'Integer softmax · 2ᶻ')
            ) : path === 'causal' ? (
              'Causal mask · ' + (read(path) === '1' ? 'On' : 'Off')
            ) : (
              'Input value · No formula'
            )}
          </div>
          <code>
            {!masked && number(path) !== read(path) ? '≈' : '='} {number(path)}
          </code>
        </div>
        {!masked && (
          <section className={s.explanation} key={path}>
            {summary && <p>{summary}</p>}
            {steps.length > 0 && (
              <StepDetails
                steps={steps}
                preference={preferences.get(path)}
                remember={(open) => setPreferences((previous) => new Map(previous).set(path, open))}
              />
            )}
            {dependents.length > 0 && (
              <details>
                <summary>Used by ({dependents.length})</summary>
                <div className={s.related}>
                  {dependents.map((field) => (
                    <button key={field} onClick={() => follow(field)}>
                      {field}
                    </button>
                  ))}
                </div>
              </details>
            )}
          </section>
        )}
      </aside>
      <div className={s.canvas}>{canvas}</div>
    </div>
  );
}
