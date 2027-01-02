import type { WtEngine } from 'welltaut';

import { append, prompts, promptCommands, vocab } from '../engine/transformer';
import { format } from '../format';

import s from '../workbook.module.css';

type Props = {
  engine: WtEngine;
  read: (p: string) => string;
  value: (p: string) => string;
  change: (p: string, v: number, trial?: boolean) => void;
  clear: () => void;
  hidden: Set<string>;
  select: (p: string) => void;
  point: (p: string) => void;
};

export function Generation({ engine, read, value, change, clear, hidden, select, point }: Props) {
  const n = Number(value('length'));
  const stopped = value('canGenerate') !== '1';
  const temp = Number(read('temperature'));
  const ids = Array.from({ length: n }, (_, i) => Number(value('token_' + i)));
  const best = Number(read('argmax'));
  const masked = hidden.has('prob_0');
  return (
    <section className={s.generation}>
      <div className={s.controls}>
        <select
          aria-label="Starter prompt"
          value=""
          onChange={(e) => engine.execute(promptCommands(prompts[+e.target.value]))}
        >
          <option value="" disabled>
            Starter prompt
          </option>
          {prompts.map((a, i) => (
            <option key={i} value={i}>
              {a.map((k) => vocab[k]).join(' ')}
            </option>
          ))}
        </select>
        <strong>{ids.map((k) => vocab[k]).join(' ')}</strong>
        <small>{n} / 4</small>
        <button disabled={stopped || !Number.isFinite(best)} onClick={() => append(engine)}>
          Next Token
        </button>
        <label>
          Temperature {temp}
          <input
            type="range"
            min=".25"
            max="2"
            step=".25"
            value={temp}
            onChange={(e) => change('temperature', +e.target.value, true)}
            onPointerUp={(e) => change('temperature', +e.currentTarget.value)}
            onKeyUp={(e) => change('temperature', +e.currentTarget.value)}
            onPointerCancel={clear}
            onBlur={clear}
          />
        </label>
        {[0.5, 1, 2].map((t) => (
          <button
            key={t}
            onMouseEnter={() => change('temperature', t, true)}
            onMouseLeave={clear}
            onClick={() => change('temperature', t)}
          >
            {t}×
          </button>
        ))}
      </div>
      <div className={s.words}>
        {vocab.map((word, i) => {
          const p = 'prob_' + i;
          return (
            <button
              key={p}
              disabled={stopped}
              aria-pressed={!masked && best === i}
              className={!masked && value(p) !== read(p) ? s.changed : ''}
              onMouseEnter={() => point(p)}
              onMouseLeave={() => point('')}
              onClick={() => {
                select(p);
                append(engine, i);
              }}
            >
              {word} <code>{masked ? '?' : format(read(p))}</code>
            </button>
          );
        })}
      </div>
      <small>
        {n === 4
          ? 'Context full. Undo or choose another prompt.'
          : stopped
            ? 'End of sequence. Undo or choose another prompt.'
            : 'Next Token chooses the highest probability. Click a word to append it instead.'}
      </small>
    </section>
  );
}
