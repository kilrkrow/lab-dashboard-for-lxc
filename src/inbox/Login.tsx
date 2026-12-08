// Owner login, first-time enrolment, recovery codes and forced re-enrolment.
import { useState, type FormEvent } from 'react';
import { ApiError, api, refreshAuth, useAuth } from './api';
import { Qr } from './Qr';

interface Ticket { id: string; secret: string; otpauth: string }

function errText(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.code === 'locked') {
      const until = (e.details as { until?: number } | undefined)?.until;
      return `Too many attempts. Try again ${until ? 'after ' + new Date(until).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : 'later'}.`;
    }
    if (e.code === 'no_passcode') return 'No passcode is set yet. Run "inbox set-passcode" on the server.';
    return e.message;
  }
  return 'Network error. Try again.';
}

export function LoginFlow({ onDone }: { onDone?: () => void }) {
  const { state } = useAuth();
  const [passcode, setPasscode] = useState('');
  const [code, setCode] = useState('');
  const [useRecovery, setUseRecovery] = useState(false);
  const [ticket, setTicket] = useState<Ticket | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true); setError(null);
    try { await fn(); } catch (e) { setError(errText(e)); } finally { setBusy(false); }
  };

  if (!state.available) {
    return <div className="ib-auth"><p className="ib-note">Owner login is not set up on this server yet. Run <code>inbox set-passcode</code> on the server, then reload.</p></div>;
  }

  if (codes) {
    return (
      <div className="ib-auth" role="region" aria-label="Recovery codes">
        <h3 className="ib-auth-title">Save your recovery codes</h3>
        <p className="ib-note">Each code works once if you lose the authenticator. They are shown only now.</p>
        <ol className="ib-codes">{codes.map((c) => <li key={c}><code>{c}</code></li>)}</ol>
        <div className="ib-actions"><button className="ib-btn ib-primary" onClick={() => { setCodes(null); void refreshAuth().then(() => onDone?.()); }}>I saved them</button></div>
      </div>
    );
  }

  if (ticket) {
    const confirm = (e: FormEvent) => {
      e.preventDefault();
      void run(async () => {
        const r = await api<{ recoveryCodes: string[] }>('POST', '/api/auth/enrol/confirm', { id: ticket.id, code: code.trim() });
        setTicket(null); setCode(''); setCodes(r.recoveryCodes);
      });
    };
    return (
      <form className="ib-auth" onSubmit={confirm} aria-label="Set up the authenticator">
        <h3 className="ib-auth-title">Set up your authenticator</h3>
        <p className="ib-note">Scan this in an authenticator app, then enter the 6-digit code it shows.</p>
        <div className="ib-qr-wrap"><Qr text={ticket.otpauth} /></div>
        <details className="ib-manual"><summary>Can't scan? Enter the key by hand</summary><code className="ib-secret">{ticket.secret.replace(/(.{4})/g, '$1 ').trim()}</code></details>
        <label className="ib-field"><span>6-digit code</span>
          <input inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} value={code} onChange={(e) => setCode(e.target.value)} required /></label>
        {error && <p className="ib-error" role="alert">{error}</p>}
        <div className="ib-actions"><button className="ib-btn ib-primary" disabled={busy}>Confirm</button></div>
      </form>
    );
  }

  if (state.authenticated && state.reenrol) {
    return (
      <div className="ib-auth">
        <h3 className="ib-auth-title">Set up the authenticator again</h3>
        <p className="ib-note">You logged in with a recovery code. Set up a new authenticator before doing anything else.</p>
        {error && <p className="ib-error" role="alert">{error}</p>}
        <div className="ib-actions"><button className="ib-btn ib-primary" disabled={busy} onClick={() => void run(async () => {
          const r = await api<{ enrol: Ticket }>('POST', '/api/auth/enrol/start', {});
          setTicket(r.enrol);
        })}>Start</button></div>
      </div>
    );
  }

  const submit = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const body = state.enrolled ? (useRecovery ? { passcode, recovery: code } : { passcode, code: code.trim() }) : { passcode, setup: code.trim() };
      const r = await api<{ enrol?: Ticket; ok?: boolean }>('POST', '/api/auth/login', body);
      setPasscode(''); setCode('');
      if (r.enrol) { setTicket(r.enrol); return; }
      await refreshAuth();
      onDone?.();
    });
  };
  return (
    <form className="ib-auth" onSubmit={submit} aria-label="Owner login">
      <h3 className="ib-auth-title">Owner login</h3>
      <label className="ib-field"><span>Passcode</span>
        <input type="password" autoComplete="current-password" value={passcode} onChange={(e) => setPasscode(e.target.value)} required /></label>
      {state.enrolled && (
        <label className="ib-field"><span>{useRecovery ? 'Recovery code' : '6-digit code'}</span>
          <input inputMode={useRecovery ? 'text' : 'numeric'} autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} required /></label>
      )}
      {!state.enrolled && (
        <label className="ib-field"><span>Setup code</span>
          <input autoComplete="off" spellCheck={false} value={code} onChange={(e) => setCode(e.target.value)} required /></label>
      )}
      {!state.enrolled && <p className="ib-note">First login: use the setup code that <code>inbox set-passcode</code> printed on the server.</p>}
      {error && <p className="ib-error" role="alert">{error}</p>}
      <div className="ib-actions">
        <button className="ib-btn ib-primary" disabled={busy}>{state.enrolled ? 'Log in' : 'Continue'}</button>
        {state.enrolled && <button type="button" className="ib-btn" onClick={() => { setUseRecovery(!useRecovery); setCode(''); }}>{useRecovery ? 'Use the app code' : 'Use a recovery code'}</button>}
      </div>
    </form>
  );
}
