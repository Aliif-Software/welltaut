import { formatForDisplay, useHotkeys } from '@tanstack/react-hotkeys';
import { useCallback, useState, useRef } from 'react';

import type { DemoProps } from '../../../site/src/demos/contract';
import { ActionIcon, FormulaBar } from './components/FormulaBar';
import { Generation } from './components/Generation';
import { Inspector } from './components/Inspector';
import { MatrixCanvas, visibleCells } from './components/MatrixCanvas';
import { Practice } from './components/Practice';
import { Textbook } from './components/Textbook';
import { Training } from './components/Training';
import { lessons } from './engine/lessons';
import { startXor } from './engine/networks';
import { clearAnswers } from './engine/practice';
import { useWorkbook } from './useWorkbook';

import s from './workbook.module.css';

const fieldHistoryLimit = 100;

export function App({ themeControl, ...host }: DemoProps & { themeControl?: React.ReactNode }) {
  // Open the attention worksheet first.
  const [localIndex, choose] = useState(3);
  const [textbook, setTextbook] = useState(false);
  const [fullTrace, setFullTrace] = useState(true);
  const index = host.lesson ?? localIndex;
  const [sessions, remember] = useState<Record<number, number>>(() => ({ [index]: 0 }));
  if (!(index in sessions)) remember({ ...sessions, [index]: 0 });
  const focusLesson = useRef(false);
  return Object.entries(sessions).map(([key, revision]) => (
    <Workbook
      themeControl={themeControl}
      {...{ fullTrace, setFullTrace, textbook, setTextbook }}
      key={key + '-' + revision}
      index={Number(key)}
      current={Number(key) === index}
      focusLesson={focusLesson}
      choose={(next) => {
        if (next === index) return;
        focusLesson.current = true;
        (host.onLesson ?? choose)(next);
      }}
      host={host}
      reset={() => remember({ ...sessions, [index]: revision + 1 })}
    />
  ));
}

function HistoryShortcuts({ historyShortcut }: { historyShortcut: (event: KeyboardEvent) => void }) {
  useHotkeys(
    [
      { hotkey: 'Control+Z', callback: historyShortcut },
      { hotkey: 'Meta+Z', callback: historyShortcut },
      { hotkey: 'Control+Shift+Z', callback: historyShortcut },
      { hotkey: 'Shift+Meta+Z', callback: historyShortcut },
      { hotkey: 'Control+Y', callback: historyShortcut },
    ],
    { preventDefault: false, stopPropagation: false },
  );
  return null;
}

function Workbook({
  index,
  current,
  focusLesson,
  choose,
  reset,
  themeControl,
  fullTrace,
  setFullTrace,
  textbook,
  setTextbook,
  host,
}: {
  textbook: boolean;
  setTextbook: (value: boolean) => void;
  fullTrace: boolean;
  setFullTrace: (value: boolean) => void;
  host: DemoProps;
  current: boolean;
  focusLesson: React.RefObject<boolean>;
  themeControl?: React.ReactNode;
  index: number;
  choose: (i: number) => void;
  reset: () => void;
}) {
  const model = useWorkbook(index, host.onTrace);
  const { workbook, targets, engine, validation, links, read, value, preview, clear, change, error } = model;
  const { history, historyState } = model;
  const root = useRef<HTMLDivElement>(null);
  const enabled = current && host.active !== false;
  const lesson = lessons[index];
  // Field navigation is independent of undo/redo and excludes hover previews.
  const [trail, setTrail] = useState({ fields: [lesson.focus], index: 0 });

  const [hover, point] = useState('');
  const [inspecting, setInspecting] = useState(false);

  const [target, solve] = useState('');
  const [reveal, show] = useState(false);
  const [hint, help] = useState(0);
  const [wasEnabled, setWasEnabled] = useState(enabled);
  if (enabled !== wasEnabled) {
    setWasEnabled(enabled);
    if (!enabled) {
      setInspecting(false);
      clear();
      point('');
    }
  }
  const nav = useCallback(
    (el: HTMLElement | null) => {
      if (!el || !enabled) return;
      const tab = el.children[index];
      if (!(tab instanceof HTMLElement)) return;
      el.scrollLeft = tab.offsetLeft - (el.clientWidth - tab.offsetWidth) / 2;
      if (focusLesson.current) {
        focusLesson.current = false;
        tab.focus({ preventScroll: true });
      }
    },
    [index, enabled, focusLesson],
  );
  const select = useCallback((p: string) => {
    point('');
    setTrail((previous) => {
      if (previous.fields[previous.index] === p) return previous;
      const fields = [...previous.fields.slice(0, previous.index + 1), p].slice(-fieldHistoryLimit);
      return { fields, index: fields.length - 1 };
    });
  }, []);
  function navigate(index: number) {
    point('');
    clear();
    setTrail({ ...trail, index });
  }
  function inspect(field: string) {
    clear();
    select(field);
    setInspecting(true);
  }
  const length = Number(value('length'));
  function visibleField(field: string) {
    if (!length) return field;
    const owner = workbook.blocks.find((block) => block.tokenAxis && block.cells.some((row) => row.includes(field)));
    return owner && !visibleCells(owner, length).some((row) => row.includes(field)) ? owner.cells[0][0] : field;
  }
  const selected = visibleField(trail.fields[trail.index]);
  const path = hover ? visibleField(hover) : selected;
  function neighbor(direction: -1 | 1) {
    for (let i = trail.index + direction; i >= 0 && i < trail.fields.length; i += direction) {
      const field = trail.fields[i];
      if (field !== selected && visibleField(field) === field) return { field, visit: () => navigate(i) };
    }
  }
  const info = engine.explain(path);
  const active = targets.find((m) => m.name === target);
  const hidden = new Set(reveal ? [] : active?.cells.flat());
  function switchTarget(name: string) {
    if (name === target) return;
    if (!name) clearAnswers(engine, targets, target);
    solve(name);
    show(false);
    help(0);
    clear();
    select(targets.find((m) => m.name === name)?.cells[0][0] ?? lesson.focus);
  }
  const replay = useCallback(
    (forward: boolean) => {
      clear();
      const before = String(engine.explain('practiceExit').value);
      if (!(forward ? history.redo() : history.undo())) return;
      if (before === engine.explain('practiceExit').value) return;
      const restored = forward ? undefined : targets.find((m) => m.name === before.split(':')[1]);
      solve(restored?.name ?? '');
      select(restored?.cells[0][0] ?? lesson.focus);
      show(false);
      help(0);
    },
    [clear, engine, history, lesson.focus, select, targets],
  );
  function historyShortcut(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing) return;
    const node = event.target;
    if (
      node instanceof Element &&
      node !== document.body &&
      (!root.current?.contains(node) || node.closest('dialog, input, textarea, select, [contenteditable]'))
    )
      return;
    event.preventDefault();
    replay(event.shiftKey || event.key.toLowerCase() === 'y');
  }
  if (!current) return null;
  const initial = targets.find((m) => m.cells.flat().includes(lesson.focus)) ?? targets[0];
  return (
    <>
      {enabled && !inspecting && <HistoryShortcuts historyShortcut={historyShortcut} />}
      {hidden.size === 0 && host.renderTools?.(engine, validation)}
      <div
        ref={root}
        className={s.app}
        data-large-workbook={workbook.blocks.length >= 14 || undefined}
        onFocusCapture={() => point('')}
      >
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
            <button aria-pressed={!!target} onClick={() => switchTarget(target || initial.name)}>
              Solve by Hand
            </button>
          </div>
          {themeControl}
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
              <button aria-pressed={textbook} onClick={() => setTextbook(!textbook)}>
                Textbook view
              </button>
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
                  {read('matched')} / 4 correct · {read('edits')} edits ·{' '}
                  {read('solved') === '1' ? 'Solved' : 'Match every target with as few edits as possible.'}
                </span>
              )}
            </div>
          )}
          {workbook.schema.temperature && (
            <Generation {...{ engine, read, value, change, hidden, select, point }} clear={clear} />
          )}
          {active && <Practice {...{ active, targets, switchTarget, hint, help, reveal, show, path }} value={read} />}
          <FormulaBar
            back={neighbor(-1)}
            forward={neighbor(1)}
            canvas={
              <>
                {/* Keep the diagram on the selection while the formula follows hover. */}
                {textbook && (
                  <Textbook
                    key={selected}
                    {...{ workbook, read, hidden, length, select }}
                    info={engine.explain(selected)}
                  />
                )}
                <MatrixCanvas
                  inspect={inspect}
                  workbook={workbook}
                  {...{
                    links,
                    validation,
                    info,
                    selected,
                    fullTrace,
                    hidden,
                    value,
                    read,
                    point,
                    select,
                    change,
                    preview,
                  }}
                  clear={clear}
                />
              </>
            }
            {...{ info, read, hidden, hint, select, inspect, engine }}
            dependents={info.dependents.filter((field) => links.owner.has(field) && visibleField(field) === field)}
            trial={!!Object.keys(preview).length}
          >
            <label className={s.trace} title="Trace all upstream inputs. Uncheck for immediate connections only.">
              <input type="checkbox" checked={fullTrace} onChange={(event) => setFullTrace(event.target.checked)} />
              Full trace
            </label>
            <button
              title={'Undo · ' + formatForDisplay('Mod+Z')}
              disabled={!historyState.canUndo}
              onClick={() => replay(false)}
            >
              <ActionIcon name="undo" /> Undo
            </button>
            <button
              title={'Redo · ' + formatForDisplay('Mod+Shift+Z')}
              disabled={!historyState.canRedo}
              onClick={() => replay(true)}
            >
              <ActionIcon name="redo" /> Redo
            </button>
            <button title="Reset lesson" onClick={reset}>
              <ActionIcon name="reset" /> Reset lesson
            </button>
          </FormulaBar>
          {inspecting && host.active !== false && (
            <Inspector {...{ engine, hidden, read, select }} path={selected} close={() => setInspecting(false)} />
          )}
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
    </>
  );
}
