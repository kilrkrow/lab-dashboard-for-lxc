/**
 * Owner credentials and sessions. One JSON file under INBOX_DATA_DIR, mode 0600, written
 * atomically (temp file + rename). Holds only hashes, the TOTP secret, and session hashes.
 * It is never part of a snapshot of inbox.db or an export.
 */
import { createHash, randomBytes, randomInt, scryptSync, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { newSecret, otpauthUrl, verifyTotp } from './totp.js';

export const IDLE_MS = 12 * 3600_000;
export const ABSOLUTE_MS = 7 * 86_400_000;
export const LOCK_MS = 15 * 60_000;
export const MAX_FAILS = 5;
export const ENROL_TTL_MS = 10 * 60_000;
export const RECOVERY_CODES = 8;
export const MIN_PASSCODE = 10;

interface Scrypt { salt: string; hash: string; N: number; r: number; p: number }
interface Session { idHash: string; csrf: string; created: number; last: number; reenrol: boolean }
interface Pending { idHash: string; secret: string; created: number; forSession: string | null }

export interface AuthState {
  v: 1;
  passcode: Scrypt | null;
  totp: { secret: string; lastStep: number } | null;
  pending: Pending | null;
  recovery: Array<{ hash: string; used: number | null }>;
  sessions: Session[];
  lock: { fails: number[]; until: number | null };
}

const empty = (): AuthState => ({ v: 1, passcode: null, totp: null, pending: null, recovery: [], sessions: [], lock: { fails: [], until: null } });
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const token = () => randomBytes(32).toString('base64url');

export class AuthError extends Error {
  constructor(readonly code: 'invalid_credentials' | 'code_required' | 'locked' | 'not_enrolled' | 'no_passcode' | 'enrol_expired' | 'unauthenticated' | 'reenrol_required' | 'invalid_input', message: string, readonly until?: number) {
    super(message);
  }
}

export function hashPasscode(passcode: string, N = 1 << 15): Scrypt {
  const salt = randomBytes(16);
  const hash = scryptSync(passcode, salt, 32, { N, r: 8, p: 1, maxmem: 128 * 1024 * 1024 });
  return { salt: salt.toString('base64'), hash: hash.toString('base64'), N, r: 8, p: 1 };
}

function checkPasscode(s: Scrypt | null, passcode: unknown): boolean {
  if (!s || typeof passcode !== 'string' || passcode.length > 1024) return false;
  const got = scryptSync(passcode, Buffer.from(s.salt, 'base64'), 32, { N: s.N, r: s.r, p: s.p, maxmem: 128 * 1024 * 1024 });
  return timingSafeEqual(got, Buffer.from(s.hash, 'base64'));
}

const RC_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
function recoveryCode(): string {
  let s = '';
  for (let i = 0; i < 12; i++) s += RC_ALPHABET[randomInt(RC_ALPHABET.length)];
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8)}`;
}
const normRc = (c: string) => c.trim().toLowerCase().replace(/[^a-z0-9]/g, '');

export interface EnrolTicket { id: string; secret: string; otpauth: string }
export interface Issued { sessionToken: string; csrf: string; reenrol: boolean }

export class AuthStore {
  readonly file: string;
  constructor(dataDir: string, readonly now: () => number = Date.now, readonly issuer = 'Haven Lab Inbox', readonly account = 'owner') {
    this.file = path.join(dataDir, 'auth.json');
  }

  read(): AuthState {
    try { return { ...empty(), ...JSON.parse(fs.readFileSync(this.file, 'utf8')) as AuthState }; }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return empty(); throw e; }
  }

  private write(s: AuthState): void {
    const tmp = `${this.file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(s), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    fs.chmodSync(this.file, 0o600);
  }

  private mutate<T>(fn: (s: AuthState) => T): T {
    const s = this.read();
    const out = fn(s);
    this.write(s);
    return out;
  }

  // ─── owner CLI ──────────────────────────────────────────────────────────────
  setPasscode(passcode: string): void {
    if (typeof passcode !== 'string' || passcode.length < MIN_PASSCODE) throw new AuthError('invalid_input', `passcode must be at least ${MIN_PASSCODE} characters`);
    const h = hashPasscode(passcode);
    this.mutate((s) => { s.passcode = h; s.sessions = []; s.pending = null; });
  }
  resetTotp(): void { this.mutate((s) => { s.totp = null; s.recovery = []; s.pending = null; s.sessions = []; }); }
  revokeSessions(): number { return this.mutate((s) => { const n = s.sessions.length; s.sessions = []; return n; }); }

  status() {
    const s = this.read();
    const now = this.now();
    return {
      passcodeSet: !!s.passcode,
      enrolled: !!s.totp,
      recoveryLeft: s.recovery.filter((r) => r.used === null).length,
      sessions: s.sessions.filter((x) => this.alive(x, now)).length,
      lockedUntil: s.lock.until && s.lock.until > now ? s.lock.until : null,
    };
  }

  // ─── lockout ────────────────────────────────────────────────────────────────
  private assertNotLocked(s: AuthState): void {
    const now = this.now();
    if (s.lock.until !== null && now < s.lock.until) throw new AuthError('locked', 'too many attempts; try again later', s.lock.until);
    if (s.lock.until !== null && now >= s.lock.until) { s.lock.until = null; s.lock.fails = []; }
  }
  private fail(s: AuthState): never {
    const now = this.now();
    s.lock.fails = [...s.lock.fails.filter((t) => now - t < LOCK_MS), now];
    if (s.lock.fails.length >= MAX_FAILS) { s.lock.until = now + LOCK_MS; s.lock.fails = []; }
    this.write(s);
    if (s.lock.until) throw new AuthError('locked', 'too many attempts; try again later', s.lock.until);
    throw new AuthError('invalid_credentials', 'passcode or code is not correct');
  }

  private issue(s: AuthState, reenrol: boolean): Issued {
    const t = token(), csrf = token(), now = this.now();
    s.sessions = s.sessions.filter((x) => this.alive(x, now));
    s.sessions.push({ idHash: sha(t), csrf, created: now, last: now, reenrol });
    s.lock.fails = [];
    return { sessionToken: t, csrf, reenrol };
  }

  private newTicket(s: AuthState, forSession: string | null): EnrolTicket {
    const id = token(), secret = newSecret();
    s.pending = { idHash: sha(id), secret, created: this.now(), forSession };
    return { id, secret, otpauth: otpauthUrl(secret, this.issuer, this.account) };
  }

  /**
   * Passcode + TOTP, or passcode + recovery code. Before enrolment, the passcode alone
   * returns an enrolment ticket and NO session.
   */
  login(input: { passcode?: unknown; code?: unknown; recovery?: unknown }): { session?: Issued; enrol?: EnrolTicket } {
    const s = this.read();
    this.assertNotLocked(s);
    if (!s.passcode) throw new AuthError('no_passcode', 'no passcode set; run "inbox set-passcode" on the server');
    const hasCode = typeof input.code === 'string' && input.code !== '';
    const hasRc = typeof input.recovery === 'string' && input.recovery !== '';
    if (s.totp && !hasCode && !hasRc) throw new AuthError('code_required', 'enter the 6-digit code or a recovery code');
    if (!checkPasscode(s.passcode, input.passcode)) this.fail(s);
    if (!s.totp) {
      const enrol = this.newTicket(s, null);
      this.write(s);
      return { enrol };
    }
    if (hasCode) {
      const step = verifyTotp(s.totp.secret, input.code, this.now(), s.totp.lastStep);
      if (step === null) this.fail(s);
      s.totp.lastStep = step;
      const session = this.issue(s, false);
      this.write(s);
      return { session };
    }
    const want = sha(normRc(input.recovery as string));
    const rc = s.recovery.find((r) => r.used === null && timingSafeEqual(Buffer.from(r.hash), Buffer.from(want)));
    if (!rc) this.fail(s);
    rc.used = this.now();
    const session = this.issue(s, true);
    this.write(s);
    return { session };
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
  confirmEnrol(ticketId: unknown, code: unknown, sessionToken?: string): { session: Issued; recoveryCodes: string[] } {
    const s = this.read();
    this.assertNotLocked(s);
    const p = s.pending;
    if (!p || typeof ticketId !== 'string' || sha(ticketId) !== p.idHash || this.now() - p.created > ENROL_TTL_MS) {
      throw new AuthError('enrol_expired', 'enrolment expired; log in again');
    }
    if (p.forSession !== null && (!sessionToken || sha(sessionToken) !== p.forSession)) {
      throw new AuthError('unauthenticated', 'enrolment belongs to another session');
    }
    if (p.forSession === null && s.totp) throw new AuthError('enrol_expired', 'already enrolled; log in');
    const step = verifyTotp(p.secret, code, this.now());
    if (step === null) this.fail(s);
    s.totp = { secret: p.secret, lastStep: step };
    s.pending = null;
    const codes = Array.from({ length: RECOVERY_CODES }, recoveryCode);
    s.recovery = codes.map((c) => ({ hash: sha(normRc(c)), used: null }));
    // A (re-)enrolment ends every other session.
    s.sessions = [];
    const session = this.issue(s, false);
    this.write(s);
    return { session, recoveryCodes: codes };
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
    const s = this.read();
    const sess = this.find(s, t);
    if (!sess) return null;
    const now = this.now();
    if (now - sess.last > 60_000) { sess.last = now; this.write(s); }
    return { csrf: sess.csrf, reenrol: sess.reenrol };
  }

  logout(t: string | undefined): void {
    if (!t) return;
    const h = sha(t);
    this.mutate((s) => { s.sessions = s.sessions.filter((x) => x.idHash !== h); });
  }
}
