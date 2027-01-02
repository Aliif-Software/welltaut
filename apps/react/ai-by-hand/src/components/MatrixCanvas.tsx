import type { WtEngine, WtValidation } from 'welltaut';

import type { Block, Workbook } from '../engine/matrixBuilder';
import { vocab } from '../engine/transformer';
import { Cell } from './Cell';
import { Connections } from './Connections';

import s from './matrix.module.css';

type CanvasProps = {
  workbook: Workbook;
  links: Map<string, Set<string>>;
  validation: WtValidation;
  info: ReturnType<WtEngine['explain']>;
  hidden: Set<string>;
  preview: Record<string, string>;
  value: (path: string) => string;
  read: (path: string) => string;
  point: (path: string) => void;
  select: (path: string) => void;
  clear: () => void;
  change: (path: string, value: string | number, trial?: boolean) => void;
};

function visibleCells({ cells, tokenAxis }: Block, length: number) {
  if (!tokenAxis || !length) return cells;
  const rows = tokenAxis === 'columns' ? cells : cells.slice(0, length);
  return tokenAxis === 'rows' ? rows : rows.map((row) => row.slice(0, length));
}

function provenance(info: CanvasProps['info'], path: string) {
  if (path === info.path) return s.focus;
  if (info.dependencies.includes(path)) return s.up;
  if (info.dependents.includes(path)) return s.down;
  return '';
}

export function MatrixCanvas({
  workbook,
  links,
  validation,
  info,
  hidden,
  preview,
  value,
  read,
  point,
  select,
  clear,
  change,
}: CanvasProps) {
  const length = workbook.schema.length ? Number(value('length')) : 0;
  function renderCell(path: string) {
    const practice = hidden.has(path);
    return (
      <Cell
        key={path + String(practice)}
        path={path}
        {...{ point, select, change, clear, validation, practice }}
        editable={!workbook.schema[path].rule}
        preview={preview[path]}
        grade={practice ? value('grade_' + path) : undefined}
        heat={workbook.probability.has(path) ? read('heat_' + path) : undefined}
        tone={provenance(info, path)}
      />
    );
  }
  return (
    <div className={s.paper}>
      <Connections links={links} context={length} />
      {workbook.stages.map(({ title, blocks }, index) => (
        <section className={s.row} key={title}>
          <h2>
            <span>{String(index + 1).padStart(2, '0')}</span>
            {title}
          </h2>
          <div className={s.flow}>
            {blocks.map((block) => {
              const cells = visibleCells(block, length);
              const tokenLabel = (i: number) => (length ? vocab[Number(value('token_' + i))] : 't' + i);
              const column = (i: number) =>
                block.tokenAxis === 'both' || block.tokenAxis === 'columns'
                  ? tokenLabel(i)
                  : length && cells[0].length === vocab.length
                    ? vocab[i]
                    : 'd' + i;
              const rowLabel = (i: number) =>
                block.name === 'E' ? vocab[i] : block.tokenAxis === 'columns' ? 'd' + i : tokenLabel(i);
              const axis = block.tokenAxis || (length > 0 && (cells[0].length === vocab.length || block.name === 'E'));
              return (
                <div className={s.block} data-block={block.name} key={block.name}>
                  <div className={s.caption}>
                    {block.label}
                    <small>
                      {cells.length}×{cells[0].length}
                    </small>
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
                        data-axis={axis && cells.length > 1 ? rowLabel(i) : undefined}
                        key={row[0]}
                      >
                        {row.map(renderCell)}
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
