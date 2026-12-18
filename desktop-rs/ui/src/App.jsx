import React, { useEffect, useState } from 'react';
import { call, on } from './bridge.js';
import { crossFade, setTheme } from './lib.js';
import { Icon, TitleBar } from './parts.jsx';
import Tracker from './Tracker.jsx';

export default function App() {
  const [auth, setAuth] = useState(null);
  const [expired, setExpired] = useState(false);

  useEffect(() => {
    call('prefs:get').then((p) => setTheme(p.theme)).catch(() => {});
    call('auth:state').then(setAuth).catch(() => setAuth({}));
    return on('auth:expired', () => crossFade(() => {
      setExpired(true);
      setAuth((a) => ({ ...a, hasToken: false }));
    }));
  }, []);

  if (!auth) return <TitleBar />;
  if (!auth.hasToken) {
    return <Login auth={auth} expired={expired} onDone={(user, apiBaseUrl) => crossFade(() => { setExpired(false); setAuth({ ...auth, user, apiBaseUrl, hasToken: true }); })} />;
  }
  return <Tracker key={auth.user?.id} user={auth.user} server={auth.apiBaseUrl} onLogout={() => crossFade(() => setAuth({ ...auth, hasToken: false, user: null }))} />;
}

function Login({ auth, expired, onDone }) {
  const [form, setForm] = useState({ email: '', password: '', remember: true, apiBaseUrl: auth.apiBaseUrl || '', deviceName: auth.deviceName || auth.hostname || '' });
  const [show, setShow] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.type === 'checkbox' ? e.target.checked : e.target.value }));

  useEffect(() => {
    call('auth:saved').then((s) => s && setForm((f) => ({ ...f, ...s }))).catch(() => {});
  }, []);

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      onDone(await call('auth:login', form), form.apiBaseUrl);
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  };

  return (
    <div className="app">
      <TitleBar />
      <main className="login">
        <form onSubmit={submit}>
          <h1>Sign in to start your day</h1>
          <p className="quiet">{expired ? 'You were signed out. Anything not yet uploaded is safe on this PC.' : 'Use your SA Track website account.'}</p>
          <label>Email<input className="field" type="email" value={form.email} onChange={set('email')} autoFocus required /></label>
          <label>Password
            <span className="with-button">
              <input className="field" type={show ? 'text' : 'password'} value={form.password} onChange={set('password')} required />
              <button type="button" onClick={() => setShow(!show)} aria-label={show ? 'Hide password' : 'Show password'}><Icon name={show ? 'eyeOff' : 'eye'} /></button>
            </span>
          </label>
          <label className="check"><input type="checkbox" checked={form.remember} onChange={set('remember')} />Remember me on this PC</label>
          {error && <p className="error" role="alert">{error}</p>}
          <button className="button primary" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
          <button type="button" className="link" onClick={() => setAdvanced(!advanced)} aria-expanded={advanced}>Advanced</button>
          {advanced && (
            <div className="advanced">
              <label>Server address<input className="field" type="url" value={form.apiBaseUrl} onChange={set('apiBaseUrl')} required /></label>
              <label>Name of this PC<input className="field" value={form.deviceName} onChange={set('deviceName')} required /></label>
            </div>
          )}
        </form>
      </main>
    </div>
  );
}
