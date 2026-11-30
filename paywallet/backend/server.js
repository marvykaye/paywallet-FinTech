import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import pg from 'pg';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { authenticator } from 'otplib';
import QRCode from 'qrcode';

const pool = new pg.Pool({ 
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : false,
});
const SECRET = process.env.JWT_SECRET || 'dev-secret';
const app = express();
app.use(cors({ origin: process.env.FRONTEND_URL || true }));
app.use(express.json());

// ---- Payment gateway adapter: swap this for Stripe / Razorpay / PayPal ----
const gateway = {
  async charge({ cents, paymentToken }) {
    if (!paymentToken) throw new Error('Missing payment token');
    return { ref: 'mock_' + Date.now() }; // e.g. stripe.paymentIntents.create(...)
  },
};

const sign = (u) => jwt.sign({ id: u.id }, SECRET, { expiresIn: '2h' });
const auth = (req, res, next) => {
  try { req.uid = jwt.verify((req.headers.authorization || '').replace('Bearer ', ''), SECRET).id; next(); }
  catch { res.status(401).json({ error: 'Please log in again' }); }
};
const wrap = (fn) => (req, res) => fn(req, res).catch((e) => {
  console.error(e); res.status(400).json({ error: e.message || 'Something went wrong' });
});

// ---------- Auth ----------
app.post('/api/register', wrap(async (req, res) => {
  const { name, email, password } = req.body;
  if (!name || !email || !password || password.length < 8) throw new Error('Name, email and a password of 8+ characters are required');
  const hash = await bcrypt.hash(password, 12);
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const { rows } = await c.query('INSERT INTO users(name,email,password_hash) VALUES($1,lower($2),$3) RETURNING id', [name, email, hash]);
    await c.query('INSERT INTO wallets(user_id) VALUES($1)', [rows[0].id]);
    await c.query('COMMIT');
    res.json({ token: sign(rows[0]) });
  } catch (e) { await c.query('ROLLBACK'); throw new Error(e.code === '23505' ? 'Email already registered' : e.message); }
  finally { c.release(); }
}));

app.post('/api/login', wrap(async (req, res) => {
  const { email, password, code } = req.body;
  const { rows } = await pool.query('SELECT * FROM users WHERE email=lower($1)', [email]);
  const u = rows[0];
  if (!u || !(await bcrypt.compare(password, u.password_hash))) throw new Error('Wrong email or password');
  if (u.totp_enabled) {
    if (!code) return res.status(206).json({ needs2fa: true });
    if (!authenticator.check(code, u.totp_secret)) throw new Error('Wrong 2FA code');
  }
  res.json({ token: sign(u) });
}));

app.post('/api/2fa/setup', auth, wrap(async (req, res) => {
  const secret = authenticator.generateSecret();
  await pool.query('UPDATE users SET totp_secret=$1, totp_enabled=false WHERE id=$2', [secret, req.uid]);
  const { rows } = await pool.query('SELECT email FROM users WHERE id=$1', [req.uid]);
  res.json({ secret, qr: await QRCode.toDataURL(authenticator.keyuri(rows[0].email, 'PayWallet', secret)) });
}));

app.post('/api/2fa/enable', auth, wrap(async (req, res) => {
  const { rows } = await pool.query('SELECT totp_secret FROM users WHERE id=$1', [req.uid]);
  if (!rows[0].totp_secret || !authenticator.check(req.body.code, rows[0].totp_secret)) throw new Error('Wrong 2FA code');
  await pool.query('UPDATE users SET totp_enabled=true WHERE id=$1', [req.uid]);
  res.json({ ok: true });
}));

// ---------- Wallet ----------
app.get('/api/me', auth, wrap(async (req, res) => {
  const { rows } = await pool.query(
    'SELECT u.id,u.name,u.email,u.totp_enabled,w.balance FROM users u JOIN wallets w ON w.user_id=u.id WHERE u.id=$1', [req.uid]);
  res.json(rows[0]);
}));

app.post('/api/deposit', auth, wrap(async (req, res) => {
  const cents = Math.round(Number(req.body.amount) * 100);
  if (!(cents > 0) || cents > 500000) throw new Error('Deposit must be between 0.01 and 5,000.00');
  const { ref } = await gateway.charge({ cents, paymentToken: req.body.paymentToken || 'tok_demo' });
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('UPDATE wallets SET balance=balance+$1 WHERE user_id=$2', [cents, req.uid]);
    await c.query("INSERT INTO transactions(type,to_user,amount,status,gateway_ref) VALUES('deposit',$1,$2,'completed',$3)", [req.uid, cents, ref]);
    await c.query('COMMIT'); res.json({ ok: true });
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}));

// ---------- Fraud rules ----------
async function fraudCheck(c, uid, toId, cents) {
  let score = 0; const reasons = [];
  if (cents >= 100000) { score += 50; reasons.push('Large transfer (1,000+)'); }
  const burst = await c.query("SELECT count(*) FROM transactions WHERE from_user=$1 AND created_at > now() - interval '10 minutes'", [uid]);
  if (+burst.rows[0].count >= 4) { score += 40; reasons.push('4+ transfers in 10 minutes'); }
  const seen = await c.query("SELECT 1 FROM transactions WHERE from_user=$1 AND to_user=$2 AND status='completed' LIMIT 1", [uid, toId]);
  if (!seen.rowCount && cents >= 50000) { score += 30; reasons.push('Large amount to a new recipient'); }
  const acct = await c.query("SELECT 1 FROM users WHERE id=$1 AND created_at > now() - interval '24 hours'", [uid]);
  if (acct.rowCount && cents >= 20000) { score += 20; reasons.push('New account sending a large amount'); }
  return { score, reasons };
}

app.post('/api/transfer', auth, wrap(async (req, res) => {
  const { toEmail, note } = req.body;
  const cents = Math.round(Number(req.body.amount) * 100);
  if (!(cents > 0)) throw new Error('Enter an amount above zero');
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const to = await c.query('SELECT id FROM users WHERE email=lower($1)', [toEmail]);
    if (!to.rowCount) throw new Error('No wallet found for that email');
    const toId = to.rows[0].id;
    if (toId === req.uid) throw new Error('You cannot send money to yourself');
    // lock both wallets in a fixed order to avoid deadlocks
    const w = await c.query('SELECT user_id,balance FROM wallets WHERE user_id = ANY($1) ORDER BY user_id FOR UPDATE', [[req.uid, toId]]);
    const mine = w.rows.find((r) => r.user_id === req.uid);
    if (+mine.balance < cents) throw new Error('Not enough balance');
    const { score, reasons } = await fraudCheck(c, req.uid, toId, cents);
    const blocked = score >= 70;
    const tx = await c.query("INSERT INTO transactions(type,from_user,to_user,amount,status,note) VALUES('transfer',$1,$2,$3,$4,$5) RETURNING id",
      [req.uid, toId, cents, blocked ? 'blocked' : 'completed', note || null]);
    if (score >= 30) await c.query('INSERT INTO fraud_alerts(user_id,tx_id,score,reasons) VALUES($1,$2,$3,$4)', [req.uid, tx.rows[0].id, score, reasons]);
    if (!blocked) {
      await c.query('UPDATE wallets SET balance=balance-$1 WHERE user_id=$2', [cents, req.uid]);
      await c.query('UPDATE wallets SET balance=balance+$1 WHERE user_id=$2', [cents, toId]);
    }
    await c.query('COMMIT');
    res.json({ status: blocked ? 'blocked' : 'completed', reasons });
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}));

app.get('/api/transactions', auth, wrap(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT t.id,t.type,t.amount,t.status,t.note,t.created_at,
            (t.to_user=$1) AS incoming, fu.name AS from_name, tu.name AS to_name
     FROM transactions t LEFT JOIN users fu ON fu.id=t.from_user LEFT JOIN users tu ON tu.id=t.to_user
     WHERE t.from_user=$1 OR t.to_user=$1 ORDER BY t.created_at DESC LIMIT 50`, [req.uid]);
  res.json(rows);
}));

app.get('/api/alerts', auth, wrap(async (req, res) => {
  const { rows } = await pool.query('SELECT id,tx_id,score,reasons,created_at FROM fraud_alerts WHERE user_id=$1 ORDER BY created_at DESC LIMIT 20', [req.uid]);
  res.json(rows);
}));

app.get('/api/analytics', auth, wrap(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT to_char(date_trunc('day',created_at),'MM-DD') AS day,
            COALESCE(sum(amount) FILTER (WHERE to_user=$1),0)::bigint AS money_in,
            COALESCE(sum(amount) FILTER (WHERE from_user=$1),0)::bigint AS money_out
     FROM transactions WHERE status='completed' AND (from_user=$1 OR to_user=$1) AND created_at > now() - interval '14 days'
     GROUP BY date_trunc('day',created_at) ORDER BY date_trunc('day',created_at)`, [req.uid]);
  res.json(rows);
}));

app.listen(process.env.PORT || 4000, () => console.log('API on :' + (process.env.PORT || 4000)));
