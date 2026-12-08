// Display helpers. All shown text is ASCII; times are in the browser's time zone.
const DAY = 86_400_000;

export function dueLabel(dueAt: number, now: number): { text: string; overdue: boolean } {
  const d = new Date(dueAt);
  const hm = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false });
  const near = Math.abs(dueAt - now) < 6 * DAY;
  const when = near
    ? `${d.toLocaleDateString('en-US', { weekday: 'short' })} ${hm}`
    : `${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} ${hm}`;
  return dueAt < now ? { text: `Overdue - ${when}`, overdue: true } : { text: `Due ${when}`, overdue: false };
}

export const shortDate = (ms: number) => new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
export const badgeLabel = (n: number) => (n > 99 ? '99+' : String(n));
export const microSuffix = (id: string, parent: string) => id.slice(parent.length);

/** http(s) only; anything else renders as plain text. */
export function safeHref(url: string): string | null {
  try { const u = new URL(url); return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null; } catch { return null; }
}

export function linkLabel(l: { url: string; label: string }): string {
  if (l.label) return l.label;
  const m = l.url.match(/\/pull\/(\d+)/);
  return m ? `PR #${m[1]}` : l.url.replace(/^https?:\/\//, '').slice(0, 40);
}

/** Converts a datetime-local value (browser zone) to an ISO string with offset. */
export function localToIso(v: string): string {
  const d = new Date(v);
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const pad = (n: number) => String(Math.floor(Math.abs(n))).padStart(2, '0');
  return `${v.length === 16 ? v + ':00' : v}${sign}${pad(off / 60)}:${pad(off % 60)}`;
}

export function isoToLocal(ms: number): string {
  const d = new Date(ms - new Date(ms).getTimezoneOffset() * 60_000);
  return d.toISOString().slice(0, 16);
}
