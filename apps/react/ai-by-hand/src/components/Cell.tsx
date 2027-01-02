import { useWtField } from '@welltaut/react';
import { useLayoutEffect, useRef, useState, memo } from 'react';
import { canonicalDecimal, type WtValidation } from 'welltaut';

import { set } from '../engine/commands';
import { format } from '../format';

import s from './matrix.module.css';

function decimalDraft(text: string) {
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) return;
  return text
    .replace(/^\+/, '')
    .replace(/^(-?)\./, (_, sign) => sign + '0.')
    .replace(/\.(?=[eE]|$)/, '');
}

type Props = {
  path: string;
  preview?: string;
  heat?: string;
  grade?: string;
  tone: string;
  edges: string;
  selected: boolean;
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
  edges,
  selected,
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
  const control = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    if (editing) control.current?.select();
  }, [editing]);
  const input = practice ? 'practice_' + path : path;
  const field = useWtField(validation, input);
  const raw = String(field.value ?? '');
  const displayed = preview ?? raw;
  const text = editing ? draft : raw;
  const result =
    practice && text !== ''
      ? grade === '1' && decimalDraft(text) !== undefined && raw !== ''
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
  const label = field.evaluationError ? 'Error' : format(displayed);
  return (
    <div
      data-path={path}
      data-edges={edges || undefined}
      data-selected={selected || undefined}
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
          ref={control}
          aria-invalid={result ? result === s.wrong : invalid}
          aria-label={path}
          maxLength={practice ? 96 : Math.max(30, raw.length + 1)}
          inputMode="decimal"
          placeholder="?"
          value={practice ? text : editing && (!changed || draft !== raw) ? draft : label}
          onFocus={() => {
            select(path);
            edit(true);
            write(raw);
          }}
          onChange={(e) => {
            const str = e.target.value;
            write(str);
            const normalized = decimalDraft(str);
            if (editable) {
              if (normalized !== undefined) change(path, normalized, editing);
              else clear();
            }
            if (practice) {
              let payload: string | null = null;
              try {
                if (normalized !== undefined)
                  payload = canonicalDecimal(normalized, validation.engine.getDecimalOptions());
              } catch {
                // A rejected draft must also remove any previously correct answer.
              }
              validation.engine.dispatch(set(input, payload));
            }
          }}
          onKeyDown={(e) => {
            if (editable && (e.key === 'Escape' || ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z'))) {
              e.preventDefault();
              write(raw);
              clear();
            }
            if (e.key === 'Enter') e.currentTarget.blur();
          }}
          onBlur={() => {
            edit(false);
            if (editable && normalized !== undefined && draft !== raw) change(path, normalized);
            else clear();
          }}
        />
      ) : (
        <button
          data-computed
          aria-label={path + ' ' + label}
          data-long={label.length > 5 || undefined}
          onFocus={() => select(path)}
        >
          {label}
        </button>
      )}
    </div>
  );
});
