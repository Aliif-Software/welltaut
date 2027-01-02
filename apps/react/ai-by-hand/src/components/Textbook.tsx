import { useState } from 'react';
import type { WtEngine } from 'welltaut';

import type { Workbook } from '../engine/matrixBuilder';
import { format, formulaTokens, operand } from '../format';
import { visibleCells } from './MatrixCanvas';

import s from './textbook.module.css';

const attentionLabels: Record<string, string> = {
  Q: 'Queries · Q',
  K: 'Keys · Kᵀ',
  V: 'Values · V',
  score: 'Scores',
  A: 'Attention · A',
};
function roleFor(name: string, computed: boolean) {
  if (/^(?:[ab]_)?(?:W|b\d*$)|^vocabW/.test(name)) return 'weight';
  if (/^(?:[ab]_)?K$/.test(name)) return 'key';
  return computed ? 'intermediate' : 'input';
}

type Props = {
  workbook: Workbook;
  info: ReturnType<WtEngine['explain']>;
  read: (field: string) => string;
  hidden: Set<string>;
  length: number;
  select: (field: string) => void;
};

export function Textbook({ workbook, info, read, hidden, length, select }: Props) {
  const [step, setStep] = useState(0);
  const { path, rule, dependencies } = info;
  const masked = hidden.has(path);
  const inputs = masked ? [] : dependencies;
  const blocks = workbook.blocks;
  function matrix(field: string) {
    const block = blocks.find((b) => b.cells.some((row) => row.includes(field)));
    const cells = block && visibleCells(block, length);
    if (!block || !cells?.some((row) => row.includes(field)))
      return { name: field, cells: [[field]], tokenAxis: undefined };
    return { name: block.name, cells, tokenAxis: block.tokenAxis };
  }
  const sources = new Map<string, ReturnType<typeof matrix>>();
  const roles = new Map<string, string>();
  for (const field of inputs) {
    const block = matrix(field);
    sources.set(block.name, block);
    roles.set(field, roleFor(block.name, !!workbook.schema[field]?.rule));
  }
  // Only group the dot products emitted by matmul and scaled attention scores.
  const products = Array.from(rule?.matchAll(/\b(\w+) \* (\w+)\b/g) ?? [], (match) => [match[1], match[2]]);
  const sum = products.map((pair) => pair.join(' * ')).join(' + ');
  const scaled = rule === '(' + sum + ') / SQRT(' + products.length + ')';
  const paired =
    inputs.length > 0 &&
    products.length > 0 &&
    (scaled || rule === sum) &&
    products.flat().every((field) => roles.has(field));
  const steps = paired ? products : inputs.map((field) => [field]);
  const active = steps[step - 1];
  const sourceBlocks = Array.from(sources.values());
  const result = matrix(path);
  // Some products use transposed storage. Only put × between grids in multiplication order.
  const showProduct =
    paired &&
    sourceBlocks.length === 2 &&
    sourceBlocks[0].cells.some((row) => products.every(([left], i) => row[i] === left)) &&
    sourceBlocks[1].cells[0].some((_, column) =>
      products.every(([, right], i) => sourceBlocks[1].cells[i]?.[column] === right),
    );
  const value = (field: string) => (hidden.has(field) ? '?' : read(field));
  function grid(block: ReturnType<typeof matrix>, output = false) {
    const references = output ? [path] : inputs.filter((field) => block.cells.some((row) => row.includes(field)));
    const role = output ? (rule ? 'result' : roleFor(block.name, false)) : roles.get(references[0]);
    const label = block.tokenAxis && attentionLabels[block.name.replace(/^[ab]_/, '')];
    return (
      <div className={s.matrix} key={block.name}>
        <strong>{label ?? block.name}</strong>
        <div className={s.frame}>
          {block.cells.map((row) => (
            <div key={row[0]}>
              {row.map((field) => {
                const used = references.includes(field);
                return (
                  <button
                    key={field}
                    title={field + ' = ' + value(field)}
                    aria-label={'Select ' + field + ', value ' + value(field)}
                    onClick={() => select(field)}
                    data-role={used ? role : undefined}
                    data-active={(used && !output && active?.includes(field)) || undefined}
                  >
                    {hidden.has(field) ? '?' : format(read(field))}
                  </button>
                );
              })}
            </div>
          ))}
        </div>
        <small>
          {block.cells.length} × {block.cells[0].length}
        </small>
      </div>
    );
  }
  return (
    <figure className={s.figure} aria-label="Textbook view">
      <figcaption>
        <strong>{path}</strong>
        <span aria-live="polite">
          {masked
            ? 'Answer hidden during practice'
            : !rule
              ? 'Input value'
              : active
                ? (paired ? 'Multiply ' : 'Read ') + active.join(' × ')
                : paired
                  ? scaled
                    ? 'Add the products and divide by √' + products.length
                    : 'Multiply matching entries and add the products'
                  : inputs.length
                    ? 'Follow the highlighted values into the formula'
                    : 'Constant value'}
        </span>
        {steps.length > 0 && (
          <div className={s.controls}>
            <button aria-label="Previous diagram step" onClick={() => setStep(step === 0 ? steps.length : step - 1)}>
              ←
            </button>
            <span>{active ? step + ' / ' + steps.length : 'Overview'}</span>
            <button
              aria-label="Next diagram step"
              onClick={() => setStep(active && step === steps.length ? 0 : step + 1)}
            >
              →
            </button>
          </div>
        )}
      </figcaption>
      <div className={s.flow}>
        {sources.size > 0 && (
          <>
            <div className={s.sources}>
              {showProduct ? (
                <>
                  {grid(sourceBlocks[0])}
                  <span className={s.times}>×</span>
                  {grid(sourceBlocks[1])}
                </>
              ) : (
                sourceBlocks.map((block) => grid(block))
              )}
            </div>
            <svg viewBox="0 0 64 18" aria-hidden="true">
              <path d="M1 9H61 M52 2L62 9L52 16" />
            </svg>
          </>
        )}
        {grid(result, true)}
      </div>
      {!masked && rule && (
        <div className={s.equation}>
          <span data-role="result">{path}</span> ={' '}
          {formulaTokens(rule).map((token, i) =>
            roles.has(token) ? (
              <button
                key={i}
                title={token}
                onClick={() => select(token)}
                aria-label={'Select ' + token + ', value ' + value(token)}
                data-role={roles.get(token)}
                data-active={active?.includes(token) || undefined}
              >
                {operand(value(token))}
              </button>
            ) : (
              token
            ),
          )}
          {' = '}
          <span data-role="result">{info.error?.message ?? value(path)}</span>
        </div>
      )}
    </figure>
  );
}
