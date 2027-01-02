import { Fragment, useId, useLayoutEffect, useRef, useState } from 'react';

import type { WorkbookLinks } from '../engine/lessons';
import {
  barriers,
  branches,
  branchRoute,
  expand,
  orderArrivals,
  laneSpacing,
  route,
  svgPath,
  tracks,
  touchesRun,
  type Box,
  type Point,
  type Port,
  type Track,
} from './routing';

import s from './matrix.module.css';

type Props = {
  links: WorkbookLinks['parents'];
  fullTrace: boolean;
  context: number;
  path: string;
};

type Tone = 'up' | 'down' | 'ancestor' | 'base';
type Drawing = { tone: Tone; compact: boolean; segments: { d: string; shared: boolean }[] };
type Bundle = { tone: Tone; paths: Point[][]; exit?: Port };
type Cached = { points: Point[]; port: number };

const order = { base: 0, ancestor: 1, up: 2, down: 3 };
const clearance = 9;
const laneMargin = clearance * 3;
const sideInset = 2;
const tightGap = 5;
const arrowInset = 4;
const tipSpacing = { minimum: 10, normal: 11, compact: 8, arrivalShift: 4, sharedEdgeWidth: 40, exitShift: 18 };

function exposed([tip, exit]: Port) {
  return Math.hypot(tip[0] - exit[0], tip[1] - exit[1]) <= clearance;
}

function ports(grid: DOMRect, selection: DOMRect[], labelCount: number, offset = 0, outbound = false): Port[] {
  const first = selection[0];
  const row = first && selection.every((c) => c.top === first.top);
  const column = first && selection.every((c) => c.left === first.left);
  const area = selection.length === 1 ? first : grid;
  // Only interior cells require crossing the grid. Approach those along
  // a seam and keep edge cells accessible solely from their exposed sides.
  const left = area.left - grid.left <= 2;
  const right = grid.right - area.right <= 2;
  const top = area.top - grid.top <= 2;
  const bottom = grid.bottom - area.bottom <= 2;
  const interior = !left && !right && !top && !bottom;
  const tip = interior ? area : grid;
  const centerX = column ? first.left + first.width / 2 : grid.left + grid.width / 2;
  const centerY = row ? first.top + first.height / 2 : grid.top + grid.height / 2;
  const labelAtCenter = row ? labelCount > 0 : labelCount % 2 === 1;
  let x = centerX + offset;
  // Keep the arrowhead inside the target row at compact cell heights.
  const halfRow = (row ? first.height : grid.height / Math.max(labelCount, 1)) / 2;
  const spread = Math.max(0, Math.min(13, halfRow - 5));
  let rightY = centerY + Math.sign(offset) * Math.min(spread, Math.abs(offset));
  let leftY = labelAtCenter && !outbound ? centerY + (offset < 0 ? -spread : spread) : rightY;
  if (interior) {
    x = offset > 0 ? area.right - 2 : area.left + 2;
    rightY = offset > 0 ? area.bottom - 2 : area.top + 2;
    leftY = rightY;
  }
  const result: Port[] = [];
  if (!column || row) {
    if (left || interior)
      result.push([
        [tip.left, leftY],
        [grid.left - clearance, leftY],
      ]);
    if (right || interior)
      result.push([
        [tip.right, rightY],
        [grid.right + clearance, rightY],
      ]);
  }
  if (!row || column) {
    if (top || interior)
      result.push([
        [x, tip.top],
        [x, grid.top - clearance],
      ]);
    if (bottom || interior)
      result.push([
        [x, tip.bottom],
        [x, grid.bottom + clearance],
      ]);
  }
  return result;
}

type Plan = 'nearest' | 'reverse' | 'opposite' | 'center' | 'outer' | 'upper' | 'lower';

function measure(svg: SVGSVGElement, links: Props['links'], background: Map<string, Cached>, fullTrace: boolean) {
  // Retry only when a previous reservation forced a crossing. A different
  // input order or exit can leave the constrained approach unobstructed.
  let best = layout(svg, links, background, fullTrace, 'nearest');
  for (const plan of ['reverse', 'opposite', 'center', 'outer', 'upper', 'lower'] as const) {
    if (!best.conflicts) break;
    const alternative = layout(svg, links, background, fullTrace, plan);
    if (alternative.routes >= best.routes && alternative.conflicts < best.conflicts) best = alternative;
  }
  return best.lines;
}

function layout(
  svg: SVGSVGElement,
  links: Props['links'],
  background: Map<string, Cached>,
  fullTrace: boolean,
  plan: Plan,
) {
  const paper = svg.parentElement;
  if (!paper) return { lines: [], conflicts: 0, routes: 0 };
  let conflicts = 0;
  let routes = 0;
  const origin = svg.getBoundingClientRect();
  const outside = ([x, y]: Point) =>
    origin.width > 0 && (x < origin.left + 2 || y < origin.top + 2 || x > origin.right - 2 || y > origin.bottom - 2);
  const compact = plan === 'upper' || plan === 'lower';
  const obstacles = Array.from(paper.querySelectorAll('h2, .' + s.caption + ', .' + s.axes + ', .' + s.rowLabel))
    .map((el) => el.getBoundingClientRect())
    .filter((rect) => rect.width)
    .map((rect) => expand(rect, compact ? 2 : 5));
  const rows = new Set<number>();
  const grids = new Map(
    Array.from(paper.querySelectorAll<HTMLElement>('[data-block]')).flatMap((el) => {
      const block = el.getBoundingClientRect();
      const grid = el.querySelector('[role=group]')?.getBoundingClientRect();
      if (!grid || !el.dataset.block) return [];
      rows.add(block.top);
      if (grid.width) obstacles.push(expand(grid, clearance));
      const labelCount = el.querySelectorAll('.' + s.rowLabel).length;
      return [[el.dataset.block, { el, block, grid, labelCount }] as const];
    }),
  );
  const tops = [...rows];
  const bundles = new Map<string, Bundle>();
  const selected = paper.querySelector<HTMLElement>('.' + s.focus);
  const focus = selected ? [selected.getBoundingClientRect()] : [];
  const related = (el: Element, tone: string) =>
    Array.from(el.querySelectorAll('.' + tone), (cell) => cell.getBoundingClientRect());

  const occupied: (Track & { source: string })[] = [];
  const protectedRuns: Box[] = [];
  const tips: Point[] = [];
  let sharedExit: Point | undefined;
  let sharedSide = false;
  const available = (ports: Port[], used = tips) => {
    const free = ports.filter(([[x, y]]) => used.every(([u, v]) => Math.hypot(x - u, y - v) >= tipSpacing.minimum));
    if (free.length) return free;
    // Compact rows may not fit the full gap. Still prefer an unused tip.
    const unused = ports.filter(([[x, y]]) => used.every(([u, v]) => x !== u || y !== v));
    return unused.length ? unused : ports;
  };
  const upstream = new Map<string, DOMRect>();
  for (const cell of paper.querySelectorAll<HTMLElement>('.' + s.up + ', .' + s.ancestor)) {
    if (cell.dataset.path) upstream.set(cell.dataset.path, cell.getBoundingClientRect());
  }
  const selectedPath = selected?.dataset.path;
  const direct = new Set(Array.from(paper.querySelectorAll<HTMLElement>('.' + s.up), (cell) => cell.dataset.path));
  const inputBlocks = new Set(
    Array.from(paper.querySelectorAll('.' + s.up), (cell) => cell.closest<HTMLElement>('[data-block]')?.dataset.block),
  );
  const multipleOutputs =
    new Set(Array.from(paper.querySelectorAll('.' + s.down), (cell) => cell.closest('[data-block]'))).size > 1;
  const downstream: Point[][] = [];
  const incoming = inputBlocks.size;
  const inputGrids = Array.from(inputBlocks, (name) => (name === undefined ? undefined : grids.get(name)?.grid)).filter(
    (grid) => grid !== undefined,
  );
  // When inputs approach from opposite sides, keep the output between them.
  const splitInputs =
    focus.length &&
    inputGrids.some((grid) => grid.right <= focus[0].left) &&
    inputGrids.some((grid) => grid.left >= focus[0].right);
  const sharedEdge = incoming === 2 && focus.length > 0 && Math.round(focus[0].width) >= tipSpacing.sharedEdgeWidth;
  // Reserve downstream runs first. Incoming diagonals can then choose a
  // different approach instead of skimming the outgoing line at a shallow angle.
  const selectedBlock = selected?.closest<HTMLElement>('[data-block]')?.dataset.block;
  const destinationsInOrder = [...links];
  if (selectedBlock)
    destinationsInOrder.sort(([, a], [, b]) => Number(b.has(selectedBlock)) - Number(a.has(selectedBlock)));
  for (const [name, parents] of destinationsInOrder) {
    const end = grids.get(name);
    if (!end) continue;
    // A highlighted block can contain several unrelated rows. Keep only
    // the cell pairs on this particular edge of the upstream graph.
    const edges = Array.from(parents, ([parent, pairs]) => {
      const active = pairs.filter(
        ([from, to]) => upstream.has(from) && (to === selectedPath || (fullTrace && upstream.has(to))),
      );
      const sources = [...new Set(active.map(([from]) => from))];
      const targets = [...new Set(active.map(([, to]) => to))];
      // A same-row source can reach either slot equally well. Route
      // sources from above or below first so they get the nearer slot.
      const start = grids.get(parent);
      const sameRow = start?.block.top === end.block.top;
      // Nested approaches need the nearest source to reserve the inside lane
      // and first tip before a farther source routes around it.
      const gap = start
        ? Math.hypot(
            Math.max(0, start.grid.left - end.grid.right, end.grid.left - start.grid.right),
            Math.max(0, start.grid.top - end.grid.bottom, end.grid.top - start.grid.bottom),
          )
        : Infinity;
      return { parent, sources, targets, sameRow, gap };
    });
    const traced = edges.filter((edge) => edge.sources.length);
    // A shared exit blocks one side of the selected edge. Give the nearest
    // input the inner lane before routing the other input around it.
    const nested = name === selectedBlock && sharedExit;
    if (traced.length > 1) edges.sort((a, b) => (nested ? 0 : Number(a.sameRow) - Number(b.sameRow)) || a.gap - b.gap);
    if (name === selectedBlock && (plan === 'reverse' || plan === 'center' || plan === 'lower')) edges.reverse();
    const approaches: Track[] = [];
    const arrivals: Point[] = [];
    const destinations = new Map<string, Point[][]>();
    function addPath(bundle: Bundle, targets: string[], points: Point[]) {
      bundle.paths.push(points);
      if (!targets.length || traced.length < 2) return;
      const key = targets.join(',');
      const group = destinations.get(key) ?? [];
      group.push(points);
      destinations.set(key, group);
    }
    for (const edge of edges) {
      const { parent, sources, targets } = edge;
      const start = grids.get(parent);
      if (!start || start === end) continue;
      const outputs = start.el.contains(selected) ? related(end.el, s.down) : [];
      const immediate = selectedPath && targets.includes(selectedPath) && sources.some((path) => direct.has(path));
      const tone: Tone = immediate ? 'up' : outputs.length ? 'down' : sources.length ? 'ancestor' : 'base';
      if (!fullTrace && tone === 'base') continue;
      const a = tops.indexOf(start.block.top);
      const b = tops.indexOf(end.block.top);
      const same = a === b;
      if (tone === 'base' && (same ? start.el !== end.el.previousElementSibling : b !== a + 1)) continue;
      if (!start.grid.width || !end.grid.width) continue;
      const ancestor = tone === 'ancestor';
      const source = tone + ':' + parent + (ancestor ? ':' + sources.join(',') : '');
      const bundle: Bundle = bundles.get(source) ?? { tone, paths: [] };
      bundles.set(source, bundle);
      const inputCells = sources.map((path) => upstream.get(path)).filter((cell) => cell !== undefined);
      const targetCells = targets
        .map((path) => (path === selectedPath ? focus[0] : upstream.get(path)))
        .filter((cell) => cell !== undefined);
      const entrySign = inputGrids[0]?.right < focus[0]?.left ? 1 : -1;
      const polarity = plan === 'opposite' || plan === 'lower' ? -1 : 1;
      const from = ports(
        start.grid,
        outputs.length ? focus : inputCells,
        start.labelCount,
        outputs.length && incoming === 1 ? entrySign * polarity * tipSpacing.minimum : 0,
        !!outputs.length,
      );
      // Keep the exit outside both arrowheads. For a side edge, let the
      // route choose the end nearest its first turn around the grid.
      if (outputs.length && sharedEdge) {
        const centerExit =
          plan === 'center' || plan === 'outer' || (!compact && plan !== 'opposite' && splitInputs && !same);
        const sign = end.grid.left >= start.grid.left ? 1 : -1;
        const shift = centerExit ? 0 : sign * polarity * tipSpacing.exitShift;
        for (const port of from.filter(exposed)) {
          const [tip, exit] = port;
          if (tip[1] === exit[1]) {
            // Opposing vertical inputs can flank a horizontal output.
            if (plan === 'center') continue;
            const spread = focus[0].height / 2 - sideInset;
            if (plan === 'lower') {
              tip[1] += spread;
              exit[1] += spread;
              continue;
            }
            if (plan !== 'upper')
              from.push([
                [tip[0], tip[1] + spread],
                [exit[0], exit[1] + spread],
              ]);
            tip[1] -= spread;
            exit[1] -= spread;
            continue;
          }
          tip[0] += shift;
          exit[0] += shift;
        }
      }
      // Let routing cost choose the near side of the range. Formula order
      // can be the reverse of the approach order after wrapping.
      const count = traced.length;
      const gap =
        immediate && sharedExit && sharedExit[0] !== focus[0].left + focus[0].width / 2
          ? tipSpacing.compact
          : tipSpacing.normal;
      const offsets =
        immediate && count === 1 && tips.length
          ? [-gap, 0, gap]
          : count < 2 || !sources.length
            ? [0]
            : count === 2
              ? [-gap, gap]
              : [-tipSpacing.normal, 0, tipSpacing.normal];
      const candidates = offsets.flatMap((offset) =>
        ports(end.grid, outputs.length ? outputs : targetCells, end.labelCount, offset),
      );
      // Move both incoming tips away from the outgoing bend on this edge.
      if (immediate && sharedExit && count === 2) {
        const center = focus[0].left + focus[0].width / 2;
        const shift = Math.sign(center - sharedExit[0]) * tipSpacing.arrivalShift;
        for (const [tip, exit] of candidates) {
          if (sharedSide && tip[0] === sharedExit[0] && tip[1] === exit[1]) {
            const middle = focus[0].top + focus[0].height / 2;
            const direction = Math.sign(middle - sharedExit[1]);
            if (direction === 0) continue;
            const spread = focus[0].height / 2 - arrowInset;
            tip[1] = exit[1] = middle + (direction * (tip[1] - middle) > 0 ? direction * spread : 0);
            continue;
          }
          if (tip[1] !== sharedExit[1] || tip[0] !== exit[0]) continue;
          tip[0] += shift;
          exit[0] += shift;
        }
      }
      // Leave the inner lane clear for inputs on a crowded edge.
      if (outputs.length && (plan === 'outer' || plan === 'lower' || plan === 'center')) {
        for (const [tip, exit] of [...from, ...candidates].filter(exposed)) {
          const x = exit[0] + Math.sign(exit[0] - tip[0]) * laneSpacing;
          const y = exit[1] + Math.sign(exit[1] - tip[1]) * laneSpacing;
          if (!touchesRun([exit, [x, y]], obstacles)) {
            exit[0] = x;
            exit[1] = y;
          }
        }
      }
      const to = ancestor ? available(candidates, arrivals) : tone === 'base' ? candidates : available(candidates);
      // Align facing ports across the same row when a label or cell seam
      // offsets one endpoint. Keep the original ports for other approaches.
      if (tone === 'base' && same && from.length >= 2 && to.length >= 2) {
        const right = from.find(([tip, exit]) => exit[0] > tip[0]);
        const left = to.find(([tip, exit]) => exit[0] < tip[0]);
        if (right && left && Math.abs(right[0][1] - left[0][1]) === 13) {
          const y = left[0][1];
          from.push([
            [right[0][0], y],
            [right[1][0], y],
          ]);
        }
      }
      // Approaches can bend past the last block into the adjacent row.
      const margin = immediate || outputs.length ? laneMargin : clearance;
      const top = Math.min(start.block.top, end.block.top) - margin;
      const bottom = Math.max(start.block.bottom, end.block.bottom) + margin;
      const slots = ancestor ? to.map(([[x, y]]) => [x - end.grid.left, y - end.grid.top]) : [];
      const key = [source, name, targets, slots, bundle.paths[0]?.[0]].join(':');
      const cached = (tone === 'base' || ancestor) && background.get(key);
      if (cached && cached.points.length >= 2) {
        if (ancestor) {
          const absolute: Point[] = cached.points.map(([x, y]) => [x + origin.left, y + origin.top]);
          approaches.push(...tracks(absolute));
          arrivals.push(absolute[absolute.length - 1]);
        }
        addPath(
          bundle,
          targets,
          cached.points.map(([x, y]) => [x, y]),
        );
        bundle.exit ??= from[cached.port];
        continue;
      }
      const blocked = obstacles.filter((box) => box.bottom >= top && box.top <= bottom);
      const reserved = ancestor
        ? approaches
        : tone === 'base'
          ? []
          : occupied.filter((box) => box.source !== source && box.bottom >= top && box.top <= bottom);
      if (outputs.length && plan === 'opposite') from.reverse();
      const exits = outputs.length ? available(from) : from;
      const starts = bundle.exit ? [bundle.exit] : exits;
      const walls = immediate ? protectedRuns.filter((box) => box.bottom >= top && box.top <= bottom) : [];
      // A side input coming from a different row can hug the grid for
      // its final turn, leaving room for a second run beside the row label.
      let points: Point[] = [];
      if (compact && immediate && sharedSide && !same && sharedExit) {
        const direction = start.grid.top < end.grid.top ? -1 : 1;
        const side = to.filter(([tip]) => tip[0] === sharedExit?.[0]).sort(([a], [b]) => direction * (b[1] - a[1]))[0];
        if (side) {
          const [tip, bend] = side;
          const approach: Point = [bend[0], bend[1] + direction * laneMargin];
          const blockers = [...blocked, ...walls];
          if (!touchesRun([approach, bend, tip], blockers)) {
            points = route(starts, [[bend, approach]], blockers);
            if (points.length) points.push(tip);
          }
        }
      }
      if (
        outputs.length &&
        compact &&
        !multipleOutputs &&
        sharedEdge &&
        starts.length === 1 &&
        starts[0][0][1] === starts[0][1][1]
      ) {
        const [tip, bend] = starts[0];
        const y = plan === 'lower' ? start.grid.bottom + clearance : start.grid.top - clearance;
        const turn: Point = [bend[0], y];
        if (!touchesRun([bend, turn], blocked)) {
          points = route([[bend, turn]], to, blocked);
          if (points.length) points.unshift(tip);
        }
      }
      if (!points.length)
        points =
          outputs.length && multipleOutputs
            ? branchRoute(starts, to, blocked, downstream)
            : walls.length
              ? route(starts, to, [...blocked, ...walls])
              : [];
      // A reserved branch may reach into another row. Include every obstacle
      // in the detour's span before accepting a route outside the original band.
      if (points.some(([, y]) => y < top || y > bottom)) {
        points = route(starts, to, [...obstacles, ...protectedRuns]);
      }
      const tight = immediate && walls.length ? protectedRuns.map((box) => expand(box, tightGap - laneSpacing)) : [];
      if (tight.length && (!points.length || points.some(outside))) {
        // Try a narrower gap before allowing lines to cross.
        points = route(starts, to, [...obstacles, ...tight]);
        if (points.some(outside)) points = [];
      }
      if (!points.length) points = route(starts, to, blocked, reserved);
      if (!points.length && bundle.exit) points = route(from, to, blocked, reserved);
      if (points.length < 2) continue;
      const port = from.findIndex(([tip]) => tip === points[0]);
      bundle.exit ??= from[port];
      if (ancestor) {
        approaches.push(...tracks(points));
        arrivals.push(points[points.length - 1]);
      } else if (tone !== 'base') {
        routes++;
        if (touchesRun(points, tight)) conflicts++;
        if (points.some(outside)) conflicts++;
        protectedRuns.push(...barriers(points));
        occupied.push(...tracks(points).map((track) => ({ ...track, source })));
        if (outputs.length) {
          downstream.push(points);
          tips.push(points[0]);
          if (
            sharedEdge &&
            from[port] &&
            (exposed(from[port]) || plan === 'outer' || plan === 'lower' || plan === 'center')
          ) {
            sharedExit = points[0];
            sharedSide = points[0][1] === points[1][1];
          }
        }
        tips.push(points[points.length - 1]);
      }
      const local: Point[] = points.map(([x, y]) => [x - origin.left, y - origin.top]);
      if (tone === 'base' || ancestor) background.set(key, { points: local, port });
      addPath(bundle, targets, ancestor ? local.map(([x, y]) => [x, y]) : local);
    }
    for (const group of destinations.values()) orderArrivals(group);
  }
  const lines = [...bundles.values()]
    .map(({ tone, paths }) => ({
      tone,
      compact: sharedSide && tone === 'up',
      segments: branches(paths).map(({ points, shared }) => ({ d: svgPath(points, undefined, !shared), shared })),
    }))
    .sort((a, b) => order[a.tone] - order[b.tone]);
  return { lines, conflicts, routes };
}

export function Connections({ links, context, path, fullTrace }: Props) {
  const id = useId();
  const ref = useRef<SVGSVGElement>(null);
  const [lines, draw] = useState<Drawing[]>([]);
  const background = useRef(new Map<string, Cached>());
  useLayoutEffect(() => {
    const svg = ref.current;
    const paper = svg?.parentElement;
    background.current.clear();
    if (!svg || !paper || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      background.current.clear();
      draw(measure(svg, links, background.current, fullTrace));
    });
    observer.observe(paper);
    for (const block of paper.querySelectorAll('[data-block]')) observer.observe(block);
    return () => observer.disconnect();
  }, [context, links, fullTrace]);
  useLayoutEffect(() => {
    if (ref.current && typeof ResizeObserver !== 'undefined')
      draw(measure(ref.current, links, background.current, fullTrace));
  }, [context, links, path, fullTrace]);
  return (
    <svg ref={ref} className={s.connections} aria-hidden>
      <defs>
        {(['base', 'ancestor', 'up', 'down'] as const).map((tone) => (
          <marker
            key={tone}
            id={id + tone}
            data-tone={tone}
            markerUnits="userSpaceOnUse"
            markerWidth="12"
            markerHeight="12"
            refX="9"
            refY="6"
            orient="auto"
          >
            <path
              d="M2 2 L9 6 L2 10"
              fill="none"
              transform={
                lines.some((line) => line.tone === tone && line.compact)
                  ? 'translate(9 6) scale(0.62) translate(-9 -6)'
                  : undefined
              }
            />
          </marker>
        ))}
      </defs>
      {lines.map(({ tone, segments }, i) => (
        <Fragment key={i}>
          {tone !== 'base' && (
            <path className={s.underlay} d={segments.map((segment) => segment.d).join(' ')} fill="none" />
          )}
          {segments.map(({ d, shared }, j) => (
            <path
              key={j}
              data-tone={tone}
              d={d}
              fill="none"
              data-shared={shared || undefined}
              markerEnd={shared ? undefined : `url(#${id + tone})`}
            />
          ))}
        </Fragment>
      ))}
    </svg>
  );
}
