import { useId, useState, type FocusEvent, type KeyboardEvent } from 'react';

export interface SelectMenuOption {
  readonly value: string;
  readonly label: string;
}

export interface SelectMenuProps {
  readonly value: string;
  readonly options: readonly SelectMenuOption[];
  readonly onChange: (value: string) => void;
  readonly ariaLabel: string;
  readonly testId?: string;
  readonly className?: string;
  readonly mono?: boolean;
}

/** Opaque themed dropdown menu replacing native <select> popups across browsers and OS themes. */
export function SelectMenu({
  value,
  options,
  onChange,
  ariaLabel,
  testId,
  className = '',
  mono = false,
}: SelectMenuProps) {
  const [open, setOpen] = useState(false);
  const labelId = useId();
  const valueId = useId();
  const selected = options.find((opt) => opt.value === value);
  const fontClass = mono ? 'font-mono' : '';

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape' && open) {
      event.preventDefault();
      setOpen(false);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!open) {
        setOpen(true);
        return;
      }
      const idx = options.findIndex((opt) => opt.value === value);
      if (options.length === 0) return;
      const nextIdx =
        idx === -1
          ? event.key === 'ArrowDown'
            ? 0
            : options.length - 1
          : event.key === 'ArrowDown'
            ? (idx + 1) % options.length
            : (idx - 1 + options.length) % options.length;
      const next = options[nextIdx];
      if (next) onChange(next.value);
    }
  };

  const handleBlur = (event: FocusEvent<HTMLDivElement>) => {
    const nextTarget = event.relatedTarget;
    if (nextTarget instanceof Node && event.currentTarget.contains(nextTarget)) return;
    setOpen(false);
  };

  return (
    <div className={`relative inline-block ${className}`} onKeyDown={handleKeyDown} onBlur={handleBlur}>
      <span id={labelId} className="sr-only">
        {ariaLabel}
      </span>
      <button
        type="button"
        data-testid={testId}
        aria-labelledby={`${labelId} ${valueId}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded border border-line bg-surface px-2.5 py-1.5 text-left text-xs font-medium text-foreground transition-colors hover:border-line-hover hover:bg-surface-hover focus:border-brand-text ${fontClass}`}
      >
        <span id={valueId} className="truncate">
          {selected?.label ?? value}
        </span>
        <span aria-hidden="true" className="text-xs text-muted">
          {open ? '▲' : '▼'}
        </span>
      </button>

      {open ? (
        <ul
          role="listbox"
          aria-label={ariaLabel}
          className={`absolute left-0 right-0 z-50 mt-1 max-h-60 min-w-[200px] overflow-auto rounded border border-line bg-surface py-1 shadow-lg ${fontClass}`}
        >
          {options.map((opt) => {
            const isSelected = opt.value === value;
            return (
              <li key={opt.value} role="option" aria-selected={isSelected}>
                <button
                  type="button"
                  onClick={() => {
                    onChange(opt.value);
                    setOpen(false);
                  }}
                  className={`block w-full cursor-pointer px-3 py-1.5 text-left text-xs transition-colors ${
                    isSelected
                      ? 'bg-brand text-on-brand font-semibold'
                      : 'bg-surface text-foreground hover:bg-surface-hover'
                  }`}
                >
                  {opt.label}
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}
