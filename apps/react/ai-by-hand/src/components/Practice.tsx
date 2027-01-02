import type { Block } from '../engine/matrixBuilder';

import s from '../workbook.module.css';

type Props = {
  active: Block;
  targets: Block[];
  switchTarget: (name: string) => void;
  hint: number;
  help: (level: number) => void;
  reveal: boolean;
  show: (flag: boolean) => void;
  path: string;
  value: (path: string) => string;
};

export function Practice({ active, targets, switchTarget, hint, help, reveal, show, path, value }: Props) {
  const key = active.cells[0][0];
  const grade = active.cells.flat().includes(path) ? value('grade_' + path) : '';
  const complete = value('complete_' + key) === '1';
  return (
    <section className={s.training}>
      <div className={s.controls}>
        <label>
          Practice{' '}
          <select value={active.name} onChange={(e) => switchTarget(e.target.value)}>
            {targets.map((m) => (
              <option key={m.name} value={m.name}>
                {m.name} · {m.label}
              </option>
            ))}
          </select>
        </label>
        <button onClick={() => help((hint + 1) % 3)}>{['Hint', 'Substitute values', 'Hide hints'][hint]}</button>
        <button aria-pressed={reveal} onClick={() => show(!reveal)}>
          Reveal answer
        </button>
        <strong aria-live="polite">
          {value('correct_' + key)} / {value('total_' + key)} correct · {value('progress_' + key)}%{' '}
          {complete ? 'Complete' : ''}
        </strong>
        <span>
          {value('completedMatrices')} of {targets.length} matrices complete ({value('lessonProgress')}%)
        </span>
      </div>
      <p role="status">
        {!reveal && grade === '-1'
          ? 'Too low. Check each term and include the bias if shown.'
          : !reveal && grade === '-2'
            ? 'Too high. Check the signs and any scaling or normalization.'
            : 'Use exact integers or stay within 0.05 for other values.'}
      </p>
    </section>
  );
}
