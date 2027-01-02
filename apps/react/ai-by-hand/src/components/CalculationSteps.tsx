import type { Instruction } from '../engine/pseudocode';

import s from './matrix.module.css';

export function CalculationSteps({ steps }: { steps: Instruction[] }) {
  return (
    <div className={s.pseudocode}>
      {steps.map(({ action, code, value }, i) => (
        <div key={i} data-check={action === 'Check' || undefined}>
          <span>{action}</span>
          <code>{code}</code>
          <code>{value}</code>
        </div>
      ))}
    </div>
  );
}
