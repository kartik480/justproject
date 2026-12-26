require('dotenv').config();
const express = require('express');
const path = require('path');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');
const rateLimit = require('express-rate-limit');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const fs = require('fs');
const db = require('./db');

const app = express();
const PORT = Number(process.env.PORT || 3000);
const isProd = process.env.NODE_ENV === 'production';

if (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < 32) {
  throw new Error('SESSION_SECRET must be at least 32 characters. Set it in .env');
}
if (!process.env.OWNER_USERNAME || !process.env.OWNER_PASSWORD || process.env.OWNER_PASSWORD.length < 12) {
  throw new Error('Set OWNER_USERNAME and an OWNER_PASSWORD of at least 12 characters in .env');
}

app.disable('x-powered-by');
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: '32kb' }));
app.use(cookieParser());
app.use(express.static(path.join(__dirname, '..', 'public')));

const sessions = new Map();
const SESSION_TTL = 8 * 60 * 60 * 1000;
const tokenHash = token => crypto.createHash('sha256').update(token).digest('hex');

async function ensureOwner() {
  const [rows] = await db.query('SELECT id FROM admins WHERE username = ?', [process.env.OWNER_USERNAME]);
  if (!rows.length) {
    const hash = await bcrypt.hash(process.env.OWNER_PASSWORD, 12);
    await db.query('INSERT INTO admins (username, password_hash) VALUES (?, ?)', [process.env.OWNER_USERNAME, hash]);
    console.log('Initial owner account created.');
  } else {
    console.log('Owner account already exists; .env password will not overwrite it.');
  }
}

const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 8, standardHeaders: 'draft-7', legacyHeaders: false });
function requireAuth(req, res, next) {
  const token = req.cookies.owner_session;
  if (!token) return res.status(401).json({ error: 'Authentication required.' });
  const key = tokenHash(token);
  const session = sessions.get(key);
  if (!session || session.expiresAt < Date.now()) {
    sessions.delete(key);
    res.clearCookie('owner_session');
    return res.status(401).json({ error: 'Session expired. Please sign in again.' });
  }
  session.expiresAt = Date.now() + SESSION_TTL;
  req.admin = session.admin;
  next();
}
async function withTransaction(work) {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const result = await work(conn);
    await conn.commit();
    return result;
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
}
function audit(adminId, action, withdrawalId, details, conn = db) {
  return conn.query(
    'INSERT INTO audit_logs (admin_id, action, withdrawal_id, details) VALUES (?, ?, ?, ?)',
    [adminId, action, withdrawalId || null, JSON.stringify(details || {})]
  );
}

app.get('/api/health', (req, res) => res.json({ status: 'ok' }));

app.post('/api/login', loginLimiter, async (req, res) => {
  try {
    const { username, password } = req.body || {};
    if (typeof username !== 'string' || typeof password !== 'string') return res.status(400).json({ error: 'Enter username and password.' });
    const [rows] = await db.query('SELECT id, username, password_hash FROM admins WHERE username = ?', [username]);
    const admin = rows[0];
    if (!admin || !(await bcrypt.compare(password, admin.password_hash))) {
      return res.status(401).json({ error: 'Invalid credentials.' });
    }
    const token = crypto.randomBytes(32).toString('hex');
    sessions.set(tokenHash(token), { admin: { id: admin.id, username: admin.username }, expiresAt: Date.now() + SESSION_TTL });
    res.cookie('owner_session', token, { httpOnly: true, secure: isProd, sameSite: 'strict', maxAge: SESSION_TTL, path: '/' });
    await audit(admin.id, 'LOGIN', null, {});
    res.json({ username: admin.username });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Unable to sign in.' }); }
});

app.post('/api/logout', requireAuth, async (req, res) => {
  const token = req.cookies.owner_session;
  sessions.delete(tokenHash(token));
  try { await audit(req.admin.id, 'LOGOUT', null, {}); } catch (e) { console.error('Could not record logout:', e); }
  res.clearCookie('owner_session', { httpOnly: true, secure: isProd, sameSite: 'strict', path: '/' });
  res.json({ ok: true });
});

app.get('/api/me', requireAuth, (req, res) => res.json({ username: req.admin.username }));

app.get('/api/withdrawal-qr', requireAuth, (req, res) => {
  const qrPath = path.join(__dirname, '..', 'private', 'withdrawal-qr.webp');
  res.type('image/webp');
  res.sendFile(qrPath, err => { if (err && !res.headersSent) res.status(404).end(); });
});

app.get('/api/dashboard', requireAuth, async (req, res) => {
  try {
    const [[summary]] = await db.query(`
      SELECT COUNT(*) AS total,
        SUM(status='PENDING') AS pending,
        SUM(status='APPROVED') AS approved,
        SUM(status='PAID') AS paid,
        COALESCE(SUM(CASE WHEN status='PAID' THEN amount ELSE 0 END),0) AS paid_total
      FROM withdrawals`);
    res.json(summary);
  } catch (e) { console.error(e); res.status(500).json({ error: 'Could not load dashboard.' }); }
});

app.get('/api/withdrawals', requireAuth, async (req, res) => {
  try {
    const [rows] = await db.query('SELECT id, amount, recipient_label, payment_reference, notes, status, created_at, updated_at FROM withdrawals ORDER BY id DESC LIMIT 500');
    res.json(rows.map(row => ({ ...row, withdrawal_number: `WD-${String(row.id).padStart(6, '0')}` })));
  } catch (e) { console.error(e); res.status(500).json({ error: 'Could not load withdrawals.' }); }
});

app.post('/api/withdrawals', requireAuth, async (req, res) => {
  try {
    const { amount, recipient_label, notes } = req.body || {};
    const value = Number(amount);
    if (!Number.isFinite(value) || value <= 0 || value > 10000000) return res.status(400).json({ error: 'Enter a valid amount greater than 0.' });
    if (Number(value.toFixed(2)) !== value) return res.status(400).json({ error: 'Amount can have at most 2 decimal places.' });
    if (typeof recipient_label !== 'string' || !recipient_label.trim() || recipient_label.trim().length > 120) return res.status(400).json({ error: 'Enter a recipient or account label (max 120 characters).' });
    if (notes && (typeof notes !== 'string' || notes.length > 2000)) return res.status(400).json({ error: 'Notes must be 2,000 characters or fewer.' });
    const id = await withTransaction(async conn => {
      const [result] = await conn.query('INSERT INTO withdrawals (amount, recipient_label, notes) VALUES (?, ?, ?)', [value.toFixed(2), recipient_label.trim(), notes ? notes.trim() : null]);
      await audit(req.admin.id, 'WITHDRAWAL_CREATED', result.insertId, { amount: value.toFixed(2) }, conn);
      return result.insertId;
    });
    res.status(201).json({ id, withdrawal_number: `WD-${String(id).padStart(6, '0')}` });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Could not create withdrawal.' }); }
});

app.patch('/api/withdrawals/:id/status', requireAuth, async (req, res) => {
  const id = Number(req.params.id);
  const { status, payment_reference } = req.body || {};
  const allowed = ['APPROVED', 'PAID', 'REJECTED'];
  if (!Number.isSafeInteger(id) || id <= 0 || !allowed.includes(status)) return res.status(400).json({ error: 'Invalid withdrawal or status.' });
  if (status === 'PAID' && (typeof payment_reference !== 'string' || !payment_reference.trim() || payment_reference.trim().length > 120)) {
    return res.status(400).json({ error: 'A verified bank/UPI transaction reference is required before marking paid.' });
  }
  // Only a payment carries a reference; each status can only be reached from the ones listed here.
  const reference = status === 'PAID' ? payment_reference.trim() : null;
  const allowedFrom = { APPROVED: ['PENDING'], PAID: ['APPROVED'], REJECTED: ['PENDING', 'APPROVED'] }[status];
  try {
    const updated = await withTransaction(async conn => {
      const [result] = await conn.query(
        'UPDATE withdrawals SET status = ?, payment_reference = COALESCE(?, payment_reference) WHERE id = ? AND status IN (?)',
        [status, reference, id, allowedFrom]
      );
      if (!result.affectedRows) return false;
      await audit(req.admin.id, `WITHDRAWAL_${status}`, id, reference ? { payment_reference: reference } : {}, conn);
      return true;
    });
    if (updated) return res.json({ ok: true });
    const [[current]] = await db.query('SELECT status FROM withdrawals WHERE id = ?', [id]);
    if (!current) return res.status(404).json({ error: 'Withdrawal not found.' });
    if (status === 'PAID' && current.status === 'PENDING') return res.status(409).json({ error: 'Approve this withdrawal before marking it paid.' });
    res.status(409).json({ error: `This withdrawal is already ${current.status.toLowerCase()}.` });
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'This transaction reference is already used on another withdrawal.' });
    console.error(e);
    res.status(500).json({ error: 'Could not update withdrawal.' });
  }
});

app.get('/api/audit', requireAuth, async (req, res) => {
  try {
    const [rows] = await db.query('SELECT a.id, a.action, a.withdrawal_id, a.details, a.created_at, ad.username FROM audit_logs a LEFT JOIN admins ad ON ad.id=a.admin_id ORDER BY a.id DESC LIMIT 100');
    res.json(rows);
  } catch (e) { console.error(e); res.status(500).json({ error: 'Could not load audit log.' }); }
});

app.get('*', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'index.html')));

(async () => {
  try {
    await db.query('SELECT 1');
    await ensureOwner();
    app.listen(PORT, '127.0.0.1', () => console.log(`Private panel listening on http://127.0.0.1:${PORT}`));
  } catch (e) {
    console.error('Startup failed:', e.message);
    process.exit(1);
  }
})();
