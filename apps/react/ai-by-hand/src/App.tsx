import { useWtHistory } from '@welltaut/react';
import { useEffect, useState, useRef } from 'react';

import { FormulaBar } from './components/FormulaBar';
import { Generation } from './components/Generation';
import { MatrixCanvas } from './components/MatrixCanvas';
import { Practice } from './components/Practice';
import { Training } from './components/Training';
import { lessons } from './engine/lessons';
import { startXor } from './engine/networks';
import { clearAnswers } from './engine/practice';
import { useWorkbook } from './useWorkbook';

import s from './workbook.module.css';

export function App({ themeControl }: { themeControl?: React.ReactNode }) {
  // Open the attention worksheet first.
  const [index, choose] = useState(3);
  const [reset, restart] = useState(0);
  return (
    <Workbook
      themeControl={themeControl}
      key={index + '-' + reset}
      index={index}
      choose={choose}
      reset={() => restart(reset + 1)}
    />
  );
}

function Workbook({
  index,
  choose,
  reset,
  themeControl,
}: {
  themeControl?: React.ReactNode;
  index: number;
  choose: (i: number) => void;
  reset: () => void;
}) {
  const model = useWorkbook(index);
  const { workbook, targets, engine, validation, links, read, value, preview, clear, change, error } = model;
  const history = useWtHistory(engine);
  const { undo, redo } = history;
  const nav = useRef<HTMLElement>(null);
  useEffect(() => {
    const el = nav.current;
    const tab = el?.children[index] as HTMLElement;
    if (el && tab) el.scrollLeft = tab.offsetLeft - (el.clientWidth - tab.offsetWidth) / 2;
  }, [index]);
  const lesson = lessons[index];
  const [selected, select] = useState(lesson.focus);
  const [hover, point] = useState('');

  const [target, solve] = useState('');
  const [reveal, show] = useState(false);
  const [hint, help] = useState(0);
  const path = hover || selected;
  const info = engine.explain(path);
  const active = targets.find((m) => m.name === target);
  const hidden = new Set(reveal ? [] : active?.cells.flat());
  function switchTarget(name: string) {
    if (!name) clearAnswers(engine, targets);
    solve(name);
    show(false);
    help(0);
    clear();
    select(targets.find((m) => m.name === name)?.cells[0][0] ?? lesson.focus);
  }
  useEffect(() => {
    function keys(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        clear();
        if (e.shiftKey) redo();
        else undo();
      }
    }
    window.addEventListener('keydown', keys);
    return () => window.removeEventListener('keydown', keys);
  }, [undo, redo, clear]);
  const initial = targets.find((m) => m.cells.flat().includes(lesson.focus)) ?? targets[0];
  return (
    <div className={s.app}>
      <header>
        <div className={s.brand}>
          <i>
            {Array.from({ length: 9 }, (_, i) => (
              <b key={i} />
            ))}
          </i>
          LLM by Hand
        </div>
        <div className={s.tabs}>
          <button aria-pressed={!target} onClick={() => switchTarget('')}>
            Explore
          </button>
          <button aria-pressed={!!target} onClick={() => switchTarget(initial.name)}>
            Solve by Hand
          </button>
        </div>
        <div className={s.history}>
          <button
            disabled={!history.canUndo}
            onClick={() => {
              clear();
              undo();
            }}
          >
            ↶ Undo
          </button>
          <button
            disabled={!history.canRedo}
            onClick={() => {
              clear();
              redo();
            }}
          >
            ↷ Redo
          </button>
          <button onClick={reset}>↺ Reset lesson</button>
          {themeControl}
        </div>
      </header>
      <nav ref={nav}>
        {lessons.map((l, i) => (
          <button key={l.title} aria-current={index === i} onClick={() => choose(i)}>
            <span>{i < 6 ? '0' + (i + 1) : 'Lab'}</span>
            {l.title}
          </button>
        ))}
      </nav>
      <div className={s.sheet}>
        <section className={s.intro}>
          <div>
            <h1>{lesson.title}</h1>
            <p>{lesson.description}</p>
          </div>
          <div className={s.controls}>
            {workbook.schema.causal && !workbook.schema.temperature && (
              <button
                role="switch"
                aria-checked={value('causal') === '1'}
                onMouseEnter={() => change('causal', value('causal') === '1' ? 0 : 1, true)}
                onMouseLeave={clear}
                onClick={() => change('causal', value('causal') === '1' ? 0 : 1)}
              >
                <i className={read('causal') === '1' ? s.on : undefined} /> Causal mask
              </button>
            )}
            {workbook.schema.useExp && (
              <select
                aria-label="Softmax"
                value={value('useExp')}
                onChange={(e) => change('useExp', Number(e.target.value))}
              >
                <option value="0">Integer softmax · 2ᶻ</option>
                <option value="1">True softmax · eᶻ</option>
              </select>
            )}
          </div>
        </section>
        {error && (
          <p className={s.error} role="alert">
            {error}
          </p>
        )}
        {workbook.operation && <Training model={model} hidden={hidden} />}
        {workbook.schema.challenge && (
          <div className={s.controls}>
            <button onClick={() => startXor(engine, workbook)}>Start XOR challenge</button>
            {value('challenge') === '1' && (
              <span role="status">
                {value('matched')} / 4 correct · {value('edits')} edits ·{' '}
                {value('solved') === '1' ? 'Solved' : 'Match every target with as few edits as possible.'}
              </span>
            )}
          </div>
        )}
        {workbook.schema.temperature && (
          <Generation {...{ engine, read, value, change, hidden, select, point }} clear={clear} />
        )}
        {active && <Practice {...{ active, targets, switchTarget, hint, help, reveal, show, path, value }} />}
        <FormulaBar {...{ info, read, hidden, hint, select, engine }} trial={!!Object.keys(preview).length} />
        <MatrixCanvas
          workbook={workbook}
          {...{ links, validation, info, hidden, value, read, point, select, change, preview }}
          clear={clear}
        />
        <footer>
          Powered by WellTaut · Decimal precision
          <span>
            {workbook.schema.useExp && value('useExp') === '0'
              ? 'Integer softmax rounds each logit before exponentiation.'
              : 'Values displayed to two decimal places.'}
          </span>
        </footer>
      </div>
    </div>
  );
}
