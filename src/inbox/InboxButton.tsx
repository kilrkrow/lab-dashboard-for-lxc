import { badgeLabel } from './format';

export function InboxButton({ count, open, onClick, buttonRef }: {
  count: number | null; open: boolean; onClick: () => void; buttonRef?: React.Ref<HTMLButtonElement>;
}) {
  const n = count ?? 0;
  const label = n > 0 ? `Inbox, ${badgeLabel(n)} need you` : 'Inbox';
  return (
    <button ref={buttonRef} type="button" className="ib-pill ib-inbox-btn" aria-label={label} aria-expanded={open} aria-controls="inbox-panel" onClick={onClick}>
      Inbox{n > 0 && <span className="ib-badge" aria-hidden="true">{badgeLabel(n)}</span>}
    </button>
  );
}
