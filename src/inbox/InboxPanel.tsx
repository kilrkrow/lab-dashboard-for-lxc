// The owner's inbox panel: full-width sheet on phones (mockup 02/03), docked column on wide
// screens (mockup 05). Non-modal dialog; Esc and the close button return focus to the button.
import { LogOut, Plus, Search, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { ApiError, api, itemPath, refreshAuth, useAuth } from './api';
import { MacroCard, type CardActions } from './Cards';
import { Detail } from './Detail';
import { localToIso } from './format';
import { useInboxList } from './hooks';
import { LoginFlow } from './Login';
import { Menu } from './Menu';
import { NO_FILTERS, type Filters, type Item, type View } from './types';

export function InboxPanel({ itemId, onOpenItem, onClose, docked, onBadge }: {
  itemId: string | null; onOpenItem: (id: string | null) => void; onClose: () => void; docked: boolean; onBadge: (n: number) => void;
}) {
  const { state } = useAuth();
  const authed = !!state.authenticated && !state.reenrol;
  const [view, setView] = useState<View>('wip');
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const { data, error, reload } = useInboxList(authed && state.inbox, view, filters);
  const [flash, setFlash] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<{ ids: string[]; suggestions: string[] } | null>(null);
  const [detailKey, setDetailKey] = useState(0);
  const ref = useRef<HTMLElement>(null);
  // eslint-disable-next-line react-hooks/purity -- relative times ("2 h ago") refresh with each poll render
  const now = Date.now();

  useEffect(() => { ref.current?.focus(); }, []);
  useEffect(() => { if (data) onBadge(data.badge.count); }, [data, onBadge]);

  const changed = () => { reload(); setDetailKey((k) => k + 1); };
  const guard = async (fn: () => Promise<unknown>) => {
    setFlash(null);
    try { await fn(); } catch (e) {
      setFlash(e instanceof ApiError ? (e.code === 'stale_version' ? 'Someone changed this item; the list is refreshed.' : e.message) : 'Request failed.');
    }
    changed();
  };
  const post = (it: Item, action: string, body: Record<string, unknown> = {}) => api('POST', itemPath(it.id, action), { version: it.version, ...body });

  const act: CardActions = useMemo(() => ({
    open: (id) => onOpenItem(id),
    complete: (it, expectedOpen) => guard(async () => {
      // Re-read the count right before completing; refuse if it changed under us.
      const fresh = await api<{ item: Item; micros: Item[] }>('GET', itemPath(it.id));
      const open = fresh.micros.filter((m) => m.state === 'wip').length;
      if (open !== expectedOpen) throw new ApiError(409, 'stale_version', `The number of open micros changed to ${open}; check again.`);
      await api('POST', itemPath(it.id, 'complete'), { version: fresh.item.version, ...(open ? { cascade: { openMicros: open } } : {}) });
    }),
    reopen: (it) => guard(() => post(it, 'reopen')),
    assign: (it, to) => guard(() => post(it, 'assign', { assignee: to })),
    priority: (it, p) => guard(() => post(it, 'priority', { priority: p })),
    seen: (it) => guard(() => api('POST', itemPath(it.id, 'seen'), {})),
    snooze: (it, days) => guard(() => api('POST', itemPath(it.id, 'snooze'), { days })),
    sendBack: (it) => guard(() => post(it, 'unflag')),
  }), [onOpenItem]); // eslint-disable-line react-hooks/exhaustive-deps

  const doSearch = (e: FormEvent) => {
    e.preventDefault();
    if (!query.trim()) { setHits(null); return; }
    api<{ ids: string[]; suggestions: string[] }>('GET', `/api/inbox/search?q=${encodeURIComponent(query)}`).then(setHits).catch(() => setHits({ ids: [], suggestions: [] }));
  };

  const agents = data?.agents ?? [];
  const projects = data?.projects ?? [];
  const items = data?.items ?? [];
  const shown = hits ? items.filter((m) => hits.ids.includes(m.id) || m.micros.some((x) => hits.ids.includes(x.id))) : items;

  return (
    <section id="inbox-panel" ref={ref} tabIndex={-1} className={`ib-panel${docked ? ' ib-docked-panel' : ''}`} role="dialog" aria-modal="false" aria-labelledby="ib-panel-title"
      onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); if (itemId) onOpenItem(null); else onClose(); } }}>
      <div className="ib-h2">
        <h2 id="ib-panel-title">Inbox</h2>
        <div className="ib-h2-actions">
          {authed && state.inbox && <button type="button" className="ib-icon" aria-label="New goal" title="New goal" onClick={() => { setCreating(!creating); onOpenItem(null); }}><Plus size={20} /></button>}
          {authed && <Menu className="ib-icon" chevron={false} ariaLabel="Account" label={<LogOut size={18} aria-hidden="true" />}
            options={[{ value: 'this', label: 'Log out' }, { value: 'all', label: 'Log out everywhere' }]}
            onPick={(v) => void api('POST', v === 'all' ? '/api/auth/logout-all' : '/api/auth/logout', {}).finally(() => void refreshAuth())} />}
          <button type="button" className="ib-icon ib-close" aria-label="Close inbox" onClick={onClose}><X size={20} /></button>
        </div>
      </div>

      {!authed ? <LoginFlow onDone={changed} /> : !state.inbox ? (
        <p className="ib-note">The inbox is turned off on this server. Run <code>inbox enable</code> to turn it on.</p>
      ) : itemId ? (
        <Detail id={itemId} now={now} agents={agents} act={act} reloadKey={detailKey} onChanged={reload} onBack={() => onOpenItem(null)} />
      ) : (
        <>
          <div className="ib-toggle" role="tablist" aria-label="View">
            {(['wip', 'complete', 'all'] as View[]).map((v) => (
              <button key={v} type="button" role="tab" aria-selected={view === v} className={view === v ? 'ib-on' : ''} onClick={() => setView(v)}>{v}</button>
            ))}
          </div>
          <div className="ib-filters" role="group" aria-label="Filters">
            <Menu className="ib-chipf" label={`Assignee: ${filters.assignee || 'any'}`} ariaLabel="Filter by assignee"
              options={[{ value: '', label: 'any' }, { value: 'unassigned', label: 'unassigned' }, ...agents.map((a) => ({ value: a, label: a }))].map((o) => ({ ...o, selected: filters.assignee === o.value }))}
              onPick={(v) => setFilters({ ...filters, assignee: v })} />
            <Menu className="ib-chipf" label={`Priority: ${filters.priority ? 'P' + filters.priority : 'all'}`} ariaLabel="Filter by priority"
              options={[{ value: '', label: 'all' }, ...[0, 1, 2, 3].map((p) => ({ value: String(p), label: `P${p}` }))].map((o) => ({ ...o, selected: filters.priority === o.value }))}
              onPick={(v) => setFilters({ ...filters, priority: v })} />
            <Menu className="ib-chipf" label={filters.project ? `Project: ${filters.project === 'none' ? 'none' : filters.project}` : 'Project'} ariaLabel="Filter by project"
              options={[{ value: '', label: 'any' }, { value: 'none', label: 'no project' }, ...projects.map((p) => ({ value: p, label: p }))].map((o) => ({ ...o, selected: filters.project === o.value }))}
              onPick={(v) => setFilters({ ...filters, project: v })} />
            <button type="button" className={`ib-chipf${filters.ready ? ' ib-chip-on' : ''}`} aria-pressed={filters.ready} onClick={() => setFilters({ ...filters, ready: !filters.ready })}>Ready for review</button>
            <button type="button" className={`ib-chipf${searching ? ' ib-chip-on' : ''}`} aria-pressed={searching} aria-label="Search the inbox" onClick={() => { setSearching(!searching); setHits(null); setQuery(''); }}><Search size={14} aria-hidden="true" /> Search</button>
          </div>
          {searching && (
            <form className="ib-row-form ib-search" onSubmit={doSearch} role="search">
              <input aria-label="Search by ID, title, description, note or link" placeholder="ID or words" value={query} onChange={(e) => setQuery(e.target.value)} autoFocus />
              <button className="ib-btn">Find</button>
            </form>
          )}
          {hits && hits.ids.length === 0 && (
            <p className="ib-note">Nothing found{hits.suggestions.length ? '. Did you mean: ' : '.'}
              {hits.suggestions.map((s) => <button key={s} type="button" className="ib-linkbtn" onClick={() => onOpenItem(s)}>{s}</button>)}</p>
          )}
          {hits && hits.ids.length > 0 && view !== 'all' && <p className="ib-note">Showing matches in "{view}". Switch to "all" to see every match.</p>}
          {creating && <NewMacro projects={projects} onDone={(id) => { setCreating(false); changed(); if (id) setFlash(`Created ${id}`); }} />}
          {flash && <p className="ib-flash" role="status">{flash}</p>}
          {error && !data && <p className="ib-error" role="alert">Could not load the inbox: {error}</p>}
          {!data && !error && <div aria-busy="true" aria-label="Loading">{[0, 1, 2].map((i) => <div key={i} className="ib-skel" />)}</div>}
          {data && shown.length === 0 && !hits && <p className="ib-empty">{view === 'complete' ? 'Nothing completed yet.' : view === 'all' ? 'No items yet.' : 'Nothing in progress. New goals show up here.'}</p>}
          <div className="ib-list-wrap">
            {shown.map((m) => <MacroCard key={m.id} m={m} now={now} agents={agents} act={act} showState={view === 'all'} compact={false} />)}
          </div>
        </>
      )}
    </section>
  );
}

function NewMacro({ projects, onDone }: { projects: string[]; onDone: (id: string | null) => void }) {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [priority, setPriority] = useState(2);
  const [due, setDue] = useState('');
  const [project, setProject] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setErr(null);
    api<{ item: Item }>('POST', '/api/inbox/items', {
      title, description, priority, ...(due ? { due_at: localToIso(due) } : {}), ...(project.trim() ? { project: project.trim() } : {}),
    }).then((r) => onDone(r.item.id)).catch((x) => setErr(x instanceof ApiError ? x.message : 'Could not create the goal.'));
  };
  return (
    <form className="ib-macro ib-form" onSubmit={submit} aria-label="New goal">
      <label className="ib-field"><span>Goal</span><input value={title} maxLength={200} required onChange={(e) => setTitle(e.target.value)} autoFocus /></label>
      <label className="ib-field"><span>Description (optional)</span><textarea rows={3} value={description} onChange={(e) => setDescription(e.target.value)} /></label>
      <div className="ib-actions">
        <label className="ib-inline-field"><span>Priority</span>
          <select value={priority} onChange={(e) => setPriority(Number(e.target.value))}>{[0, 1, 2, 3].map((p) => <option key={p} value={p}>P{p}</option>)}</select></label>
        <label className="ib-inline-field"><span>Due</span><input type="datetime-local" value={due} onChange={(e) => setDue(e.target.value)} /></label>
        <label className="ib-inline-field"><span>Project</span><input list="ib-projects" value={project} maxLength={64} onChange={(e) => setProject(e.target.value)} />
          <datalist id="ib-projects">{projects.map((p) => <option key={p} value={p} />)}</datalist></label>
      </div>
      <p className="ib-note">Goals you create are already seen, so they do not raise the badge.</p>
      {err && <p className="ib-error" role="alert">{err}</p>}
      <div className="ib-actions"><button className="ib-btn ib-primary">Create goal</button><button type="button" className="ib-btn" onClick={() => onDone(null)}>Cancel</button></div>
    </form>
  );
}
