import { Children, isValidElement, useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type KeyboardEvent, type ReactNode, type SelectHTMLAttributes } from 'react';

/**
 * R95: the dropdown of HiveMind. A drop-in for <select> (same props, same <option>/<optgroup> children, same
 * onChange(e) with e.target.value). Short lists stay a plain <select>; a longer list becomes a dropdown you can
 * type in: every word you type must appear in the option (any order, case ignored), arrows + Enter pick, Esc closes.
 */
export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
  group?: string;
}

type Props = SelectHTMLAttributes<HTMLSelectElement> & {
  /** Lists with more options than this get the search box (default 7). */
  searchAt?: number;
};

const textOf = (n: ReactNode): string => {
  if (n === null || n === undefined || typeof n === 'boolean') return '';
  if (typeof n === 'string' || typeof n === 'number') return String(n);
  if (Array.isArray(n)) return n.map(textOf).join('');
  if (isValidElement(n)) return textOf((n.props as { children?: ReactNode }).children);
  return '';
};

/** The options of <option>/<optgroup> children, also inside fragments and arrays. */
export function optionsOf(children: ReactNode, group?: string): SelectOption[] {
  const out: SelectOption[] = [];
  Children.forEach(children, (c) => {
    if (!isValidElement(c)) return;
    const p = c.props as { value?: unknown; children?: ReactNode; disabled?: boolean; label?: string };
    if (c.type === 'option') {
      const label = textOf(p.children);
      out.push({ value: p.value === undefined ? label : String(p.value), label, disabled: !!p.disabled, group });
    } else if (c.type === 'optgroup') {
      out.push(...optionsOf(p.children, p.label));
    } else if (p.children !== undefined) {
      out.push(...optionsOf(p.children, group));
    }
  });
  return out;
}

/** Options matching the typed text: every word must appear somewhere in label, value or group. */
export function matchOptions(options: SelectOption[], q: string): SelectOption[] {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return options;
  return options.filter((o) => {
    const hay = `${o.label} ${o.value} ${o.group ?? ''}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

export function Select({ searchAt = 7, children, ...props }: Props) {
  const options = useMemo(() => optionsOf(children), [children]);
  if (props.multiple || options.length <= searchAt) return <select {...props}>{children}</select>;
  return <SearchSelect {...props} options={options} />;
}

function SearchSelect({ options, value, defaultValue, onChange, className, style, disabled, title, id, ...rest }: Props & { options: SelectOption[] }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [hi, setHi] = useState(0);
  const [own, setOwn] = useState(defaultValue === undefined ? undefined : String(defaultValue));
  const [pos, setPos] = useState({ left: 0, top: 0, width: 0, up: false });
  const btn = useRef<HTMLButtonElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const current = value === undefined ? (own ?? options[0]?.value) : String(value);
  const chosen = options.find((o) => o.value === current);
  const shown = useMemo(() => matchOptions(options, q), [options, q]);

  const place = () => {
    const r = btn.current?.getBoundingClientRect();
    if (!r) return;
    const below = window.innerHeight - r.bottom;
    const up = below < 260 && r.top > below;
    setPos({ left: Math.min(r.left, window.innerWidth - Math.max(r.width, 260) - 8), top: up ? r.top : r.bottom, width: r.width, up });
  };
  useLayoutEffect(() => {
    if (!open) return;
    place();
    const i = shown.findIndex((o) => o.value === current);
    setHi(i >= 0 ? i : 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => {
      if (!box.current?.contains(e.target as Node) && !btn.current?.contains(e.target as Node)) setOpen(false);
    };
    const move = (e: Event) => {
      if (!box.current?.contains(e.target as Node)) place();
    };
    document.addEventListener('mousedown', away);
    window.addEventListener('scroll', move, true);
    window.addEventListener('resize', place);
    return () => {
      document.removeEventListener('mousedown', away);
      window.removeEventListener('scroll', move, true);
      window.removeEventListener('resize', place);
    };
  }, [open]);
  useEffect(() => {
    if (open) list.current?.querySelector(`[data-i="${hi}"]`)?.scrollIntoView?.({ block: 'nearest' });
  }, [hi, open]);

  const pick = (o: SelectOption) => {
    if (o.disabled) return;
    setOpen(false);
    setQ('');
    btn.current?.focus();
    if (o.value === current) return;
    setOwn(o.value);
    onChange?.({ target: { value: o.value }, currentTarget: { value: o.value } } as unknown as ChangeEvent<HTMLSelectElement>);
  };
  const step = (d: number) => {
    if (!shown.length) return;
    let i = hi;
    for (let n = 0; n < shown.length; n++) {
      i = (i + d + shown.length) % shown.length;
      if (!shown[i].disabled) break;
    }
    setHi(i);
  };
  const keys = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      step(1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      step(-1);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (shown[hi]) pick(shown[hi]);
    } else if (e.key === 'Escape' || e.key === 'Tab') {
      setOpen(false);
      setQ('');
    }
  };

  let lastGroup: string | undefined;
  return (
    <>
      <button
        type="button"
        ref={btn}
        id={id}
        title={title ?? chosen?.label}
        disabled={disabled}
        role="combobox"
        aria-expanded={open}
        aria-label={rest['aria-label']}
        className={`${className ?? ''} flex items-center justify-between gap-2 text-left`}
        style={style}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            setOpen(true);
          } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
            e.preventDefault();
            setQ(e.key);
            setOpen(true);
          }
        }}
      >
        <span className={`min-w-0 truncate ${chosen && chosen.value !== '' ? '' : 'text-slate-400'}`}>{chosen?.label ?? ''}</span>
        <span aria-hidden className="shrink-0 text-xs text-slate-400">▾</span>
      </button>
      {open && (
        <div
          ref={box}
          className="fixed z-[1000] flex max-h-80 flex-col overflow-hidden rounded-md border border-slate-600 bg-[#0d1117] shadow-xl"
          style={{ left: Math.max(8, pos.left), width: Math.max(pos.width, 260), maxWidth: 'calc(100vw - 16px)', ...(pos.up ? { bottom: window.innerHeight - pos.top + 2 } : { top: pos.top + 2 }) }}
        >
          <input
            autoFocus
            className="input m-1 text-sm"
            placeholder={`Type to search ${options.length} options…`}
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setHi(0);
            }}
            onKeyDown={keys}
            aria-label="Search the list"
          />
          <ul ref={list} role="listbox" className="min-h-0 flex-1 overflow-y-auto py-1 text-sm">
            {shown.length === 0 && <li className="px-3 py-1.5 text-slate-500">Nothing matches “{q}”</li>}
            {shown.map((o, i) => {
              const head = o.group && o.group !== lastGroup ? o.group : null;
              lastGroup = o.group;
              return (
                <li key={`${o.group ?? ''}|${o.value}|${i}`}>
                  {head && <div className="px-3 pb-0.5 pt-1.5 text-xs font-semibold uppercase text-slate-500">{head}</div>}
                  <div
                    data-i={i}
                    role="option"
                    aria-selected={o.value === current}
                    aria-disabled={o.disabled}
                    className={`px-3 py-1.5 ${o.disabled ? 'cursor-not-allowed text-slate-500' : 'cursor-pointer'} ${i === hi ? 'bg-indigo-600/40' : ''} ${o.value === current ? 'font-semibold text-indigo-200' : ''}`}
                    onMouseEnter={() => setHi(i)}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => pick(o)}
                  >
                    {o.label || <span className="text-slate-500">(none)</span>}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </>
  );
}
