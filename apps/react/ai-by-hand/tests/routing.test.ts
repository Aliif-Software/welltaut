import { expect, it } from 'vitest';

import { branches, orderArrivals, route, svgPath, tracks, type Port } from '../src/components/routing';

const right: Port = [
  [0, 0],
  [5, 0],
];
const left: Port = [
  [100, 0],
  [95, 0],
];

it('uses a straight line between facing ports in either direction', () => {
  expect(route([right], [left], [])).toEqual([
    [0, 0],
    [100, 0],
  ]);
  expect(route([left], [right], [])).toEqual([
    [100, 0],
    [0, 0],
  ]);
});

it('chooses the closest entry and counts the distance inside the grid', () => {
  const top: Port = [
    [0, 40],
    [0, 35],
  ];
  const bottom: Port = [
    [0, 0],
    [0, 5],
  ];
  expect(route([right, bottom], [left, top], [])).toEqual([
    [0, 0],
    [0, 40],
  ]);
  expect(route([top], [bottom], [])).toEqual([
    [0, 40],
    [0, 0],
  ]);
});

it('takes the shorter clear detour and removes redundant bends', () => {
  const points = route([right], [left], [{ left: 30, right: 60, top: -20, bottom: 10 }]);
  expect(points).toHaveLength(6);
  expect(points[2][1]).toBe(10);
  expect(points[3][1]).toBe(10);
  expect(points[2][0]).toBeLessThanOrEqual(30);
  expect(points[3][0]).toBeGreaterThanOrEqual(60);
  for (let i = 1; i < points.length; i++) {
    const axis = i % 2;
    expect(points[i][axis]).toBe(points[i - 1][axis]);
  }
});

it('uses a clear diagonal between perpendicular exit and entry segments in either direction', () => {
  const target: Port = [
    [100, 60],
    [90, 60],
  ];
  const clear = { left: 25, right: 35, top: 40, bottom: 50 };
  expect(route([right], [target], [clear])).toEqual([...right, target[1], target[0]]);
  expect(route([target], [right], [clear])).toEqual([...target, right[1], right[0]]);
});

it('uses rounded elbows when a label blocks the diagonal', () => {
  const target: Port = [
    [100, 60],
    [90, 60],
  ];
  const points = route([right], [target], [{ left: 40, right: 60, top: 20, bottom: 40 }]);
  for (const [i, [x, y]] of points.slice(1).entries()) {
    expect(x === points[i][0] || y === points[i][1]).toBe(true);
  }
  expect(svgPath(points, { left: 0, top: 0 })).toContain(' Q');
});

it('limits curves to short legs and keeps the arrowhead straight', () => {
  const origin = { left: 10, top: 20 };
  expect(
    svgPath(
      [
        [10, 20],
        [30, 20],
      ],
      origin,
    ),
  ).toBe('M0 0 L20 0');
  expect(
    svgPath(
      [
        [10, 20],
        [30, 20],
        [30, 29],
      ],
      origin,
    ),
  ).toBe('M0 0 L18 0 Q20 0 20 2 L20 9');
});

it('keeps parallel runs separate while allowing perpendicular crossings', () => {
  const occupied = tracks([
    [25, 0],
    [75, 0],
  ]);
  const points = route([right], [left], [], occupied);
  expect(points).toHaveLength(6);
  expect(Math.abs(points[2][1])).toBeGreaterThanOrEqual(7);
  expect(points[2][1]).toEqual(points[3][1]);
  expect(
    route(
      [
        [
          [50, -20],
          [50, -10],
        ],
      ],
      [
        [
          [50, 20],
          [50, 10],
        ],
      ],
      [],
      occupied,
    ),
  ).toEqual([
    [50, -20],
    [50, 20],
  ]);
});

it('draws a shared exit and turns once up to each successive fork', () => {
  const paths: [number, number][][] = [
    [
      [0, 0],
      [10, 0],
      [10, 25],
      [40, 25],
    ],
    [
      [0, 0],
      [10, 0],
      [10, 60],
      [20, 60],
    ],
    [
      [0, 0],
      [10, 0],
      [10, 60],
      [10, 90],
    ],
  ];
  const parts = branches(paths);
  expect(parts.filter((p) => p.shared).map((p) => p.points)).toEqual([
    [
      [0, 0],
      [10, 0],
      [10, 25],
    ],
    [
      [10, 25],
      [10, 60],
    ],
  ]);
  expect(parts.filter((p) => !p.shared).map((p) => p.points)).toEqual([
    [
      [10, 25],
      [40, 25],
    ],
    [
      [10, 60],
      [20, 60],
    ],
    [
      [10, 60],
      [10, 90],
    ],
  ]);
});

it('keeps different sources and opposite branches independent', () => {
  const parts = branches([
    [
      [0, 0],
      [0, 20],
    ],
    [
      [0, 0],
      [0, -20],
    ],
    [
      [10, 0],
      [10, 20],
    ],
  ]);
  expect(parts).toHaveLength(3);
  expect(parts.some((p) => p.shared)).toBe(false);
});

it('orders opposing arrowheads by their final approach after wrapping', () => {
  const right: [number, number][] = [
    [0, 0],
    [100, 0],
    [100, 40],
    [39, 40],
    [39, 50],
  ];
  const left: [number, number][] = [
    [100, 10],
    [0, 10],
    [0, 33],
    [61, 33],
    [61, 50],
  ];
  orderArrivals([right, left]);
  expect(right.slice(-2)).toEqual([
    [61, 40],
    [61, 50],
  ]);
  expect(left.slice(-2)).toEqual([
    [39, 33],
    [39, 50],
  ]);
});

it('orders vertical approaches without moving tips on different edges', () => {
  const below: [number, number][] = [
    [10, 100],
    [10, 40],
    [20, 40],
  ];
  const above: [number, number][] = [
    [5, 0],
    [5, 60],
    [20, 60],
  ];
  const other: [number, number][] = [
    [40, 0],
    [40, 70],
    [30, 70],
  ];
  orderArrivals([below, other, above]);
  expect(below.slice(-2)).toEqual([
    [10, 60],
    [20, 60],
  ]);
  expect(above.slice(-2)).toEqual([
    [5, 40],
    [20, 40],
  ]);
  expect(other.at(-1)).toEqual([30, 70]);
});
