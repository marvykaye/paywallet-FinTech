import React, { useEffect, useState, useCallback } from 'react';

const money = (c) => (Number(c) / 100).toLocaleString(undefined, { style: 'currency', currency: 'USD' });

async function api(path, token, body) {
  const res = await fetch((import.meta.env.VITE_API_URL || '') '/api' + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
    body: body && JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok && res.status !== 206) throw new Error(data.error || 'Request failed');
  return { status: res.status, ...data };
}

function AuthScreen({ onToken }) {
  const [mode, setMode] = useState('login');
  const [f, setF] = useState({ name: '', email: '', password: '', code: '' });
  const [need2fa, setNeed2fa] = useState(false);
  const [err, setErr] = useState('');
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });

  const submit = async (e) => {
    e.preventDefault(); setErr('');
    try {
      const r = await api(mode === 'login' ? '/login' : '/register', null, f);
      if (r.needs2fa) return setNeed2fa(true);
      onToken(r.token);
    } catch (x) { setErr(x.message); }
  };
  return (
    <main>
      <h1 className="big">PayWallet</h1>
      <form className="card" onSubmit={submit}>
        <h2>{mode === 'login' ? 'Log in' : 'Create your wallet'}</h2>
        {mode === 'register' && <input placeholder="Full name" value={f.name} onChange={set('name')} required />}
        <input type="email" placeholder="Email" value={f.email} onChange={set('email')} required />
        <input type="password" placeholder="Password (8+ characters)" value={f.password} onChange={set('password')} required />
        {need2fa && <input inputMode="numeric" placeholder="6-digit code from your authenticator" value={f.code} onChange={set('code')} autoFocus />}
        {err && <div className="err">{err}</div>}
        <button>{mode === 'login' ? 'Log in' : 'Create wallet'}</button>
        <button type="button" className="ghost" onClick={() => { setMode(mode === 'login' ? 'register' : 'login'); setErr(''); }}>
          {mode === 'login' ? 'I need an account' : 'I already have an account'}
        </button>
      </form>
    </main>
  );
}

function Analytics({ data }) {
  const max = Math.max(1, ...data.flatMap((d) => [+d.money_in, +d.money_out]));
  if (!data.length) return <p>No completed payments in the last 14 days.</p>;
  return (<>
    <div className="bars">
      {data.map((d) => (
        <div key={d.day} title={`${d.day}: in ${money(d.money_in)}, out ${money(d.money_out)}`}>
          <i style={{ height: (d.money_in / max) * 90 + '%', background: 'var(--teal)' }} />
          <i style={{ height: (d.money_out / max) * 90 + '%', background: 'var(--amber)' }} />
          {d.day}
        </div>
      ))}
    </div>
    <div className="legend"><span><b style={{ background: 'var(--teal)' }} />Received</span><span><b style={{ background: 'var(--amber)' }} />Sent</span></div>
  </>);
}

function TwoFactor({ token, enabled, onDone }) {
  const [setup, setSetup] = useState(null);
  const [code, setCode] = useState('');
  const [err, setErr] = useState('');
  if (enabled) return <p className="ok">Two-factor authentication is on.</p>;
  if (!setup) return <button onClick={async () => setSetup(await api('/2fa/setup', token, {}))}>Turn on two-factor authentication</button>;
  return (
    <form onSubmit={async (e) => { e.preventDefault(); try { await api('/2fa/enable', token, { code }); onDone(); } catch (x) { setErr(x.message); } }}>
      <p>Scan this in Google Authenticator or Authy, then enter the code.</p>
      <img className="qr" src={setup.qr} alt="2FA QR code" />
      <input inputMode="numeric" placeholder="6-digit code" value={code} onChange={(e) => setCode(e.target.value)} />
      {err && <div className="err">{err}</div>}
      <button>Confirm and turn on</button>
    </form>
  );
}

function Dashboard({ token, onLogout }) {
  const [me, setMe] = useState(null);
  const [txs, setTxs] = useState([]);
  const [alerts, setAlerts] = useState([]);
  const [stats, setStats] = useState([]);
  const [send, setSend] = useState({ toEmail: '', amount: '', note: '' });
  const [dep, setDep] = useState('');
  const [msg, setMsg] = useState(null);

  const load = useCallback(async () => {
    const [a, b, c, d] = await Promise.all([api('/me', token), api('/transactions', token), api('/alerts', token), api('/analytics', token)]);
    setMe(a); setTxs(b); setAlerts(c); setStats(d);
  }, [token]);
  useEffect(() => { load().catch(onLogout); }, [load]);

  const act = (fn) => async (e) => {
    e.preventDefault(); setMsg(null);
    try { setMsg(await fn()); await load(); } catch (x) { setMsg({ err: x.message }); }
  };
  const doSend = act(async () => {
    const r = await api('/transfer', token, send);
    setSend({ toEmail: '', amount: '', note: '' });
    return r.status === 'blocked' ? { err: 'Payment held for review: ' + r.reasons.join(', ') } : { ok: 'Payment sent' };
  });
  const doDeposit = act(async () => { await api('/deposit', token, { amount: dep }); setDep(''); return { ok: 'Money added' }; });

  if (!me) return <main>Loading…</main>;
  return (
    <main>
      <section className="card balance">
        <div className="row"><small>{me.name}</small><button className="ghost" onClick={onLogout}>Log out</button></div>
        <div className="big">{money(me.balance)}</div>
        <small>Wallet balance</small>
      </section>

      {msg && <div className={'card ' + (msg.err ? 'err' : 'ok')}>{msg.err || msg.ok}</div>}

      <form className="card" onSubmit={doSend}>
        <h2>Send money</h2>
        <input type="email" placeholder="Recipient's email" value={send.toEmail} onChange={(e) => setSend({ ...send, toEmail: e.target.value })} required />
        <input type="number" step="0.01" min="0.01" placeholder="Amount" value={send.amount} onChange={(e) => setSend({ ...send, amount: e.target.value })} required />
        <input placeholder="Note (optional)" value={send.note} onChange={(e) => setSend({ ...send, note: e.target.value })} />
        <button>Send payment</button>
      </form>

      <form className="card" onSubmit={doDeposit}>
        <h2>Add money</h2>
        <input type="number" step="0.01" min="0.01" placeholder="Amount" value={dep} onChange={(e) => setDep(e.target.value)} required />
        <button>Add to wallet</button>
      </form>

      {alerts.length > 0 && (
        <section className="card">
          <h2>Security alerts</h2>
          {alerts.map((a) => (
            <div className="alert" key={a.id}><b>{new Date(a.created_at).toLocaleString()}</b><br />{a.reasons.join(' · ')}</div>
          ))}
        </section>
      )}

      <section className="card"><h2>Last 14 days</h2><Analytics data={stats} /></section>

      <section className="card">
        <h2>Transaction history</h2>
        {txs.length === 0 && <p>No transactions yet. Add money to get started.</p>}
        {txs.map((t) => {
          const label = t.type === 'deposit' ? 'Added money' : t.incoming ? 'From ' + t.from_name : 'To ' + t.to_name;
          return (
            <div className="tx" key={t.id}>
              <div>{label}{t.note && <small> — {t.note}</small>}<br /><small>{new Date(t.created_at).toLocaleString()}{t.status === 'blocked' && ' · held for review'}</small></div>
              <b className={t.status === 'blocked' ? 'blocked' : t.incoming ? 'in' : 'out'}>{t.incoming ? '+' : '−'}{money(t.amount)}</b>
            </div>
          );
        })}
      </section>

      <section className="card"><h2>Security</h2><TwoFactor token={token} enabled={me.totp_enabled} onDone={load} /></section>
    </main>
  );
}

export default function App() {
  const [token, setToken] = useState(() => sessionStorage.getItem('pw_token'));
  const save = (t) => { t ? sessionStorage.setItem('pw_token', t) : sessionStorage.removeItem('pw_token'); setToken(t); };
  return token ? <Dashboard token={token} onLogout={() => save(null)} /> : <AuthScreen onToken={save} />;
}
