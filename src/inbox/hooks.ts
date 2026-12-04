import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api';
import type { Badge, Filters, ListResponse, View } from './types';

/** Polls every 30 s and on tab focus; aborts on unmount or when inputs change. */
function usePolled<T>(url: string | null, ms = 30_000): { data: T | null; error: string | null; reload: () => void } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  const last = useRef<string | null>(null);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- clear stale data when the URL changes or goes away
    if (!url) { setData(null); return; }
    if (last.current !== url) { setData(null); last.current = url; }
    const ac = new AbortController();
    api<T>('GET', url, undefined, ac.signal).then((d) => { setData(d); setError(null); })
      .catch((e: Error) => { if (!ac.signal.aborted) setError(e.message || 'Could not load the inbox.'); });
    return () => ac.abort();
  }, [url, tick]);
  useEffect(() => {
    if (!url) return;
    const id = setInterval(reload, ms);
    const onFocus = () => { if (document.visibilityState === 'visible') reload(); };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => { clearInterval(id); window.removeEventListener('focus', onFocus); document.removeEventListener('visibilitychange', onFocus); };
  }, [url, ms, reload]);
  return { data, error, reload };
}

export function useInboxList(enabled: boolean, view: View, f: Filters) {
  const q = new URLSearchParams({ view });
  if (f.assignee) q.set('assignee', f.assignee);
  if (f.priority) q.set('priority', f.priority);
  if (f.project) q.set('project', f.project);
  if (f.ready) q.set('ready', '1');
  return usePolled<ListResponse>(enabled ? `/api/inbox/items?${q}` : null);
}

export function useBadge(enabled: boolean) {
  return usePolled<Badge>(enabled ? '/api/inbox/badge' : null);
}

/** `#inbox` opens the panel; `#inbox/<exact id>` opens that item. Leaves `#health` alone. */
export function parseInboxHash(hash: string): { open: boolean; id: string | null } {
  if (hash === '#inbox' || hash === '#inbox/') return { open: true, id: null };
  if (hash.startsWith('#inbox/')) {
    let id = hash.slice('#inbox/'.length);
    try { id = decodeURIComponent(id); } catch { /* keep raw */ }
    return { open: true, id };
  }
  return { open: false, id: null };
}

export function useInboxRoute() {
  const [route, setRoute] = useState(() => parseInboxHash(window.location.hash));
  useEffect(() => {
    const on = () => setRoute(parseInboxHash(window.location.hash));
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  const go = useCallback((open: boolean, id: string | null = null) => {
    const next = open ? (id ? `#inbox/${encodeURIComponent(id)}` : '#inbox') : '';
    if (next) window.location.hash = next;
    else history.replaceState(null, '', window.location.pathname + window.location.search);
    setRoute({ open, id });
  }, []);
  return { ...route, go };
}

export function useMedia(query: string): boolean {
  const [m, setM] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const on = () => setM(mq.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, [query]);
  return m;
}
