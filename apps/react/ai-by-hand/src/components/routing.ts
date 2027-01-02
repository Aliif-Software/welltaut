export type Point = [number, number];
export type Box = Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'>;
// Reserve space beside a line but allow other lines to cross it.
export type Track = Box & { vertical: boolean };
export type Port = [tip: Point, exit: Point];

export function expand(box: Box, gap: number): Box {
  return { left: box.left - gap, right: box.right + gap, top: box.top - gap, bottom: box.bottom + gap };
}

const manhattan = (a: Point, b: Point) => Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]);

const euclidean = (a: Point, b: Point) => Math.hypot(a[0] - b[0], a[1] - b[1]);

// Intersect the portions of the segment inside each axis of the padded box.
// Touching its boundary is safe, just as it is for orthogonal routing.
function crosses(a: Point, b: Point, box: Box) {
  const x1 = (box.left - a[0]) / (b[0] - a[0]);
  const x2 = (box.right - a[0]) / (b[0] - a[0]);
  const y1 = (box.top - a[1]) / (b[1] - a[1]);
  const y2 = (box.bottom - a[1]) / (b[1] - a[1]);
  return Math.max(0, Math.min(x1, x2), Math.min(y1, y2)) < Math.min(1, Math.max(x1, x2), Math.max(y1, y2));
}

function diagonal(from: Port[], to: Port[], obstacles: Box[]) {
  let best = Infinity;
  let points: Point[] = [];
  for (const [start, a] of from) {
    for (const [end, b] of to) {
      const dx = b[0] - a[0],
        dy = b[1] - a[1];
      // The existing search handles aligned runs. Reject turns back into a grid.
      if (
        !dx ||
        !dy ||
        dx * (a[0] - start[0]) + dy * (a[1] - start[1]) < 0 ||
        dx * (end[0] - b[0]) + dy * (end[1] - b[1]) < 0
      )
        continue;
      const cost = manhattan(start, a) + euclidean(a, b) + manhattan(b, end);
      if (cost < best && !obstacles.some((box) => crosses(a, b, box))) {
        best = cost;
        points = [start, a, b, end];
      }
    }
  }
  return { points, length: best };
}

type Step = {
  point: Point;
  vertical: boolean;
  length: number;
  bends: number;
  previous?: Step;
};

function compare(a: Step, b: Step) {
  return a.length - b.length || a.bends - b.bends;
}

function advance(previous: Step, point: Point): Step {
  const vertical = point[0] === previous.point[0];
  return {
    point,
    vertical,
    previous,
    length: previous.length + manhattan(previous.point, point),
    bends: previous.bends + Number(previous.vertical !== vertical),
  };
}

export const laneSpacing = 7;

export function tracks(points: Point[]): Track[] {
  const result: Track[] = [];
  for (let i = 1; i < points.length; i++) {
    const [x, y] = points[i - 1],
      [u, v] = points[i];
    if (x !== u && y !== v) continue;
    const vertical = x === u;
    const dx = vertical ? laneSpacing : 0,
      dy = vertical ? 0 : laneSpacing;
    result.push({
      vertical,
      left: Math.min(x, u) - dx,
      right: Math.max(x, u) + dx,
      top: Math.min(y, v) - dy,
      bottom: Math.max(y, v) + dy,
    });
  }
  return result;
}

// A diagonal cannot be represented by one axis-aligned track. Cover it
// with short overlapping boxes so nearby ports remain reachable.
export function barriers(points: Point[]): Box[] {
  const boxes: Box[] = [];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1],
      b = points[i];
    const diagonal = a[0] !== b[0] && a[1] !== b[1];
    const count = diagonal ? Math.min(12, Math.ceil(euclidean(a, b) / 32)) : 1;
    let [x, y] = a;
    for (let step = 1; step <= count; step++) {
      const u = a[0] + ((b[0] - a[0]) * step) / count;
      const v = a[1] + ((b[1] - a[1]) * step) / count;
      boxes.push(
        expand(
          { left: Math.min(x, u), right: Math.max(x, u), top: Math.min(y, v), bottom: Math.max(y, v) },
          laneSpacing,
        ),
      );
      x = u;
      y = v;
    }
  }
  return boxes;
}

export function touchesRun(path: Point[], runs: Box[]) {
  return path.some((point, i) => i > 0 && runs.some((box) => crosses(path[i - 1], point, box)));
}

function overlaps(a: Track, b: Track) {
  if (a.vertical !== b.vertical) return false;
  if (a.vertical) return Math.abs(a.left - b.left) < laneSpacing && a.top < b.bottom && a.bottom > b.top;
  return Math.abs(a.top - b.top) < laneSpacing && a.left < b.right && a.right > b.left;
}

export function route(from: Port[], to: Port[], obstacles: Box[], occupied: Track[] = []): Point[] {
  const direct = diagonal(from, to, [...obstacles, ...occupied]);
  const shortest = search(from, to, obstacles, [], direct);
  if (!occupied.length || !tracks(shortest).some((a) => occupied.some((b) => overlaps(a, b)))) return shortest;
  const detour = search(from, to, obstacles, occupied, direct);
  return detour.length ? detour : shortest;
}

// Keep all branches on the same grid of bends. Charge less for following
// a run already drawn from this source, so nearby forks share a trunk.
export function branchRoute(from: Port[], to: Port[], obstacles: Box[], paths: Point[][]) {
  return search(from, to, obstacles, [], { length: Infinity, points: [] }, paths.flatMap(tracks));
}

// A shortest rectilinear path can slide its turns onto lines through
// obstacle corners or endpoints. Search just those coordinates, keeping
// both arrival directions so ties can be resolved by the number of bends.
function search(
  from: Port[],
  to: Port[],
  obstacles: Box[],
  occupied: Track[],
  direct: ReturnType<typeof diagonal>,
  trunk: Track[] = [],
): Point[] {
  const boxes: (Box | Track)[] = [...obstacles, ...occupied];

  const exits = [...from, ...to].map((port) => port[1]);
  const sorted = (values: number[]) => [...new Set(values)].sort((a, b) => a - b);
  const xs = sorted([...exits.map((p) => p[0]), ...boxes.flatMap((b) => [b.left, b.right])]);
  const ys = sorted([...exits.map((p) => p[1]), ...boxes.flatMap((b) => [b.top, b.bottom])]);
  const width = xs.length;
  const index = (x: number, y: number) => ys.indexOf(y) * width + xs.indexOf(x);
  // Mark blocked edges once. The perimeter itself is safe because each
  // obstacle already includes clearance for the line.
  const right = new Uint8Array(width * ys.length);
  const down = new Uint8Array(right.length);
  for (const box of boxes) {
    const left = xs.indexOf(box.left),
      end = xs.indexOf(box.right);
    const top = ys.indexOf(box.top),
      bottom = ys.indexOf(box.bottom);
    for (let y = top; y < bottom; y++) {
      const offset = y * width;
      if (y > top && (!('vertical' in box) || !box.vertical)) right.fill(1, offset + left, offset + end);
      if (!('vertical' in box) || box.vertical) down.fill(1, offset + left + 1, offset + end);
    }
  }
  const sharedCost = 0.25;
  function move(step: Step, point: Point) {
    const next = advance(step, point);
    const [x, y] = step.point;
    if (
      trunk.some(
        (run) =>
          run.vertical === next.vertical &&
          (run.vertical
            ? x === run.left + laneSpacing && Math.min(y, point[1]) >= run.top && Math.max(y, point[1]) <= run.bottom
            : y === run.top + laneSpacing && Math.min(x, point[0]) >= run.left && Math.max(x, point[0]) <= run.right),
      )
    ) {
      next.length = step.length + sharedCost * manhattan(step.point, point);
    }
    offer(next);
  }
  const best = new Map<number, Step>();
  const queue: Step[] = [];
  function offer(step: Step) {
    const key = index(...step.point) * 2 + Number(step.vertical);
    const old = best.get(key);
    if (old && compare(old, step) <= 0) return;
    best.set(key, step);
    let lo = 0,
      hi = queue.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (compare(queue[mid], step) > 0) lo = mid + 1;
      else hi = mid;
    }
    queue.splice(lo, 0, step);
  }
  for (const [point, exit] of from) {
    offer(advance({ point, vertical: point[0] === exit[0], length: 0, bends: 0 }, exit));
  }
  let finish: Step | undefined;
  while (queue.length) {
    const current = queue.pop();
    if (!current) break;
    if (current.length >= direct.length || (finish && current.length >= finish.length)) break;
    const [x, y] = current.point;
    for (const [tip, exit] of to) {
      if (exit[0] !== x || exit[1] !== y) continue;
      const candidate = advance(current, tip);
      if (!finish || compare(candidate, finish) < 0) finish = candidate;
    }
    const i = xs.indexOf(x),
      j = ys.indexOf(y);
    const k = j * width + i;
    if (best.get(k * 2 + Number(current.vertical)) !== current) continue;
    if (i && !right[k - 1]) move(current, [xs[i - 1], y]);
    if (i + 1 < width && !right[k]) move(current, [xs[i + 1], y]);
    if (j && !down[k - width]) move(current, [x, ys[j - 1]]);
    if (j + 1 < ys.length && !down[k]) move(current, [x, ys[j + 1]]);
  }
  if (!finish || direct.length < finish.length) return direct.points;
  const points: Point[] = [];
  let next: Step | undefined;
  for (let step: Step | undefined = finish; step; step = step.previous) {
    if (!next || !step.previous || step.vertical !== next.vertical) points.push(step.point);
    next = step;
  }
  return points.reverse();
}

// A detour can reverse the order of two approaches even when the router
// chose the nearest free port. Shorten opposing runs on the same edge,
// preserving each route's clearance and perpendicular final segment.
export function orderArrivals(paths: Point[][]) {
  for (const axis of [0, 1] as const) {
    const normal = 1 - axis;
    const runs = paths.flatMap((path) => {
      const tip = path.at(-1),
        bend = path.at(-2),
        previous = path.at(-3);
      if (!tip || !bend || !previous || tip[axis] !== bend[axis] || previous[normal] !== bend[normal]) return [];
      return [{ path, bend, previous }];
    });
    runs.sort((a, b) => a.previous[axis] - b.previous[axis]);
    for (const [i, a] of runs.entries()) {
      for (const b of runs.slice(i + 1)) {
        const endA = a.path[a.path.length - 1],
          endB = b.path[b.path.length - 1];
        const bendA = a.bend,
          bendB = b.bend;
        if (endA[normal] !== endB[normal] || endA[axis] <= endB[axis]) continue;
        if ((bendA[normal] - endA[normal]) * (bendB[normal] - endB[normal]) <= 0) continue;
        if (a.previous[axis] >= endB[axis] || b.previous[axis] <= endA[axis]) continue;
        a.path[a.path.length - 1] = endB;
        b.path[b.path.length - 1] = endA;
        [bendA[axis], bendB[axis]] = [bendB[axis], bendA[axis]];
      }
    }
  }
}

function toward(a: Point, b: Point, amount: number): Point {
  const t = amount / euclidean(a, b);
  return [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
}

// Trim at most half of each leg so adjacent curves never overlap. Keep
// the last 7px perpendicular to the cell for the arrowhead.
export function svgPath(points: Point[], origin: Pick<DOMRect, 'left' | 'top'> = { left: 0, top: 0 }, arrow = true) {
  const local = ([x, y]: Point) => x - origin.left + ' ' + (y - origin.top);
  let d = 'M' + local(points[0]);
  for (let i = 1; i < points.length - 1; i++) {
    const a = points[i - 1],
      b = points[i],
      c = points[i + 1];
    const before = euclidean(a, b),
      after = euclidean(b, c);
    // Finish the bend within its lane so adjacent lines cross on a straight leg.
    const trim = Math.min(laneSpacing, before / 2, after / 2, arrow && i === points.length - 2 ? after - 7 : Infinity);
    if (trim <= 0) d += ' L' + local(b);
    else d += ' L' + local(toward(b, a, trim)) + ' Q' + local(b) + ' ' + local(toward(b, c, trim));
  }
  return d + ' L' + local(points[points.length - 1]);
}

function direction([[x, y], [u, v]]: Point[]) {
  const heading = x === u ? (y < v ? 'down' : 'up') : y === v ? (x < u ? 'right' : 'left') : 'diagonal:' + u + ',' + v;
  return x + ',' + y + ':' + heading;
}

type Branch = { points: Point[]; shared: boolean };

// Split only shared prefixes. A crossing later in a path is not a fork.
export function branches(paths: Point[][]): Branch[] {
  const groups = new Map<string, Point[][]>();
  for (const path of paths) {
    const key = direction(path);
    const group = groups.get(key) ?? [];
    group.push(path);
    groups.set(key, group);
  }
  const parts: Branch[] = [];
  for (const group of groups.values()) {
    if (group.length === 1) {
      parts.push({ points: group[0], shared: false });
      continue;
    }
    const start = group[0][0];
    const split = group.map((path) => path[1]).reduce((a, b) => (euclidean(start, a) < euclidean(start, b) ? a : b));
    const rest = group
      .map((path) => [split, ...path.slice(euclidean(path[1], split) === 0 ? 2 : 1)])
      .filter((path) => path.length > 1);
    const children = branches(rest);
    // Retain a continuous rounded path while all destinations turn together.
    if (children[0]?.shared && rest.every((path) => direction(path) === direction(rest[0])))
      children[0].points.unshift(start);
    else parts.push({ points: [start, split], shared: true });
    parts.push(...children);
  }
  return parts;
}
