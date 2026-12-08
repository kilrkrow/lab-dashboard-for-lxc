// Macro card, micro rows, chips and the inline cascade confirm (mockups 02, 03, 05).
import { Check } from 'lucide-react';
import { useState } from 'react';
import { dueLabel, linkLabel, microSuffix, safeHref, shortDate } from './format';
import { Menu } from './Menu';
import type { Item, Macro } from './types';

export interface CardActions {
  open(id: string): void;
  complete(item: Item, expectedOpen: number): Promise<void>;
  reopen(item: Item): Promise<void>;
  assign(item: Item, to: string | null): Promise<void>;
  priority(item: Item, p: number): Promise<void>;
  seen(item: Item): Promise<void>;
  snooze(item: Item, days: 1 | 7): Promise<void>;
  sendBack(item: Item): Promise<void>;
}

export const PriorityChip = ({ p }: { p: number }) => <span className={`ib-p ib-p${p}`}>P{p}</span>;
export const Tag = ({ children, title }: { children: React.ReactNode; title?: string }) => <span className="ib-tag" title={title}>{children}</span>;

export function DueChip({ at, now }: { at: number; now: number }) {
  const d = dueLabel(at, now);
  return <span className={`ib-due${d.overdue ? ' ib-overdue' : ''}`} title={new Date(at).toString()}>{d.text}</span>;
}

export function LinkOut({ l }: { l: { url: string; label: string } }) {
  const href = safeHref(l.url);
  if (!href) return <span className="ib-tag">{linkLabel(l)}</span>;
  return <a className="ib-pr" href={href} target="_blank" rel="noopener noreferrer">{linkLabel(l)}</a>;
}

function MicroRow({ m, parent, onOpen }: { m: Item; parent: string; onOpen: (id: string) => void }) {
  const done = m.state === 'complete';
  return (
    <li className={`ib-micro${done ? ' ib-done' : ''}`}>
      <span className="ib-check" aria-hidden="true">{done && <Check size={14} strokeWidth={4} />}</span>
      <button type="button" className="ib-mt" onClick={() => onOpen(m.id)} title={m.title.length > 80 ? m.title : undefined}
        aria-label={`${m.title}, ${done ? 'complete' : 'wip'}, open ${m.id}`}>{m.title}</button>
      {done && <span className="ib-id">{microSuffix(m.id, parent)}</span>}
      {!done && <PriorityChip p={m.priority} />}
      {!done && m.ready === 1 && <span className="ib-flag">Ready for review</span>}
      {!done && <Tag>{m.assignee ?? 'unassigned'}</Tag>}
      {(m.links ?? []).slice(0, 2).map((l, i) => <LinkOut key={i} l={l} />)}
    </li>
  );
}

export function CascadeConfirm({ item, openMicros, onConfirm, onCancel, busy }: {
  item: Item; openMicros: number; onConfirm: () => void; onCancel: () => void; busy: boolean;
}) {
  return (
    <div className="ib-confirm" role="alertdialog" aria-labelledby={`cc-${item.id}`} aria-describedby={`ccd-${item.id}`}
      onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); onCancel(); } }}>
      <div className="ib-title" id={`cc-${item.id}`}>Complete {item.id}?</div>
      <p className="ib-note ib-t1" id={`ccd-${item.id}`}>
        {openMicros > 0 ? `${openMicros} micro task${openMicros === 1 ? ' is' : 's are'} still wip.` : 'Everything under it is done.'}
      </p>
      <div className="ib-actions">
        <button type="button" className="ib-btn ib-primary" autoFocus disabled={busy} onClick={onConfirm}>
          {openMicros > 0 ? `Complete goal and all ${openMicros} micro${openMicros === 1 ? '' : 's'}` : item.kind === 'macro' ? 'Complete goal' : 'Complete task'}
        </button>
        <button type="button" className="ib-btn" onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}

export function ActionBar({ item, micros, agents, act, onAsk }: {
  item: Item; micros: Item[]; agents: string[]; act: CardActions; onAsk: () => void;
}) {
  if (item.state === 'complete') {
    return <div className="ib-actions"><button type="button" className="ib-btn" onClick={() => void act.reopen(item)}>Re-open</button></div>;
  }
  const planning = !!item.needs_planning;
  const allDone = item.kind === 'macro' && micros.length > 0 && micros.every((m) => m.state === 'complete');
  const assign = (
    <Menu label="Assign" chevron={false} ariaLabel={`Assign ${item.id}`}
      options={[{ value: '', label: 'Unassigned', selected: !item.assignee }, ...agents.map((a) => ({ value: a, label: a, selected: item.assignee === a }))]}
      onPick={(v) => void act.assign(item, v || null)} />
  );
  if (planning) {
    return (
      <div className="ib-actions">
        <button type="button" className="ib-btn" onClick={() => void act.seen(item)}>Got it</button>
        <Menu label="Snooze" ariaLabel={`Snooze ${item.id}`} options={[{ value: '1', label: '1 day' }, { value: '7', label: '7 days' }]}
          onPick={(v) => void act.snooze(item, v === '7' ? 7 : 1)} />
        {assign}
      </div>
    );
  }
  return (
    <div className="ib-actions">
      <button type="button" className="ib-btn ib-primary" onClick={onAsk}>Complete...</button>
      {item.ready === 1 && allDone
        ? <button type="button" className="ib-btn ib-warn" onClick={() => void act.sendBack(item)}>Send back</button>
        : <>
            {assign}
            <Menu label="Priority" chevron={false} ariaLabel={`Priority of ${item.id}`}
              options={[0, 1, 2, 3].map((p) => ({ value: String(p), label: `P${p}`, selected: item.priority === p }))}
              onPick={(v) => void act.priority(item, Number(v))} />
            {item.ready === 1 && <button type="button" className="ib-btn ib-warn" onClick={() => void act.sendBack(item)}>Send back</button>}
          </>}
    </div>
  );
}

export function MacroCard({ m, now, agents, act, showState, compact }: {
  m: Macro; now: number; agents: string[]; act: CardActions; showState?: boolean; compact?: boolean;
}) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const done = m.state === 'complete';
  const openMicros = m.micros.filter((x) => x.state === 'wip').length;
  const allDone = m.micros.length > 0 && openMicros === 0;
  const sorted = [...m.micros].sort((a, b) => (a.state === b.state ? 0 : a.state === 'complete' ? 1 : -1));
  return (
    <article className={`ib-macro${done ? ' ib-macro-done' : ''}`} aria-labelledby={`t-${m.id}`}>
      <h3 className="ib-title" id={`t-${m.id}`}>
        <button type="button" className="ib-title-btn" onClick={() => act.open(m.id)} title={m.title.length > 80 ? m.title : undefined}><span className="ib-title-text">{m.title}</span></button>
      </h3>
      <div className="ib-meta">
        <span className="ib-id">{m.id}</span>
        <PriorityChip p={m.priority} />
        {showState && <Tag>{m.state}</Tag>}
        {!done && m.due_at !== null && <DueChip at={m.due_at} now={now} />}
        {!done && m.needs_planning && <span className="ib-plan">Needs planning</span>}
        {!done && m.ready === 1 && <span className="ib-flag">Ready for review</span>}
        {done && m.completed_at !== null && !showState && <Tag>completed by {m.completed_by ?? 'owner'} - {shortDate(m.completed_at)}</Tag>}
        {!done && (m.assignee || m.needs_planning || !m.micros.length) && <Tag>{m.assignee ?? 'unassigned'}</Tag>}
        {!done && m.project && <Tag>{m.project}</Tag>}
        {(m.links ?? []).slice(0, 2).map((l, i) => <LinkOut key={i} l={l} />)}
      </div>
      {!done && m.micros.length > 0 && !compact && (
        <ul className="ib-micros" aria-label={`Micro tasks of ${m.id}`}>
          {sorted.map((x) => <MicroRow key={x.id} m={x} parent={m.id} onOpen={act.open} />)}
        </ul>
      )}
      {!done && m.needs_planning && !compact && (
        <p className="ib-note">New goal from {m.created_by} - no micro tasks yet - counts in the badge until planned or assigned</p>
      )}
      {!done && allDone && !compact && <p className="ib-note">All micros complete - only the owner can complete the goal</p>}
      {!compact && (asking
        ? <CascadeConfirm item={m} openMicros={openMicros} busy={busy} onCancel={() => setAsking(false)}
            onConfirm={() => { setBusy(true); void act.complete(m, openMicros).finally(() => { setBusy(false); setAsking(false); }); }} />
        : (!showState || done) && <ActionBar item={m} micros={m.micros} agents={agents} act={act} onAsk={() => setAsking(true)} />)}
    </article>
  );
}
