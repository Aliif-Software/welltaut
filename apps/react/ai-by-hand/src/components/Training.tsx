import { useEngineVersion } from '@welltaut/react';
import { useState, useMemo } from 'react';
import type { WtEngine } from 'welltaut';

import { checkGradient, optimizers } from '../engine/training';
import { format } from '../format';
import type { useWorkbook } from '../useWorkbook';

import s from '../workbook.module.css';

type Model = ReturnType<typeof useWorkbook>;

function GradientCheck({ engine, paths }: { engine: WtEngine; paths: string[] }) {
  const [path, choose] = useState(paths[0]);
  const version = useEngineVersion(engine);
  const result = useMemo(() => {
    try {
      return { fields: checkGradient(engine, path) };
    } catch (error) {
      return { error: String(error) };
    }
  }, [engine, path, version]);
  const fields = result.fields;
  return (
    <div className={s.check}>
      <label>
        Parameter{' '}
        <select value={path} onChange={(e) => choose(e.target.value)}>
          {paths.map((p) => (
            <option key={p}>{p}</option>
          ))}
        </select>
      </label>
      {fields ? (
        <div aria-live="polite">
          <p>
            Two previews at ±0.0001 give losses of {format(fields.lossPlus, true)} and {format(fields.lossMinus, true)}.
          </p>
          <p>
            Central difference = ({format(fields.lossPlus, true)} − {format(fields.lossMinus, true)}) / 0.0002 ={' '}
            <b>{format(fields.numerical, true)}</b>
          </p>
          <p>
            Backpropagation = <b>{format(fields.analytical, true)}</b> · Absolute difference ={' '}
            {format(fields.gap, true)}
          </p>
          <strong>
            {fields.matches === '1'
              ? 'Gradients agree within 0.0001.'
              : 'Gradients differ. Check whether a ReLU crosses zero. At zero the workbook uses derivative 0.'}
          </strong>
        </div>
      ) : (
        <p role="alert">{result.error}</p>
      )}
    </div>
  );
}

export function Training({ model, hidden }: { model: Model; hidden: Set<string> }) {
  const { workbook, advance, clear, read, value, engine, change } = model;
  const [checking, toggle] = useState(false);
  const trial = Object.keys(model.preview).length > 0;
  const loss = read('loss_0_0');
  const formattedLoss = format(loss, true);
  const training = !!workbook.schema.optimizer;
  const optimizer = optimizers[Number(value('optimizer'))];
  if (!workbook.condition) throw new Error('Missing transition condition');
  const stopped = value(workbook.condition) !== '1';
  const paths = Object.keys(workbook.updates).filter((p) => workbook.schema['plus_' + p]);
  return (
    <section className={s.training}>
      <div className={s.controls}>
        {training && (
          <select
            aria-label="Optimizer"
            value={value('optimizer')}
            onChange={(e) => change('optimizer', e.target.value)}
          >
            {optimizers.map((name, i) => (
              <option value={i} key={name}>
                {name}
              </option>
            ))}
          </select>
        )}
        <button
          className={s.primary}
          disabled={stopped}
          onMouseEnter={() => advance(1, true)}
          onMouseLeave={clear}
          onClick={() => advance(1)}
        >
          {training ? 'Step ' + optimizer : workbook.operation}
        </button>
        <button disabled={stopped} onClick={() => advance(5)}>
          Run up to 5 steps
        </button>
        <span aria-live="polite">Step {read('iteration')}</span>
        {training && !hidden.has('loss_0_0') && (
          <span>
            Loss {formattedLoss === '0.01' && loss !== formattedLoss ? loss : formattedLoss} · Improvement{' '}
            {read('trained') === '1' ? format(read('improvement'), true) : '—'}
          </span>
        )}
        {training && !hidden.size && (
          <button aria-expanded={checking} onClick={() => toggle(!checking)}>
            Check gradient
          </button>
        )}
      </div>
      {training ? (
        <p>
          {read('challengeWon') === '1'
            ? 'Solved within five steps.'
            : read('converged') === '1'
              ? 'Converged.'
              : read('stalled') === '1'
                ? 'Parameters would not change at this precision. Adjust the learning rate or inputs.'
                : read('iteration') === '100'
                  ? 'Training limit reached. Reset to retry.'
                  : read('target_0_0') !== '1'
                    ? 'Custom target. Restore the target to 1 to play the challenge.'
                    : 'Challenge · Reduce squared loss below 0.01 within five steps.'}
        </p>
      ) : (
        stopped && <p>Twenty steps complete. Undo or reset to continue.</p>
      )}
      {checking && !hidden.size && (
        <div hidden={trial}>
          <GradientCheck engine={engine} paths={paths} />
        </div>
      )}
    </section>
  );
}
