import { Workbook, type Matrix, transpose, list } from './matrixBuilder';
export const identity = (n: number) => list(n, (i) => list(n, (j) => Number(i === j)));

export function head(b: Workbook, x: Matrix, p = '', offset = 0) {
  const n = x.length,
    d = x[0].length;
  const project = (key: string, defaults: number[][]) => b.inputMatrix(p + 'W_' + key, d, 2, defaults, 'W' + key);
  const basis = identity(d).map((r) => r.slice(offset, offset + 2));
  const wq = project('Q', basis),
    wk = project(
      'K',
      p
        ? basis
        : [
            [1, 1],
            [0, 1],
          ],
    ),
    wv = project(
      'V',
      p
        ? basis
        : [
            [1, 0],
            [1, 1],
          ],
    );
  const prefix = p === 'a_' ? 'Head 1 · ' : p === 'b_' ? 'Head 2 · ' : '';
  b.stage(prefix + 'Projections');
  const q = b.matmul(p + 'Q', x, wq, 'Q = X × WQ');
  const kt = b.matmul(p + 'K', transpose(wk), transpose(x), 'Kᵀ = (X × WK)ᵀ');
  const v = b.matmul(p + 'V', x, wv, 'V = X × WV');
  b.stage(prefix + 'Attention');
  const score = b.grid(
    p + 'score',
    n,
    n,
    (i, j) => `(${q[i][0]} * ${kt[0][j]} + ${q[i][1]} * ${kt[1][j]}) / SQRT(2)`,
    'Scores · QKᵀ / √2',
  );
  // Future positions contribute zero mass. Exclude them from the maximum too.
  const masked = b.grid(
    p + 'mask',
    n,
    n,
    (i, j) => (j > i ? `IF(causal == 1, 0, ${score[i][j]})` : score[i][j]),
    'Masked scores',
  );
  b.stage(prefix + 'Softmax');
  const a = masked.map((row, i) => b.softmaxRow(p + 'A_' + i, row, { mask: 'causal', limit: i }));
  const maxima = b.show(
    p + 'max',
    a.map((_, i) => ['max_' + p + 'A_' + i]),
    'Row max',
  );
  const weights = b.show(
    p + 'weights',
    a.map((row, i) => row.map((_, j) => 'weight_' + p + 'A_' + i + '_' + j)),
    'Numerators',
  );
  const totals = b.show(
    p + 'den',
    a.map((_, i) => ['den_' + p + 'A_' + i]),
    'Row sum',
  );
  b.show(p + 'A', a, 'Softmax · A');
  const output = b.matmul(p + 'out', a, v, 'Output · A × V');
  b.tokens('rows', q, v, output, maxima, totals);
  b.tokens('columns', kt);
  b.tokens('both', score, masked, weights, a);
  return output;
}

export function attention() {
  const b = new Workbook();
  b.input('causal', 1);
  b.stage('Inputs');
  const embeddings = b.inputMatrix(
    'X',
    3,
    2,
    [
      [1, 0],
      [0, 1],
      [1, 1],
    ],
    'Embeddings · X',
  );
  head(b, embeddings);
  b.tokens('rows', embeddings);
  return b;
}
