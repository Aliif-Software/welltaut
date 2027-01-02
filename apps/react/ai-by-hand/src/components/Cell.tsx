import { useWtField } from '@welltaut/react';
import { useState, memo } from 'react';
import { CommandType, type WtValidation } from 'welltaut';

import { format } from '../format';

import s from './matrix.module.css';

function decimalDraft(text: string) {
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(text)) return;
  return text
    .replace(/^\+/, '')
    .replace(/^(-?)\./, (_, sign) => sign + '0.')
    .replace(/\.$/, '');
}

type Props = {
  path: string;
  preview?: string;
  heat?: string;
  grade?: string;
  tone: string;
  editable: boolean;
  practice: boolean;
  validation: WtValidation;
  point: (x: string) => void;
  select: (x: string) => void;
  clear: () => void;
  change: (path: string, v: number | string, trial?: boolean) => void;
};

export const Cell = memo(function Cell({
  path,
  preview,
  heat,
  grade,
  tone,
  editable,
  practice,
  point,
  select,
  change,
  clear,
  validation,
}: Props) {
  const [draft, write] = useState('');
  const [editing, edit] = useState(false);
  const input = practice ? 'practice_' + path : path;
  const field = useWtField(validation, input);
  const raw = String(field.value ?? '');
  const displayed = preview ?? raw;
  const text = editing ? draft : raw;
  const result =
    practice && text !== ''
      ? grade === '1' && decimalDraft(text) !== undefined && validation.validateFieldValue(input, raw).valid
        ? s.correct
        : s.wrong
      : '';
  const normalized = decimalDraft(text);
  const invalid =
    editable &&
    editing &&
    text !== '' &&
    (normalized === undefined || !validation.validateFieldValue(path, normalized).valid);
  const changed = raw !== displayed && !practice;
  return (
    <div
      data-heat={practice ? undefined : heat}
      title={field.evaluationError?.message ?? (practice ? undefined : displayed)}
      className={[s.cell, editable ? s.input : '', tone, changed ? s.changed : '', result].join(' ')}
      onMouseEnter={() => point(path)}
      onMouseLeave={() => {
        point('');
        clear();
      }}
      onClick={() => select(path)}
    >
      {practice || editable ? (
        <input
          aria-invalid={result ? result === s.wrong : invalid}
          aria-label={path}
          maxLength={practice ? 96 : 30}
          inputMode="decimal"
          placeholder="?"
          value={editing ? draft : practice ? raw : format(displayed)}
          onFocus={(e) => {
            select(path);
            edit(true);
            write(raw);
            e.target.select();
          }}
          onChange={(e) => {
            const str = e.target.value;
            write(str);
            const normalized = decimalDraft(str);
            if (editable && normalized !== undefined) change(path, normalized);
            if (practice)
              validation.engine.dispatch({ type: CommandType.SetValue, path: input, payload: normalized ?? null });
          }}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') e.currentTarget.blur();
            if (e.key === 'Enter') e.currentTarget.blur();
          }}
          onBlur={() => edit(false)}
        />
      ) : (
        <button aria-label={path} onFocus={() => select(path)}>
          {field.evaluationError ? 'Error' : format(displayed)}
        </button>
      )}
      {editable && (
        <div className={s.steps}>
          {[-1, 1].map((n) => {
            const next = () => String(validation.engine.explain((n === 1 ? 'inc_' : 'dec_') + path).value);
            return (
              <button
                key={n}
                aria-label={path + (n === 1 ? ' +1' : ' -1')}
                onMouseEnter={() => change(path, next(), true)}
                onMouseLeave={clear}
                onClick={() => change(path, next())}
              >
                {n === 1 ? '+1' : '−1'}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
});
