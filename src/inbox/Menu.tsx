import { ChevronDown } from 'lucide-react';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';

export interface MenuOption { value: string; label: string; selected?: boolean }

/** Button + popup list. Esc or an outside click closes it (Esc does not reach the panel). */
export function Menu({ label, options, onPick, className = 'ib-btn', chevron = true, ariaLabel }: {
  label: ReactNode; options: MenuOption[]; onPick: (v: string) => void; className?: string; chevron?: boolean; ariaLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const id = useId();
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', onDoc);
    ref.current?.querySelector<HTMLButtonElement>('[role="menuitemradio"]')?.focus();
    return () => document.removeEventListener('mousedown', onDoc);
  }, [open]);
  return (
    <div className="ib-menu" ref={ref} onKeyDown={(e) => {
      if (e.key === 'Escape' && open) { e.stopPropagation(); setOpen(false); (ref.current?.firstElementChild as HTMLElement)?.focus(); }
      if (open && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
        e.preventDefault();
        const items = [...(ref.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? [])];
        const i = items.indexOf(document.activeElement as HTMLButtonElement);
        items[(i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus();
      }
    }}>
      <button type="button" className={className} aria-haspopup="menu" aria-expanded={open} aria-controls={id} aria-label={ariaLabel} onClick={() => setOpen(!open)}>
        {label}{chevron && <ChevronDown size={14} aria-hidden="true" />}
      </button>
      {open && (
        <div className="ib-menu-pop" role="menu" id={id}>
          {options.map((o) => (
            <button key={o.value} type="button" role="menuitemradio" aria-checked={!!o.selected} className="ib-menu-item"
              onClick={() => { setOpen(false); onPick(o.value); }}>{o.label}</button>
          ))}
        </div>
      )}
    </div>
  );
}
