import { useState, type FormEvent } from 'react';
import { DevCredit } from '../components/DevCredit';
import { Navigate } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { ApiError } from '../api/client';

const MODE_KEY = 'qa-login-mode';

/** Agents sign in with the id and password they use on the dialer. */
async function agentSignIn(
  dialerUser: string,
  password: string,
  dialerId?: string,
): Promise<{ ok: true } | { ok: false; message: string; choices?: { dialerId: string; dialerName: string }[] }> {
  const res = await fetch('/api/v1/auth/agent-login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify({ dialerUser, password, dialerId }),
  });
  if (res.ok) return { ok: true };
  const body = (await res.json().catch(() => ({}))) as { message?: string; error?: string; choices?: { dialerId: string; dialerName: string }[] };
  if (res.status === 409 && body.choices?.length) {
    return { ok: false, message: 'This ID exists on more than one dialer — choose yours.', choices: body.choices };
  }
  return { ok: false, message: body.message ?? 'Sign-in failed. Check your dialer ID and password.' };
}

export function LoginPage() {
  const { user, login, refresh } = useAuth();
  const [mode, setMode] = useState<'staff' | 'agent'>(() => {
    try {
      return localStorage.getItem(MODE_KEY) === 'agent' ? 'agent' : 'staff';
    } catch {
      return 'staff';
    }
  });
  const [email, setEmail] = useState('');
  const [dialerUser, setDialerUser] = useState('');
  const [password, setPassword] = useState('');
  const [choices, setChoices] = useState<{ dialerId: string; dialerName: string }[]>([]);
  const [dialerId, setDialerId] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (user) return <Navigate to="/" replace />;

  const pick = (next: 'staff' | 'agent') => {
    setMode(next);
    setError(null);
    setPassword('');
    setChoices([]);
    setDialerId('');
    try {
      localStorage.setItem(MODE_KEY, next);
    } catch {
      // storage unavailable — the choice lasts for this visit
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (mode === 'staff') {
        await login(email, password);
      } else {
        const result = await agentSignIn(dialerUser, password, dialerId || undefined);
        if (result.ok) await refresh();
        else {
          setError(result.message);
          if (result.choices) {
            setChoices(result.choices);
            setDialerId(result.choices[0].dialerId);
          }
        }
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Sign-in failed. Check your connection.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-bg px-4">
      <div className="w-full max-w-sm">
        <div className="mb-6 flex items-center justify-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-brand font-display text-lg font-bold text-white">
            Q
          </div>
          <div>
            <div className="font-display text-lg font-bold leading-tight">VICIdial QA</div>
            <div className="text-2xs text-ink-3">Call quality console</div>
          </div>
        </div>
        <form onSubmit={submit} className="card space-y-4 p-6">
          <div className="grid grid-cols-2 gap-1 rounded-md bg-bg p-1" role="tablist" aria-label="Who is signing in">
            {(['staff', 'agent'] as const).map((m) => (
              <button
                key={m}
                type="button"
                role="tab"
                aria-selected={mode === m}
                className={`rounded px-3 py-1.5 text-sm ${mode === m ? 'bg-white font-semibold text-brand shadow-sm' : 'text-ink-2 hover:text-ink'}`}
                onClick={() => pick(m)}
              >
                {m === 'staff' ? 'QA staff' : 'Agent'}
              </button>
            ))}
          </div>
          {mode === 'staff' ? (
            <div>
              <label className="label" htmlFor="email">
                Email
              </label>
              <input
                id="email"
                type="email"
                className="input"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                autoComplete="username"
                required
              />
            </div>
          ) : (
            <div>
              <label className="label" htmlFor="dialer-user">
                Dialer ID
              </label>
              <input
                id="dialer-user"
                type="text"
                className="input"
                value={dialerUser}
                onChange={(e) => {
                  setDialerUser(e.target.value);
                  setChoices([]);
                  setDialerId('');
                }}
                autoComplete="username"
                autoCapitalize="none"
                spellCheck={false}
                required
              />
            </div>
          )}
          <div>
            <label className="label" htmlFor="password">
              {mode === 'staff' ? 'Password' : 'Dialer password'}
            </label>
            <input
              id="password"
              type="password"
              className="input"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
              required
            />
            {mode === 'agent' && <p className="mt-1 text-2xs text-ink-3">The same ID and password you use to log in to the dialer.</p>}
          </div>
          {mode === 'agent' && choices.length > 0 && (
            <div>
              <label className="label" htmlFor="dialer-choice">
                Your dialer
              </label>
              <select id="dialer-choice" className="input" value={dialerId} onChange={(e) => setDialerId(e.target.value)}>
                {choices.map((c) => (
                  <option key={c.dialerId} value={c.dialerId}>{c.dialerName}</option>
                ))}
              </select>
            </div>
          )}
          {error && <div className="rounded-md bg-bad-soft px-3 py-2 text-sm text-bad">{error}</div>}
          <button type="submit" className="btn-primary w-full justify-center" disabled={busy}>
            {busy ? 'Signing in…' : 'Sign in'}
          </button>
        </form>
        <DevCredit className="mt-4 justify-center" />
      </div>
    </div>
  );
}
