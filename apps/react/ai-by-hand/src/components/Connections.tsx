import { useLayoutEffect, useRef, useState } from 'react';

import s from './matrix.module.css';

// Route adjacent stages through their shared gutter. Longer skip connections
// stay in the provenance bar to keep the worksheet legible.
export function Connections({ links, context }: { links: Map<string, Set<string>>; context: number }) {
  const ref = useRef<SVGSVGElement>(null);
  const [lines, draw] = useState<string[]>([]);
  useLayoutEffect(() => {
    const paper = ref.current?.parentElement;
    if (!paper || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const origin = paper.getBoundingClientRect();
      const blocks = new Map(
        Array.from(paper.querySelectorAll<HTMLElement>('[data-block]'), (el) => [el.dataset.block, el] as const),
      );
      const paths: string[] = [];
      for (const [name, parents] of links) {
        const end = blocks.get(name)!;
        const stage = end.closest('section')!;
        const to = end.getBoundingClientRect();

        for (const parent of parents) {
          const start = blocks.get(parent)!;
          const from = start.getBoundingClientRect();
          if (start === end.previousElementSibling && from.top === to.top) {
            const y = to.top - origin.top + Math.min(to.height, from.height) * 0.6;
            paths.push(`M${from.right - origin.left + 5} ${y} H${to.left - origin.left - 6}`);
            continue;
          }
          if (start.closest('section') !== stage.previousElementSibling) continue;
          // A wrapped stage has other matrices in the path of a vertical connector.
          if (start.parentElement!.lastElementChild!.getBoundingClientRect().top !== from.top) continue;
          if (end.parentElement!.firstElementChild!.getBoundingClientRect().top !== to.top) continue;
          const x = from.left + from.width / 2 - origin.left;
          const y = from.bottom - origin.top + 3;
          const tx = to.left + to.width / 2 - origin.left;
          const ty = to.top - origin.top - 6;
          const mid = stage.getBoundingClientRect().top - origin.top;
          paths.push(`M${x} ${y} C${x} ${mid + 8} ${tx} ${mid - 8} ${tx} ${ty}`);
        }
      }
      draw(paths);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(paper);
    return () => observer.disconnect();
  }, [context, links]);
  return (
    <svg ref={ref} className={s.connections} aria-hidden>
      <defs>
        <marker id="tip" markerWidth="8" markerHeight="8" refX="6" refY="4" orient="auto">
          <path d="M1 1 L6 4 L1 7" fill="none" />
        </marker>
      </defs>
      {lines.map((d, i) => (
        <path key={i} d={d} fill="none" markerEnd="url(#tip)" />
      ))}
    </svg>
  );
}
