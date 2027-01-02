import { useHotkeys } from '@tanstack/react-hotkeys';
import { useMemo, useRef } from 'react';
import type { WtEngine, WtValidation } from 'welltaut';

import type { WorkbookLinks } from '../engine/lessons';
import type { Block, Workbook } from '../engine/matrixBuilder';
import { vocab } from '../engine/transformer';
import { Cell } from './Cell';
import { Connections } from './Connections';

import s from './matrix.module.css';

type CanvasProps = {
  workbook: Workbook;
  links: WorkbookLinks;
  validation: WtValidation;
  fullTrace: boolean;
  selected: string;
  info: ReturnType<WtEngine['explain']>;
  hidden: Set<string>;
  preview: Record<string, string>;
  value: (path: string) => string;
  read: (path: string) => string;
  point: (path: string) => void;
  inspect: (path: string) => void;
  select: (path: string) => void;
  clear: () => void;
  change: (path: string, value: string | number, trial?: boolean) => void;
};

export function visibleCells({ cells, tokenAxis }: Block, length: number) {
  if (!tokenAxis || !length) return cells;
  const rows = tokenAxis === 'columns' ? cells : cells.slice(0, length);
  return tokenAxis === 'rows' ? rows : rows.map((row) => row.slice(0, length));
}

function Steps({
  selected,
  validation,
  change,
  clear,
}: Pick<CanvasProps, 'selected' | 'validation' | 'change' | 'clear'>) {
  return (
    <div className={s.steps}>
      {[-1, 1].map((n) => {
        const next = () => String(validation.engine.explain((n === 1 ? 'inc_' : 'dec_') + selected).value);
        return (
          <button
            key={n}
            aria-label={selected + (n === 1 ? ' +1' : ' -1')}
            onMouseEnter={() => change(selected, next(), true)}
            onMouseLeave={clear}
            onClick={() => change(selected, next())}
          >
            {n === 1 ? '+1' : '−1'}
          </button>
        );
      })}
    </div>
  );
}

export function MatrixCanvas({
  workbook,
  links,
  validation,
  info,
  fullTrace,
  selected,
  hidden,
  preview,
  value,
  read,
  point,
  inspect,
  select,
  clear,
  change,
}: CanvasProps) {
  const length = workbook.schema.length ? Number(value('length')) : 0;
  const visible = useMemo(
    () => new Set(workbook.blocks.flatMap((block) => visibleCells(block, length).flat())),
    [workbook, length],
  );
  const upstream = useMemo(
    () => (fullTrace ? links.upstream(info.path, visible) : undefined),
    [links, info.path, visible, fullTrace],
  );
  function provenance(path: string) {
    if (path === info.path) return s.focus;
    if (info.dependencies.includes(path)) return s.up;
    if (upstream?.has(path)) return s.ancestor;
    if (info.dependents.includes(path)) return s.down;
    return '';
  }
  function renderCell(cells: string[][], i: number, j: number) {
    const path = cells[i][j];
    const tone = provenance(path);
    // Only paint the outside edges of contiguous references.
    const same = (neighbor?: string) => neighbor && provenance(neighbor) === tone;
    const edges =
      tone === s.up || tone === s.ancestor || tone === s.down
        ? [
            same(cells[i - 1]?.[j]) ? '' : 'top',
            same(cells[i + 1]?.[j]) ? '' : 'bottom',
            same(cells[i][j - 1]) ? '' : 'left',
            same(cells[i][j + 1]) ? '' : 'right',
          ].join(' ')
        : '';
    const practice = hidden.has(path);
    return (
      <Cell
        key={path + String(practice)}
        path={path}
        {...{ point, select, change, clear, validation, practice }}
        editable={!workbook.schema[path].rule}
        preview={preview[path]}
        grade={practice ? read('grade_' + path) : undefined}
        heat={workbook.probability.has(path) ? read('heat_' + path) : undefined}
        tone={tone}
        edges={edges}
        selected={selected === path && !workbook.schema[path].rule}
      />
    );
  }
  const paper = useRef<HTMLDivElement>(null);
  useHotkeys(
    [
      { hotkey: 'Shift+F10', callback: inspectCell },
      { hotkey: 'ContextMenu', callback: inspectCell },
    ],
    { target: paper, ignoreInputs: false, preventDefault: false, stopPropagation: false },
  );
  function inspectCell(event: React.SyntheticEvent | KeyboardEvent) {
    const cell = (event.target as Element).closest<HTMLElement>('[data-path]');
    if (!cell?.dataset.path) return;
    event.preventDefault();
    inspect(cell.dataset.path);
  }
  return (
    <div
      ref={paper}
      className={s.paper}
      onContextMenu={(event) => {
        if (!event.shiftKey) inspectCell(event);
      }}
    >
      <Connections fullTrace={fullTrace} path={info.path} links={links.parents} context={length} />
      {workbook.stages.map(({ title, blocks }, index) => (
        <section className={s.row} key={title}>
          <h2>
            <span>{String(index + 1).padStart(2, '0')}</span>
            {title}
          </h2>
          <div className={s.flow}>
            {blocks.map((block) => {
              const cells = visibleCells(block, length);
              const editable = cells.some((row) => row.some((path) => !workbook.schema[path].rule));
              const adjust =
                editable && !workbook.schema[selected]?.rule && cells.some((row) => row.includes(selected));
              const tokenLabel = (i: number) => (length ? vocab[Number(value('token_' + i))] : 't' + i);
              const column = (i: number) =>
                block.tokenAxis === 'both' || block.tokenAxis === 'columns'
                  ? tokenLabel(i)
                  : length && cells[0].length === vocab.length
                    ? vocab[i]
                    : 'd' + i;
              const rowLabel = (i: number) =>
                block.name === 'E'
                  ? vocab[i]
                  : block.tokenAxis === 'columns' || block.name === 'vocabW'
                    ? 'd' + i
                    : tokenLabel(i);
              const axis = block.tokenAxis || (length > 0 && (cells[0].length === vocab.length || block.name === 'E'));
              return (
                <div className={s.block} data-block={block.name} key={block.name}>
                  <div className={s.caption} data-editable={editable || undefined}>
                    {block.label}
                    {adjust ? (
                      <Steps {...{ selected, validation, change, clear }} />
                    ) : (
                      <small>
                        {cells.length}×{cells[0].length}
                      </small>
                    )}
                  </div>
                  {axis && (
                    <div className={s.axes}>
                      {cells[0].map((p, j) => (
                        <span key={p}>{column(j)}</span>
                      ))}
                    </div>
                  )}
                  <div className={s.matrix} role="group" aria-label={block.label}>
                    {cells.map((row, i) => (
                      <div
                        className={s.matrixRow}

                        key={row[0]}
                      >
                        {axis && cells.length > 1 && (
                          <span className={s.rowLabel} aria-hidden>
                            {rowLabel(i)}
                          </span>
                        )}
                        {row.map((_, j) => renderCell(cells, i, j))}
                      </div>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      ))}
    </div>
  );
}
