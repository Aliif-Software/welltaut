import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { NavLink, useLocation } from 'react-router-dom';

import { DemoIcon, intent } from './demos/Gallery';
import { demos } from './demos/registry';

function navStyle({ isActive }: { isActive: boolean }) {
  return `inline-flex min-h-11 sm:min-h-8 items-center gap-1 border-b-2 px-2 text-xs font-medium transition-colors ${
    isActive ? 'border-brand text-foreground' : 'border-transparent text-muted hover:text-foreground'
  }`;
}

function Demos({ onNavigate }: { onNavigate: () => void }) {
  const [open, setOpen] = useState(false);
  const group = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const pathname = useLocation().pathname.toLowerCase();
  const firstFocus = useRef<'first' | 'last' | null>(null);
  useLayoutEffect(() => {
    if (!open || !firstFocus.current) return;
    const links = group.current?.querySelectorAll('a');
    links?.[firstFocus.current === 'first' ? 0 : links.length - 1]?.focus();
    firstFocus.current = null;
  }, [open]);

  useEffect(() => {
    if (!open) return;
    function dismiss(event: PointerEvent) {
      if (!group.current?.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [open]);

  return (
    <div
      className="relative"
      ref={group}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
      onKeyDown={(event) => {
        if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
          event.preventDefault();
          const last = event.key === 'ArrowUp' || event.key === 'End';
          if (!open) {
            firstFocus.current = last ? 'last' : 'first';
            setOpen(true);
            return;
          }
          const links = Array.from(event.currentTarget.querySelectorAll('a'));
          const index = links.indexOf(document.activeElement as HTMLAnchorElement);
          const next =
            index < 0 || event.key === 'Home' || event.key === 'End'
              ? last
                ? links.length - 1
                : 0
              : (index + (last ? -1 : 1) + links.length) % links.length;
          links[next]?.focus();
        }
        if (open && event.key === 'Escape') {
          setOpen(false);
          trigger.current?.focus();
        }
      }}
    >
      <button
        ref={trigger}
        type="button"
        className={navStyle({ isActive: pathname === '/demos' || pathname.startsWith('/demos/') })}
        aria-expanded={open}
        aria-controls="demo-links"
        onClick={() => setOpen(!open)}
      >
        Demos
        <svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" className={open ? 'rotate-180' : ''}>
          <path
            d="m3 5 3 3 3-3"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>
      <div
        id="demo-links"
        hidden={!open}
        className="absolute -left-12 top-full z-10 mt-1 w-72 max-w-[calc(100vw-3rem)] rounded-lg border border-line bg-surface p-1 shadow-lg"
      >
        {demos.map((demo) => (
          <NavLink
            key={demo.path}
            to={demo.path}
            {...intent(demo)}
            data-cy={`view-${demo.legacy?.slice(1) ?? demo.path.split('/').at(-1)}`}
            onClick={() => {
              setOpen(false);
              onNavigate();
            }}
            className="flex items-center gap-3 rounded-md px-3 py-3 text-sm text-foreground hover:bg-surface-hover focus-visible:bg-surface-hover aria-[current=page]:bg-brand-soft"
          >
            {({ isActive }) => (
              <>
                <DemoIcon demo={demo} />
                <span>
                  <strong className="block font-semibold">{demo.label}</strong>
                  <span aria-hidden="true" className="block text-xs leading-4 text-muted">
                    {demo.description}
                  </span>
                </span>
                {isActive && (
                  <span aria-hidden="true" className="ml-auto text-brand-text">
                    ✓
                  </span>
                )}
              </>
            )}
          </NavLink>
        ))}
        <NavLink
          to="/demos"
          end
          onClick={() => {
            setOpen(false);
            onNavigate();
          }}
          className="block border-t border-line px-3 py-3 text-sm font-medium text-brand-text hover:bg-surface-hover"
        >
          All demos →
        </NavLink>
      </div>
    </div>
  );
}

export function PrimaryNavigation({ onNavigate }: { onNavigate: () => void }) {
  const location = useLocation();
  return (
    <nav
      aria-label="Primary navigation"
      className="order-last flex w-full flex-wrap items-center gap-1 sm:order-none sm:ml-2 sm:w-auto"
    >
      <NavLink to="/" end onClick={onNavigate} data-cy="view-home" className={navStyle}>
        Home
      </NavLink>
      <Demos key={location.key} onNavigate={onNavigate} />
      <NavLink to="/playground" onClick={onNavigate} data-cy="view-playground" className={navStyle}>
        Playground
      </NavLink>
      <NavLink to="/docs" onClick={onNavigate} data-cy="view-docs" className={navStyle}>
        Docs
      </NavLink>
    </nav>
  );
}
