import { Fragment, useId, useLayoutEffect, useRef, useState } from 'react';

import type { WorkbookLinks } from '../engine/lessons';
import { branches, expand, orderArrivals, route, svgPath, tracks, type Point, type Port, type Track } from './routing';

import s from './matrix.module.css';

type Props = {
  links: WorkbookLinks['parents'];
  fullTrace: boolean;
  context: number;
  path: string;
};

type Tone = 'up' | 'down' | 'ancestor' | 'base';
type Drawing = { tone: Tone; segments: { d: string; shared: boolean }[] };
type Bundle = { tone: Tone; paths: Point[][]; exit?: Port };
type Cached = { points: Point[]; port: number };

const order = { base: 0, ancestor: 1, up: 2, down: 3 };
const clearance = 9;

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

function measure(svg: SVGSVGElement, links: Props['links'], background: Map<string, Cached>, fullTrace: boolean) {
  const paper = svg.parentElement!;
  const origin = svg.getBoundingClientRect();
  const obstacles = Array.from(paper.querySelectorAll('h2, .' + s.caption + ', .' + s.axes + ', .' + s.rowLabel))
    .map((el) => el.getBoundingClientRect())
    .filter((rect) => rect.width)
    .map((rect) => expand(rect, 5));
  const rows = new Set<number>();
  const grids = new Map(
    Array.from(paper.querySelectorAll<HTMLElement>('[data-block]'), (el) => {
      const block = el.getBoundingClientRect();
      const grid = el.querySelector('[role=group]')!.getBoundingClientRect();
      rows.add(block.top);
      if (grid.width) obstacles.push(expand(grid, clearance));
      const labelCount = el.querySelectorAll('.' + s.rowLabel).length;
      return [el.dataset.block!, { el, block, grid, labelCount }] as const;
    }),
  );
  const tops = [...rows];
  const bundles = new Map<string, Bundle>();
  const selected = paper.querySelector<HTMLElement>('.' + s.focus);
  const focus = selected ? [selected.getBoundingClientRect()] : [];
  const related = (el: Element, tone: string) =>
    Array.from(el.querySelectorAll('.' + tone), (cell) => cell.getBoundingClientRect());

  const occupied: (Track & { source: string })[] = [];
  const tips: Point[] = [];
  const available = (ports: Port[], used = tips) => {
    const free = ports.filter(([[x, y]]) => used.every(([u, v]) => Math.hypot(x - u, y - v) >= 10));
    return free.length ? free : ports;
  };
  const upstream = new Map(
    Array.from(
      paper.querySelectorAll<HTMLElement>('.' + s.up + ', .' + s.ancestor),
      (cell) => [cell.dataset.path!, cell.getBoundingClientRect()] as const,
    ),
  );
  const selectedPath = selected?.dataset.path;
  const direct = new Set(Array.from(paper.querySelectorAll<HTMLElement>('.' + s.up), (cell) => cell.dataset.path));
  const incoming = new Set(Array.from(paper.querySelectorAll('.' + s.up), (cell) => cell.closest('[data-block]'))).size;
  for (const [name, parents] of links) {
    const end = grids.get(name)!;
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
      const sameRow = grids.get(parent)!.block.top === end.block.top;
      return { parent, sources, targets, sameRow };
    });
    const traced = edges.filter((edge) => edge.sources.length);
    if (traced.length > 1) edges.sort((a, b) => Number(a.sameRow) - Number(b.sameRow));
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
      const start = grids.get(parent)!;
      if (start === end) continue;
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
      const inputCells = sources.map((path) => upstream.get(path)!);
      const targetCells = targets.map((path) => (path === selectedPath ? focus[0] : upstream.get(path)!));
      const from = ports(
        start.grid,
        outputs.length ? focus : inputCells,
        start.labelCount,
        outputs.length && incoming === 1 ? -10 : 0,
        !!outputs.length,
      );
      // Let routing cost choose the near side of the range. Formula order
      // can be the reverse of the approach order after wrapping.
      const count = traced.length;
      const offsets = count < 2 || !sources.length ? [0] : count === 2 ? [-11, 11] : [-11, 0, 11];
      const candidates = offsets.flatMap((offset) =>
        ports(end.grid, outputs.length ? outputs : targetCells, end.labelCount, offset),
      );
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
      const top = Math.min(start.block.top, end.block.top) - clearance;
      const bottom = Math.max(start.block.bottom, end.block.bottom) + clearance;
      const slots = ancestor ? to.map(([[x, y]]) => [x - end.grid.left, y - end.grid.top]) : [];
      const key = [source, name, targets, slots, bundle.paths[0]?.[0]].join(':');
      const cached = (tone === 'base' || ancestor) && background.get(key);
      if (cached) {
        if (ancestor) {
          const absolute: Point[] = cached.points.map(([x, y]) => [x + origin.left, y + origin.top]);
          approaches.push(...tracks(absolute));
          arrivals.push(absolute.at(-1)!);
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
      const exits = outputs.length ? available(from) : from;
      let points = route(bundle.exit ? [bundle.exit] : exits, to, blocked, reserved);
      if (!points.length && bundle.exit) points = route(from, to, blocked, reserved);
      if (!points.length) continue;
      const port = from.findIndex(([tip]) => tip === points[0]);
      bundle.exit ??= from[port];
      if (ancestor) {
        approaches.push(...tracks(points));
        arrivals.push(points.at(-1)!);
      } else if (tone !== 'base') {
        occupied.push(...tracks(points).map((track) => ({ ...track, source })));
        tips.push(points.at(-1)!);
      }
      const local: Point[] = points.map(([x, y]) => [x - origin.left, y - origin.top]);
      if (tone === 'base' || ancestor) background.set(key, { points: local, port });
      addPath(bundle, targets, ancestor ? local.map(([x, y]) => [x, y]) : local);
    }
    for (const group of destinations.values()) orderArrivals(group);
  }
  return [...bundles.values()]
    .map(({ tone, paths }) => ({
      tone,
      segments: branches(paths).map(({ points, shared }) => ({ d: svgPath(points, undefined, !shared), shared })),
    }))
    .sort((a, b) => order[a.tone] - order[b.tone]);
}

export function Connections({ links, context, path, fullTrace }: Props) {
  const id = useId();
  const ref = useRef<SVGSVGElement>(null);
  const [lines, draw] = useState<Drawing[]>([]);
  const background = useRef(new Map<string, Cached>());
  useLayoutEffect(() => {
    const svg = ref.current!;
    background.current.clear();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      background.current.clear();
      draw(measure(svg, links, background.current, fullTrace));
    });
    observer.observe(svg.parentElement!);
    for (const block of svg.parentElement!.querySelectorAll('[data-block]')) observer.observe(block);
    return () => observer.disconnect();
  }, [context, links, fullTrace]);
  useLayoutEffect(() => {
    if (typeof ResizeObserver !== 'undefined') draw(measure(ref.current!, links, background.current, fullTrace));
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
            <path d="M2 2 L9 6 L2 10" fill="none" />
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
