// Owner API client. Same-origin only; the CSRF token comes from /api/auth/state and is sent
// in a custom header on every state-changing call.
import { useSyncExternalStore } from 'react';
import type { AuthState } from './types';

export class ApiError extends Error {
  readonly status: number; readonly code: string; readonly details?: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message); this.status = status; this.code = code; this.details = details;
  }
}

let auth: AuthState = { available: false, inbox: false };
let loaded = false;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

export function useAuth(): { state: AuthState; loaded: boolean } {
  const state = useSyncExternalStore((l) => { listeners.add(l); return () => listeners.delete(l); }, () => auth);
  return { state, loaded };
}

export async function refreshAuth(): Promise<AuthState> {
  try {
    const r = await fetch('/api/auth/state', { credentials: 'same-origin', cache: 'no-store' });
    auth = r.ok ? await r.json() as AuthState : { available: false, inbox: false };
  } catch {
    auth = { available: false, inbox: false };
  }
  loaded = true;
  emit();
  return auth;
}

export function csrfHeader(): Record<string, string> {
  return auth.csrf ? { 'x-inbox-csrf': auth.csrf } : {};
}

export async function api<T>(method: 'GET' | 'POST', path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const headers: Record<string, string> = method === 'POST' ? { 'content-type': 'application/json', ...csrfHeader() } : {};
  const r = await fetch(path, {
    method, headers, signal, credentials: 'same-origin', cache: 'no-store',
    body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
  });
  let j: unknown = null;
  try { j = await r.json(); } catch { /* empty */ }
  if (!r.ok) {
    const e = (j as { error?: { code: string; message: string; details?: unknown } } | null)?.error;
    if (r.status === 401 || e?.code === 'reenrol_required') void refreshAuth();
    throw new ApiError(r.status, e?.code ?? 'http_' + r.status, e?.message ?? `Request failed (${r.status})`, e?.details);
  }
  // Login and enrolment responses carry a fresh CSRF token.
  const csrf = (j as { csrf?: unknown } | null)?.csrf;
  if (typeof csrf === 'string') { auth = { ...auth, csrf, authenticated: true }; emit(); }
  return j as T;
}

export const itemPath = (id: string, action?: string) =>
  `/api/inbox/items/${encodeURIComponent(id)}${action ? '/' + action : ''}`;
