const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const mysql = require('mysql2/promise');

const root = path.join(__dirname, '..');
const dbName = `private_withdrawals_test_${process.pid}_${Date.now()}`;
const dbConfig = {
  host: process.env.TEST_DB_HOST || '127.0.0.1',
  port: Number(process.env.TEST_DB_PORT || 3306),
  user: process.env.TEST_DB_USER || 'root',
  password: process.env.TEST_DB_PASSWORD || ''
};
const owner = { username: 'test-owner', password: 'test-password-123' };
let conn, server, base, cookie, created = false;

async function call(method, url, body) {
  const res = await fetch(base + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: body && JSON.stringify(body)
  });
  return { status: res.status, headers: res.headers, data: await res.json().catch(() => null) };
}
async function login() {
  const res = await call('POST', '/api/login', owner);
  assert.equal(res.status, 200);
  cookie = res.headers.get('set-cookie').split(';')[0];
}
async function create(amount = 100) {
  const res = await call('POST', '/api/withdrawals', { amount, recipient_label: 'Test' });
  assert.equal(res.status, 201);
  return res.data.id;
}
const setStatus = (id, status, payment_reference) => call('PATCH', `/api/withdrawals/${id}/status`, { status, payment_reference });
const statusOf = async id => (await conn.query('SELECT status FROM withdrawals WHERE id = ?', [id]))[0][0].status;
async function withoutAuditTable(work) {
  await conn.query('RENAME TABLE audit_logs TO audit_logs_hidden');
  try { await work(); } finally { await conn.query('RENAME TABLE audit_logs_hidden TO audit_logs'); }
}

before(async () => {
  conn = await mysql.createConnection({ ...dbConfig, multipleStatements: true });
  const schema = fs.readFileSync(path.join(root, 'database', 'schema.sql'), 'utf8')
    .replaceAll('private_withdrawals', dbName).replace('IF NOT EXISTS ' + dbName, dbName);
  await conn.query(schema);
  created = true;
  const port = await new Promise(resolve => {
    const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ['src/server.js'], {
    cwd: root,
    stdio: 'ignore',
    env: {
      ...process.env, PORT: String(port), NODE_ENV: 'test', SESSION_SECRET: 'x'.repeat(32),
      OWNER_USERNAME: owner.username, OWNER_PASSWORD: owner.password,
      DB_HOST: dbConfig.host, DB_PORT: String(dbConfig.port), DB_USER: dbConfig.user, DB_PASSWORD: dbConfig.password, DB_NAME: dbName
    }
  });
  for (let i = 0; ; i++) {
    try { if ((await fetch(base + '/api/health')).ok) break; } catch {}
    if (i >= 60 || server.exitCode !== null) throw new Error('App did not start');
    await new Promise(r => setTimeout(r, 200));
  }
  await login();
});

after(async () => {
  if (server) server.kill();
  if (created) await conn.query(`DROP DATABASE \`${dbName}\``);
  if (conn) await conn.end();
});

test('QR is refused when signed out and served after sign-in', async () => {
  assert.equal((await fetch(base + '/api/withdrawal-qr')).status, 401);
  const res = await fetch(base + '/api/withdrawal-qr', { headers: { cookie } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/webp');
});

test('amounts that would be rounded are refused', async () => {
  for (const amount of [0, -1, 0.001, 10.999, 'abc', 10000000.01]) {
    assert.equal((await call('POST', '/api/withdrawals', { amount, recipient_label: 'Test' })).status, 400, String(amount));
  }
  for (const amount of ['0.01', '0.29', '1.10', '1234567.89', 10000000]) await create(amount);
});

test('a withdrawal must be approved before it is paid', async () => {
  const id = await create();
  assert.equal((await setStatus(id, 'PAID', 'SKIP-1')).status, 409);
  assert.equal(await statusOf(id), 'PENDING');
  assert.equal((await setStatus(id, 'APPROVED')).status, 200);
  assert.equal((await setStatus(id, 'APPROVED')).status, 409);
  assert.equal((await setStatus(id, 'PAID')).status, 400);
  assert.equal((await setStatus(id, 'PAID', 'PAY-1')).status, 200);
  assert.equal((await setStatus(id, 'REJECTED')).status, 409);
  const [logs] = await conn.query('SELECT action FROM audit_logs WHERE withdrawal_id = ? ORDER BY id', [id]);
  assert.deepEqual(logs.map(l => l.action), ['WITHDRAWAL_CREATED', 'WITHDRAWAL_APPROVED', 'WITHDRAWAL_PAID']);
});

test('pending and approved withdrawals can be rejected; unknown ones return 404', async () => {
  const pending = await create();
  assert.equal((await setStatus(pending, 'REJECTED')).status, 200);
  const approved = await create();
  await setStatus(approved, 'APPROVED');
  assert.equal((await setStatus(approved, 'REJECTED')).status, 200);
  assert.equal((await setStatus(999999999, 'APPROVED')).status, 404);
});

test('a transaction reference can be used only once, even at the same moment', async () => {
  const ids = [await create(), await create()];
  for (const id of ids) await setStatus(id, 'APPROVED');
  const results = await Promise.all(ids.map(id => setStatus(id, 'PAID', 'DUP-1')));
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  assert.deepEqual((await Promise.all(ids.map(statusOf))).sort(), ['APPROVED', 'PAID']);
});

test('nothing is saved when the audit entry cannot be written', async () => {
  const id = await create();
  const [[{ n }]] = await conn.query('SELECT COUNT(*) AS n FROM withdrawals');
  await withoutAuditTable(async () => {
    assert.equal((await call('POST', '/api/withdrawals', { amount: 5, recipient_label: 'Test' })).status, 500);
    assert.equal((await setStatus(id, 'APPROVED')).status, 500);
  });
  assert.equal((await conn.query('SELECT COUNT(*) AS n FROM withdrawals'))[0][0].n, n);
  assert.equal(await statusOf(id), 'PENDING');
});

test('logout still works when the database fails, and the server stays up', async () => {
  await withoutAuditTable(async () => assert.equal((await call('POST', '/api/logout')).status, 200));
  assert.equal((await call('GET', '/api/me')).status, 401);
  assert.equal((await call('GET', '/api/health')).status, 200);
  await login();
});
