import { useEffect, useRef, useState } from 'react';
import { NavLink, useLocation, useMatch } from 'react-router-dom';

const demos = [
  { to: '/demo', label: 'Invoice', id: 'demo' },
  { to: '/ai-by-hand', label: 'AI by Hand', id: 'ai-by-hand' },
];

function navStyle({ isActive }: { isActive: boolean }) {
  return `inline-flex h-7 items-center gap-1 border-b-2 px-2 text-xs font-medium transition-colors ${
    isActive ? 'border-brand text-foreground' : 'border-transparent text-muted hover:text-foreground'
  }`;
}

function Demos({ onNavigate }: { onNavigate: () => void }) {
  const [open, setOpen] = useState(false);
  const group = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const invoice = useMatch('/demo');
  const workbook = useMatch('/ai-by-hand');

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
        if (open && event.key === 'Escape') {
          setOpen(false);
          trigger.current?.focus();
        }
      }}
    >
      <button
        ref={trigger}
        type="button"
        className={navStyle({ isActive: !!(invoice || workbook) })}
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
        className="absolute left-0 top-full z-10 mt-1 w-40 rounded-lg border border-line bg-surface p-1 shadow-lg"
      >
        {demos.map(({ to, label, id }) => (
          <NavLink
            key={to}
            to={to}
            data-cy={`view-${id}`}
            onClick={() => {
              setOpen(false);
              onNavigate();
            }}
            className="block rounded-md px-3 py-2.5 text-sm font-medium text-foreground hover:bg-surface-hover focus-visible:bg-surface-hover aria-[current=page]:bg-brand-soft aria-[current=page]:text-brand-text"
          >
            {label}
          </NavLink>
        ))}
      </div>
    </div>
  );
}

export function PrimaryNavigation({ onNavigate }: { onNavigate: () => void }) {
  const location = useLocation();
  return (
    <nav aria-label="Primary navigation" className="flex flex-wrap items-center gap-1 sm:ml-2">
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
