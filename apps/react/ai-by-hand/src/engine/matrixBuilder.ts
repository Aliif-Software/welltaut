import type { WtSchema } from 'welltaut';

import { numerator } from './softmaxMode';

export { attachPracticeCells } from './practice';
export type Matrix<R extends number = number, C extends number = number> = (string[] & { readonly length: C })[] & {
  readonly length: R;
};

function dimensions(matrix: readonly (readonly unknown[])[], rows = matrix.length, cols = matrix[0]?.length) {
  if (!rows || !cols || matrix.length !== rows || matrix.some((row) => row.length !== cols))
    throw new Error(`Expected a nonempty rectangular ${rows} × ${cols} matrix`);
}

export const list = <T>(n: number, f: (i: number) => T) => Array.from({ length: n }, (_, i) => f(i));
export function transpose<R extends number, C extends number>(matrix: Matrix<R, C>): Matrix<C, R> {
  dimensions(matrix);
  return matrix[0].map((_, j) => matrix.map((row) => row[j])) as Matrix<C, R>;
}

export type Block = { name: string; cells: Matrix; label: string; tokenAxis?: 'rows' | 'columns' | 'both' };

export type Stage = { title: string; blocks: Block[] };

export class Workbook {
  schema: WtSchema = Object.create(null);
  probability = new Set<string>();
  challengeParameters = new Set<string>();

  operation?: string;
  condition?: string;

  stages: Stage[] = [];
  updates: Record<string, string> = {};

  stage(title: string) {
    this.stages.push({ title, blocks: [] });
  }

  input(path: string, value: number) {
    if (Object.hasOwn(this.schema, path)) throw new Error('Duplicate field ' + path);
    this.schema[path] = { value: String(value), numericInput: true };
    return path;
  }

  rule(path: string, rule: string) {
    if (Object.hasOwn(this.schema, path)) throw new Error('Duplicate field ' + path);
    this.schema[path] = { rule };
    return path;
  }

  grid<R extends number, C extends number>(
    name: string,
    rows: R,
    cols: C,
    cell: (i: number, j: number) => number | string,
    label = name,
  ) {
    if (!Number.isSafeInteger(rows) || !Number.isSafeInteger(cols) || rows < 1 || cols < 1)
      throw new Error('Invalid dimensions for ' + name);
    const cells = list(rows, (i) =>
      list(cols, (j) => {
        const path = `${name}_${i}_${j}`,
          v = cell(i, j);
        return typeof v === 'number' ? this.input(path, v) : this.rule(path, v);
      }),
    );
    return this.show(name, cells, label) as Matrix<R, C>;
  }

  inputMatrix<R extends number, C extends number>(name: string, r: R, c: C, defaults: number[][], label?: string) {
    dimensions(defaults, r, c);
    for (const row of defaults)
      for (const value of row) {
        if (!Number.isFinite(value)) throw new Error('Invalid matrix entry for ' + name);
      }
    return this.grid(name, r, c, (i, j) => defaults[i][j], label);
  }

  inputVector<R extends number>(name: string, len: R, defaults: number[], label?: string) {
    if (defaults.length !== len || !Array.from(defaults).every(Number.isFinite))
      throw new Error('Invalid vector length for ' + name);
    return this.grid(name, len, 1, (i) => defaults[i], label);
  }

  matmul<R extends number, K extends number, C extends number>(
    name: string,
    a: Matrix<R, K>,
    b: Matrix<NoInfer<K>, C>,
    label?: string,
  ) {
    dimensions(a);
    dimensions(b);
    if (a[0].length !== b.length) throw new Error(`${name} cannot multiply ${a[0].length} columns by ${b.length} rows`);
    return this.grid(name, a.length, b[0].length, (i, j) => a[i].map((x, k) => x + ' * ' + b[k][j]).join(' + '), label);
  }

  elemAdd<R extends number, C extends number>(name: string, a: Matrix<R, C>, b: Matrix, label?: string) {
    dimensions(a);
    dimensions(b, a.length, a[0].length);
    return this.grid(name, a.length, a[0].length, (i, j) => a[i][j] + ' + ' + b[i][j], label);
  }

  addBias<R extends number, C extends number>(name: string, z: Matrix<R, C>, b: Matrix, label?: string) {
    dimensions(z);
    dimensions(b, z.length, 1);
    return this.elemAdd(
      name,
      z,
      z.map((_, i) => z[0].map(() => b[i][0])),
      label,
    );
  }

  relu<R extends number, C extends number>(name: string, z: Matrix<R, C>, label?: string) {
    dimensions(z);
    return this.grid(name, z.length, z[0].length, (i, j) => `MAX(0, ${z[i][j]})`, label);
  }

  rmsNormRow(name: string, vec: string[]) {
    if (!vec.length) throw new Error('Empty normalization row ' + name);
    const rms = this.rule(
      name + '_rms',
      `SQRT((${vec.map((x) => x + ' * ' + x).join(' + ')}) / ${vec.length} + 0.00001)`,
    );
    return vec.map((x, j) => this.rule(name + '_' + j, x + ' / ' + rms));
  }

  softmaxRow(name: string, row: string[], options: { mask?: string; limit?: number } = {}) {
    if (
      !row.length ||
      (options.limit !== undefined &&
        (!Number.isInteger(options.limit) || options.limit < 0 || options.limit >= row.length))
    )
      throw new Error('Invalid softmax row ' + name);
    if (!this.schema.useExp) this.input('useExp', 0);
    const all = row.length === 1 ? row[0] : `MAX(${row.join(', ')})`;
    const limit = options.limit ?? row.length - 1;
    const allowed = limit === 0 ? row[0] : `MAX(${row.slice(0, limit + 1).join(', ')})`;
    const max = this.rule('max_' + name, options.mask ? `IF(${options.mask} == 1, ${allowed}, ${all})` : all);
    const weights = row.map((x, j) => {
      const term = numerator(x, max);
      return this.rule(
        'weight_' + name + '_' + j,
        options.mask && j > limit ? `IF(${options.mask} == 1, 0, ${term})` : term,
      );
    });
    const denominator = this.rule('den_' + name, `SUM(${weights.join(', ')})`);
    return weights.map((w, j) => {
      const path = this.rule(name + '_' + j, `${w} / ${denominator}`);
      this.rule('heat_' + path, `ROUND(${path} * 4, 0)`);
      this.probability.add(path);
      return path;
    });
  }

  tokens(axis: NonNullable<Block['tokenAxis']>, ...matrices: Matrix[]) {
    for (const block of this.blocks) {
      if (matrices.includes(block.cells)) block.tokenAxis = axis;
    }
  }

  get blocks() {
    return this.stages.flatMap((s) => s.blocks);
  }

  show(name: string, cells: Matrix, label = name) {
    dimensions(cells);
    const stage = this.stages.at(-1);
    if (!stage) throw new Error('No stage for ' + name);
    if (this.blocks.some((block) => block.name === name)) throw new Error('Duplicate block ' + name);
    for (const path of cells.flat()) if (!this.schema[path]) throw new Error('Missing matrix field ' + path);
    stage.blocks.push({ name, cells, label });
    return cells;
  }
}
