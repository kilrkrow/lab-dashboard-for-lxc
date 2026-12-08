/**
 * Owner credentials and sessions. One JSON file under INBOX_DATA_DIR, mode 0600, written
 * atomically (temp file + rename) under a lock file, so a CLI command and the server cannot
 * lose each other's updates. Holds only hashes, the TOTP secret, and session hashes.
 * It is never part of a snapshot of inbox.db or an export.
 */
import { createHash, randomBytes, randomInt, scrypt, scryptSync, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { newSecret, otpauthUrl, verifyTotp } from './totp.js';

export const IDLE_MS = 12 * 3600_000;
export const ABSOLUTE_MS = 7 * 86_400_000;
export const LOCK_MS = 15 * 60_000;
/** Wrong attempts from ONE client within LOCK_MS before that client is locked for LOCK_MS. */
export const MAX_FAILS = 5;
/**
 * Wrong attempts from ALL clients within LOCK_MS before global slow mode: then every attempt
 * must wait GLOBAL_GAP_MS after the last failure. Nobody is locked out; guessing is throttled.
 */
export const GLOBAL_MAX_FAILS = 50;
export const GLOBAL_GAP_MS = 3_000;
/** Clients that logged in successfully within this window skip the global gap (not the per-client limit). */
export const KNOWN_MS = 30 * 86_400_000;
const MAX_KNOWN = 50;
export const ENROL_TTL_MS = 10 * 60_000;
export const SETUP_TTL_MS = 24 * 3600_000;
export const RECOVERY_CODES = 8;
export const MIN_PASSCODE = 10;
const MAX_CLIENTS = 1000;
const SCRYPT_MAXMEM = 128 * 1024 * 1024;
const RC_N = 1 << 12;

interface Scrypt { salt: string; hash: string; N: number; r: number; p: number }
interface Session { idHash: string; csrf: string; created: number; last: number; reenrol: boolean }
interface Pending { idHash: string; secret: string; created: number; forSession: string | null }
/** `hash` alone = legacy unsalted SHA-256 (still accepted); new codes carry salt + scrypt hash. */
interface Recovery { hash: string; salt?: string; used: number | null }
interface ClientLock { fails: number[]; until: number | null }

export interface AuthState {
  v: 1;
  passcode: Scrypt | null;
  /** One-time code printed by set-passcode / reset-totp; required for the first enrolment. */
  setup: { hash: string; created: number } | null;
  totp: { secret: string; lastStep: number } | null;
  pending: Pending | null;
  recovery: Recovery[];
  sessions: Session[];
  lock: { clients: Record<string, ClientLock>; global: number[] };
  /** client key -> last successful login, so a flood from new addresses cannot throttle the owner. */
  known: Record<string, number>;
}

const empty = (): AuthState => ({ v: 1, passcode: null, setup: null, totp: null, pending: null, recovery: [], sessions: [], lock: { clients: {}, global: [] }, known: {} });
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const token = () => randomBytes(32).toString('base64url');

/** Constant-time string compare (lengths may differ). */
export function safeEqual(a: unknown, b: unknown): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = createHash('sha256').update(a).digest(), y = createHash('sha256').update(b).digest();
  return timingSafeEqual(x, y) && a.length === b.length;
}

export class AuthError extends Error {
  persist = false;
  constructor(readonly code: 'invalid_credentials' | 'code_required' | 'setup_required' | 'locked' | 'not_enrolled' | 'no_passcode' | 'enrol_expired' | 'unauthenticated' | 'reenrol_required' | 'invalid_input' | 'busy', message: string, readonly until?: number) {
    super(message);
  }
}

export function hashPasscode(passcode: string, N = 1 << 15): Scrypt {
  const salt = randomBytes(16);
  const hash = scryptSync(passcode, salt, 32, { N, r: 8, p: 1, maxmem: SCRYPT_MAXMEM });
  return { salt: salt.toString('base64'), hash: hash.toString('base64'), N, r: 8, p: 1 };
}

/** Async scrypt so an unauthenticated login attempt does not block the event loop. */
async function checkPasscode(s: Scrypt | null, passcode: unknown): Promise<boolean> {
  if (!s || typeof passcode !== 'string' || passcode.length > 1024) return false;
  const got = await new Promise<Buffer>((resolve, reject) => scrypt(passcode, Buffer.from(s.salt, 'base64'), 32, { N: s.N, r: s.r, p: s.p, maxmem: SCRYPT_MAXMEM }, (e, k) => (e ? reject(e) : resolve(k))));
  return timingSafeEqual(got, Buffer.from(s.hash, 'base64'));
}

const RC_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
function randomCode(len: number): string {
  let s = '';
  for (let i = 0; i < len; i++) s += RC_ALPHABET[randomInt(RC_ALPHABET.length)];
  return s;
}
const recoveryCode = () => { const s = randomCode(12); return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8)}`; };
const normRc = (c: string) => c.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
const rcHash = (code: string, salt: Buffer) => scryptSync(normRc(code), salt, 32, { N: RC_N, r: 8, p: 1, maxmem: SCRYPT_MAXMEM }).toString('base64');
function hashRecovery(code: string): Recovery {
  const salt = randomBytes(16);
  return { salt: salt.toString('base64'), hash: rcHash(code, salt), used: null };
}
function recoveryMatches(r: Recovery, code: string): boolean {
  if (r.salt) return safeEqual(rcHash(code, Buffer.from(r.salt, 'base64')), r.hash);
  return safeEqual(sha(normRc(code)), r.hash); // legacy unsalted entry
}

export interface EnrolTicket { id: string; secret: string; otpauth: string }
export interface Issued { sessionToken: string; csrf: string; reenrol: boolean }

/** Normalises a stored state from older versions (global lock, unsalted recovery codes). */
function normalise(raw: Partial<AuthState> & { lock?: unknown }): AuthState {
  const s = { ...empty(), ...raw } as AuthState;
  const lk = raw.lock as { clients?: unknown; global?: unknown } | undefined;
  s.lock = lk && typeof lk.clients === 'object' && lk.clients !== null && Array.isArray(lk.global)
    ? { clients: lk.clients as Record<string, ClientLock>, global: lk.global as number[] }
    : { clients: {}, global: [] };
  if (typeof s.known !== 'object' || s.known === null) s.known = {};
  return s;
}

export class AuthStore {
  readonly file: string;
  constructor(dataDir: string, readonly now: () => number = Date.now, readonly issuer = 'Haven Lab Inbox', readonly account = 'owner') {
    this.file = path.join(dataDir, 'auth.json');
  }

  read(): AuthState {
    try { return normalise(JSON.parse(fs.readFileSync(this.file, 'utf8'))); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return empty(); throw e; }
  }

  private write(s: AuthState): void {
    const tmp = `${this.file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(s), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    fs.chmodSync(this.file, 0o600);
  }

  /** Exclusive lock file around read-modify-write (wall clock, not the injectable clock). */
  private withLock<T>(fn: () => T): T {
    const lock = `${this.file}.lock`;
    const start = Date.now();
    const sleep = new Int32Array(new SharedArrayBuffer(4));
    for (;;) {
      try { fs.closeSync(fs.openSync(lock, 'wx', 0o600)); break; } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        try { if (Date.now() - fs.statSync(lock).mtimeMs > 10_000) { fs.rmSync(lock, { force: true }); continue; } } catch { continue; }
        if (Date.now() - start > 3_000) throw new AuthError('busy', 'credential store is busy; try again');
        Atomics.wait(sleep, 0, 0, 15);
      }
    }
    try { return fn(); } finally { fs.rmSync(lock, { force: true }); }
  }

  /** Locked read-modify-write. An AuthError marked `persist` (a counted failure) is still saved. */
  private mutate<T>(fn: (s: AuthState) => T): T {
    return this.withLock(() => {
      const s = this.read();
      try {
        const out = fn(s);
        this.write(s);
        return out;
      } catch (e) {
        if (e instanceof AuthError && e.persist) this.write(s);
        throw e;
      }
    });
  }

  // ─── owner CLI ──────────────────────────────────────────────────────────────
  /** Sets the passcode and returns a new one-time setup code if not enrolled yet. */
  setPasscode(passcode: string): string | null {
    if (typeof passcode !== 'string' || passcode.length < MIN_PASSCODE) throw new AuthError('invalid_input', `passcode must be at least ${MIN_PASSCODE} characters`);
    const h = hashPasscode(passcode);
    return this.mutate((s) => {
      s.passcode = h; s.sessions = []; s.pending = null;
      return s.totp ? null : this.newSetup(s);
    });
  }
  /** Drops the authenticator and returns the setup code needed to enrol again. */
  resetTotp(): string {
    return this.mutate((s) => { s.totp = null; s.recovery = []; s.pending = null; s.sessions = []; return this.newSetup(s); });
  }
  revokeSessions(): number { return this.mutate((s) => { const n = s.sessions.length; s.sessions = []; return n; }); }
  unlock(): void { this.mutate((s) => { s.lock = { clients: {}, global: [] }; }); }

  private newSetup(s: AuthState): string {
    const code = randomCode(10);
    s.setup = { hash: sha(normRc(code)), created: this.now() };
    return `${code.slice(0, 5)}-${code.slice(5)}`;
  }

  status() {
    const s = this.read();
    const now = this.now();
    const locked = Object.values(s.lock.clients).filter((c) => c.until !== null && c.until > now).length;
    return {
      passcodeSet: !!s.passcode,
      enrolled: !!s.totp,
      setupPending: !s.totp && !!s.setup && now - s.setup.created <= SETUP_TTL_MS,
      recoveryLeft: s.recovery.filter((r) => r.used === null).length,
      sessions: s.sessions.filter((x) => this.alive(x, now)).length,
      lockedClients: locked,
      slowMode: s.lock.global.filter((t) => now - t < LOCK_MS).length >= GLOBAL_MAX_FAILS,
    };
  }

  // ─── lockout: per client, plus a global throttle that never locks anyone out ─
  private assertNotLocked(s: AuthState, client: string): void {
    const now = this.now();
    const c = s.lock.clients[client];
    if (c && c.until !== null && now < c.until) throw new AuthError('locked', 'too many attempts; try again later', c.until);
    const recent = s.lock.global.filter((t) => now - t < LOCK_MS);
    const known = s.known[client] !== undefined && now - s.known[client] < KNOWN_MS;
    if (!known && recent.length >= GLOBAL_MAX_FAILS) {
      const next = Math.max(...recent) + GLOBAL_GAP_MS;
      if (now < next) throw new AuthError('locked', 'too many attempts; try again in a few seconds', next);
    }
  }
  /** Records a wrong attempt for this client and throws (the failure is persisted by mutate). */
  private fail(s: AuthState, client: string): never {
    const now = this.now();
    const c = s.lock.clients[client] ?? { fails: [], until: null };
    if (c.until !== null && now >= c.until) { c.until = null; c.fails = []; }
    c.fails = [...c.fails.filter((t) => now - t < LOCK_MS), now];
    if (c.fails.length >= MAX_FAILS) { c.until = now + LOCK_MS; c.fails = []; }
    s.lock.clients[client] = c;
    s.lock.global = [...s.lock.global.filter((t) => now - t < LOCK_MS), now];
    this.pruneLocks(s, now);
    const e = c.until ? new AuthError('locked', 'too many attempts; try again later', c.until) : new AuthError('invalid_credentials', 'passcode or code is not correct');
    e.persist = true;
    throw e;
  }
  private pruneLocks(s: AuthState, now: number): void {
    const keys = Object.keys(s.lock.clients);
    for (const k of keys) {
      const c = s.lock.clients[k];
      if ((c.until === null || c.until <= now) && c.fails.every((t) => now - t >= LOCK_MS)) delete s.lock.clients[k];
    }
    const left = Object.entries(s.lock.clients);
    if (left.length > MAX_CLIENTS) {
      left.sort((a, b) => Math.max(0, ...a[1].fails, a[1].until ?? 0) - Math.max(0, ...b[1].fails, b[1].until ?? 0));
      for (const [k] of left.slice(0, left.length - MAX_CLIENTS)) delete s.lock.clients[k];
    }
  }

  private issue(s: AuthState, reenrol: boolean, client: string): Issued {
    const t = token(), csrf = token(), now = this.now();
    s.sessions = s.sessions.filter((x) => this.alive(x, now));
    s.sessions.push({ idHash: sha(t), csrf, created: now, last: now, reenrol });
    delete s.lock.clients[client];
    s.known[client] = now;
    const known = Object.entries(s.known).filter(([, at]) => now - at < KNOWN_MS).sort((a, b) => b[1] - a[1]).slice(0, MAX_KNOWN);
    s.known = Object.fromEntries(known);
    return { sessionToken: t, csrf, reenrol };
  }

  private newTicket(s: AuthState, forSession: string | null): EnrolTicket {
    const id = token(), secret = newSecret();
    s.pending = { idHash: sha(id), secret, created: this.now(), forSession };
    return { id, secret, otpauth: otpauthUrl(secret, this.issuer, this.account) };
  }

  /**
   * Passcode + TOTP, or passcode + recovery code. Before enrolment, the passcode plus the
   * one-time setup code from the CLI returns an enrolment ticket and NO session.
   */
  async login(input: { passcode?: unknown; code?: unknown; recovery?: unknown; setup?: unknown }, client = 'local'): Promise<{ session?: Issued; enrol?: EnrolTicket }> {
    const pre = this.read();
    this.assertNotLocked(pre, client);
    if (!pre.passcode) throw new AuthError('no_passcode', 'no passcode set; run "inbox set-passcode" on the server');
    const nonEmpty = (v: unknown) => typeof v === 'string' && v !== '';
    const hasCode = nonEmpty(input.code), hasRc = nonEmpty(input.recovery), hasSetup = nonEmpty(input.setup);
    if (pre.totp && !hasCode && !hasRc) throw new AuthError('code_required', 'enter the 6-digit code or a recovery code');
    if (!pre.totp && !hasSetup) throw new AuthError('setup_required', 'first login: enter the setup code printed by "inbox set-passcode"');
    const passOk = await checkPasscode(pre.passcode, input.passcode);
    return this.mutate((s) => {
      this.assertNotLocked(s, client);
      // The passcode may have changed while scrypt ran: only accept a check of the current hash.
      if (!passOk || !s.passcode || s.passcode.hash !== pre.passcode!.hash) this.fail(s, client);
      if (!s.totp) {
        if (!s.setup || this.now() - s.setup.created > SETUP_TTL_MS || !safeEqual(sha(normRc(String(input.setup ?? ''))), s.setup.hash)) this.fail(s, client);
        return { enrol: this.newTicket(s, null) };
      }
      if (hasCode) {
        const step = verifyTotp(s.totp.secret, input.code, this.now(), s.totp.lastStep);
        if (step === null) this.fail(s, client);
        s.totp.lastStep = step;
        return { session: this.issue(s, false, client) };
      }
      const rc = s.recovery.find((r) => r.used === null && recoveryMatches(r, String(input.recovery)));
      if (!rc) this.fail(s, client);
      rc.used = this.now();
      return { session: this.issue(s, true, client) };
    });
  }

  /** Re-enrolment after a recovery-code login: only the re-enrol session may start it. */
  startReenrol(sessionToken: string): EnrolTicket {
    return this.mutate((s) => {
      const sess = this.find(s, sessionToken);
      if (!sess) throw new AuthError('unauthenticated', 'log in first');
      if (!sess.reenrol) throw new AuthError('invalid_input', 'this session does not need re-enrolment');
      return this.newTicket(s, sess.idHash);
    });
  }

  /** Confirms an enrolment ticket with a code from the new secret. Issues the session. */
  confirmEnrol(ticketId: unknown, code: unknown, sessionToken?: string, client = 'local'): { session: Issued; recoveryCodes: string[] } {
    const codes = Array.from({ length: RECOVERY_CODES }, recoveryCode);
    const hashed = codes.map(hashRecovery);
    return this.mutate((s) => {
      this.assertNotLocked(s, client);
      const p = s.pending;
      if (!p || typeof ticketId !== 'string' || !safeEqual(sha(ticketId), p.idHash) || this.now() - p.created > ENROL_TTL_MS) {
        throw new AuthError('enrol_expired', 'enrolment expired; log in again');
      }
      if (p.forSession !== null && (!sessionToken || sha(sessionToken) !== p.forSession)) {
        throw new AuthError('unauthenticated', 'enrolment belongs to another session');
      }
      if (p.forSession === null && s.totp) throw new AuthError('enrol_expired', 'already enrolled; log in');
      const step = verifyTotp(p.secret, code, this.now());
      if (step === null) this.fail(s, client);
      s.totp = { secret: p.secret, lastStep: step };
      s.pending = null;
      s.setup = null;
      s.recovery = hashed;
      // A (re-)enrolment ends every other session.
      s.sessions = [];
      return { session: this.issue(s, false, client), recoveryCodes: codes };
    });
  }

  private alive(x: Session, now: number): boolean {
    return now - x.last < IDLE_MS && now - x.created < ABSOLUTE_MS;
  }
  private find(s: AuthState, t: string | undefined): Session | undefined {
    if (!t) return undefined;
    const h = sha(t);
    const now = this.now();
    return s.sessions.find((x) => x.idHash === h && this.alive(x, now));
  }

  /** Validates a session token and slides its idle timer. */
  touch(t: string | undefined): { csrf: string; reenrol: boolean } | null {
    if (!t) return null;
    const sess = this.find(this.read(), t);
    if (!sess) return null;
    const now = this.now();
    if (now - sess.last > 60_000) {
      try {
        this.mutate((s) => { const x = this.find(s, t); if (x) x.last = now; });
      } catch { /* busy: the slide is retried on the next request */ }
    }
    return { csrf: sess.csrf, reenrol: sess.reenrol };
  }

  logout(t: string | undefined): void {
    if (!t) return;
    const h = sha(t);
    this.mutate((s) => { s.sessions = s.sessions.filter((x) => x.idHash !== h); });
  }
}
