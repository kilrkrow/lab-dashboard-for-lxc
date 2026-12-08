// One item, opened from a card or a deep link (#inbox/<exact id>). Opening marks it seen.
import { ArrowLeft } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { ApiError, api, itemPath } from './api';
import { ActionBar, CascadeConfirm, DueChip, LinkOut, PriorityChip, Tag, type CardActions } from './Cards';
import { isoToLocal, localToIso, microSuffix, shortDate } from './format';
import type { Detail as DetailT, Item } from './types';

export function Detail({ id, now, agents, act, onBack, reloadKey, onChanged }: {
  id: string; now: number; agents: string[]; act: CardActions; onBack: () => void; reloadKey: number; onChanged: () => void;
}) {
  const [d, setD] = useState<DetailT | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [note, setNote] = useState('');
  const [link, setLink] = useState('');
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState('');
  const [desc, setDesc] = useState('');
  const [due, setDue] = useState('');
  const [msg, setMsg] = useState<string | null>(null);

  useEffect(() => {
    const ac = new AbortController();
    api<DetailT>('GET', itemPath(id), undefined, ac.signal)
      .then((r) => { setD(r); setError(null); })
      .catch((e) => { if (!ac.signal.aborted) setError(e instanceof ApiError ? e.message : 'Could not load the item.'); });
    return () => ac.abort();
  }, [id, reloadKey]);

  // Opening the item is the owner's "seen" (single server-side field, so every device agrees).
  useEffect(() => { void api('POST', itemPath(id, 'seen'), {}).then(onChanged).catch(() => undefined); }, [id]); // eslint-disable-line react-hooks/exhaustive-deps

  if (error) return <div className="ib-detail"><BackBtn onBack={onBack} /><p className="ib-error" role="alert">{error}</p></div>;
  if (!d) return <div className="ib-detail"><BackBtn onBack={onBack} /><div className="ib-skel" aria-busy="true" /></div>;
  const it: Item = d.item;
  const wip = it.state === 'wip';
  const openMicros = d.micros.filter((m) => m.state === 'wip').length;
  const run = async (fn: () => Promise<unknown>, ok?: string) => {
    setMsg(null);
    try { await fn(); if (ok) setMsg(ok); onChanged(); } catch (e) { setMsg(e instanceof ApiError ? e.message : 'Request failed.'); }
  };
  const submitNote = (e: FormEvent) => { e.preventDefault(); void run(() => api('POST', itemPath(it.id, 'notes'), { body: note }).then(() => setNote(''))); };
  const submitLink = (e: FormEvent) => { e.preventDefault(); void run(() => api('POST', itemPath(it.id, 'links'), { url: link.trim() }).then(() => setLink(''))); };
  const saveEdit = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await api('POST', itemPath(it.id, 'edit'), { version: it.version, title, description: desc });
      setEditing(false);
    });
  };
  const saveDue = (v: string | null) => void run(() => api('POST', itemPath(it.id, 'due'), { version: it.version, due_at: v }), v ? 'Due date saved.' : 'Due date cleared.');

  return (
    <div className="ib-detail">
      <BackBtn onBack={onBack} />
      <article className={`ib-macro${wip ? '' : ' ib-macro-done'}`} aria-labelledby="ib-detail-title">
        {editing ? (
          <form onSubmit={saveEdit} className="ib-form">
            <label className="ib-field"><span>Title</span><input value={title} maxLength={200} required onChange={(e) => setTitle(e.target.value)} /></label>
            <label className="ib-field"><span>Description</span><textarea value={desc} rows={5} onChange={(e) => setDesc(e.target.value)} /></label>
            <div className="ib-actions"><button className="ib-btn ib-primary">Save</button><button type="button" className="ib-btn" onClick={() => setEditing(false)}>Cancel</button></div>
          </form>
        ) : (
          <h3 className="ib-title" id="ib-detail-title">{it.title}</h3>
        )}
        <div className="ib-meta">
          <span className="ib-id">{it.id}</span>
          <PriorityChip p={it.priority} />
          <Tag>{it.state}</Tag>
          {wip && it.due_at !== null && <DueChip at={it.due_at} now={now} />}
          {wip && it.ready === 1 && <span className="ib-flag">Ready for review</span>}
          <Tag>{it.assignee ?? 'unassigned'}</Tag>
          {it.project && <Tag>{it.project}</Tag>}
          <Tag>created by {it.created_by} - {shortDate(it.created_at)}</Tag>
          {it.ready === 1 && it.ready_by && <Tag>flagged by {it.ready_by}</Tag>}
          {it.completed_at !== null && <Tag>completed by {it.completed_by ?? 'owner'} - {shortDate(it.completed_at)}</Tag>}
        </div>
        {!editing && it.description && <p className="ib-desc">{it.description}</p>}
        {d.micros.length > 0 && (
          <ul className="ib-micros" aria-label="Micro tasks">
            {[...d.micros].sort((a, b) => (a.state === b.state ? 0 : a.state === 'complete' ? 1 : -1)).map((m) => (
              <li key={m.id} className={`ib-micro${m.state === 'complete' ? ' ib-done' : ''}`}>
                <span className="ib-check" aria-hidden="true" />
                <button type="button" className="ib-mt" onClick={() => act.open(m.id)}>{m.title}</button>
                <span className="ib-id">{microSuffix(m.id, it.id)}</span>
                {m.state === 'wip' && <PriorityChip p={m.priority} />}
              </li>
            ))}
          </ul>
        )}
        {asking
          ? <CascadeConfirm item={it} openMicros={openMicros} busy={false} onCancel={() => setAsking(false)}
              onConfirm={() => void act.complete(it, openMicros).finally(() => setAsking(false))} />
          : <ActionBar item={{ ...it, needs_planning: it.kind === 'macro' && wip && !it.assignee && d.micros.length === 0 }} micros={d.micros} agents={agents} act={act} onAsk={() => setAsking(true)} />}
        {wip && (
          <div className="ib-actions">
            {!editing && <button type="button" className="ib-btn" onClick={() => { setTitle(it.title); setDesc(it.description); setEditing(true); }}>Edit</button>}
            {it.kind === 'macro' && (
              <label className="ib-inline-field"><span>Due</span>
                <input type="datetime-local" value={due || (it.due_at ? isoToLocal(it.due_at) : '')} onChange={(e) => setDue(e.target.value)} />
                <button type="button" className="ib-btn" disabled={!due} onClick={() => saveDue(localToIso(due))}>Set</button>
                {it.due_at !== null && <button type="button" className="ib-btn" onClick={() => { setDue(''); saveDue(null); }}>Clear</button>}
              </label>
            )}
          </div>
        )}
        {msg && <p className="ib-note" role="status">{msg}</p>}
      </article>

      <section className="ib-section" aria-label="Links">
        <h4 className="ib-h4">Links</h4>
        {d.links.length === 0 && <p className="ib-note">No links yet.</p>}
        <ul className="ib-list">{d.links.map((l) => <li key={l.id}><LinkOut l={l} /> <span className="ib-note">{l.actor} - {shortDate(l.at)}</span></li>)}</ul>
        <form className="ib-row-form" onSubmit={submitLink}>
          <input aria-label="Add a link (https)" placeholder="https://..." type="url" value={link} onChange={(e) => setLink(e.target.value)} required />
          <button className="ib-btn">Add link</button>
        </form>
      </section>

      <section className="ib-section" aria-label="Notes">
        <h4 className="ib-h4">Notes</h4>
        {d.notes.length === 0 && <p className="ib-note">No notes yet.</p>}
        <ul className="ib-list">{d.notes.map((n) => <li key={n.id} className="ib-notecard"><div className="ib-note">{n.actor} - {new Date(n.at).toLocaleString()}</div><p className="ib-notebody">{n.body}</p></li>)}</ul>
        <form className="ib-row-form" onSubmit={submitNote}>
          <textarea aria-label="Add a note" rows={2} value={note} onChange={(e) => setNote(e.target.value)} required />
          <button className="ib-btn">Add note</button>
        </form>
      </section>

      <details className="ib-section">
        <summary className="ib-h4">History ({d.history.length})</summary>
        <ul className="ib-list">{d.history.map((h, i) => <li key={i} className="ib-note">{new Date(h.at).toLocaleString()} - {h.actor} - {h.action}{h.to_value ? `: ${h.to_value}` : ''}</li>)}</ul>
      </details>
    </div>
  );
}

const BackBtn = ({ onBack }: { onBack: () => void }) => (
  <button type="button" className="ib-btn ib-back" onClick={onBack}><ArrowLeft size={16} aria-hidden="true" /> All items</button>
);
