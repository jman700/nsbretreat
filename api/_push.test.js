import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sendPush, getOrCreateVapid, authorizeAdmin, VAPID_SUBJECT } from './_push.js';

// ── Minimal in-memory fake of the supabase-js query builder ──────────────────
// Supports: select().eq().maybeSingle(), awaited select(), update().eq(),
// delete().eq(), upsert(row, { ignoreDuplicates }). Records every write.
function makeFakeSb(tables = {}, { failRead = {}, authUsers = {} } = {}) {
  const db = {};
  for (const [k, rows] of Object.entries(tables)) db[k] = rows.map((r) => ({ ...r }));
  const writes = [];
  function from(table) {
    db[table] = db[table] || [];
    let op = 'select';
    let payload = null;
    let opts = {};
    const filters = [];
    const rows = () => db[table].filter((r) => filters.every(([c, v]) => r[c] === v));
    const run = () => {
      if (op === 'select') {
        if (failRead[table]) return { data: null, error: { message: 'boom' } };
        return { data: rows().map((r) => ({ ...r })), error: null };
      }
      if (op === 'update') {
        for (const r of rows()) Object.assign(r, payload);
        writes.push({ table, op, payload, filters: [...filters] });
        return { data: null, error: null };
      }
      if (op === 'delete') {
        const del = new Set(rows());
        db[table] = db[table].filter((r) => !del.has(r));
        writes.push({ table, op, filters: [...filters] });
        return { data: null, error: null };
      }
      if (op === 'upsert') {
        const key = opts.onConflict || 'id';
        const hit = db[table].find((r) => r[key] === payload[key]);
        if (!hit) db[table].push({ ...payload });
        else if (!opts.ignoreDuplicates) Object.assign(hit, payload);
        writes.push({ table, op, payload, opts });
        return { data: null, error: null };
      }
      throw new Error('unsupported op ' + op);
    };
    const q = {
      select() { op = 'select'; return q; },
      update(p) { op = 'update'; payload = p; return q; },
      delete() { op = 'delete'; return q; },
      upsert(p, o = {}) { op = 'upsert'; payload = p; opts = o; return q; },
      eq(c, v) { filters.push([c, v]); return q; },
      async maybeSingle() {
        const r = run();
        if (r.error) return r;
        return { data: r.data[0] || null, error: null };
      },
      then(resolve, reject) { try { resolve(run()); } catch (e) { reject(e); } },
    };
    return q;
  }
  return {
    from,
    db,
    writes,
    auth: {
      async getUser(token) {
        const u = authUsers[token];
        return u ? { data: { user: u }, error: null } : { data: { user: null }, error: { message: 'bad jwt' } };
      },
    },
  };
}

function makeFakeWebPush(behaviour = {}) {
  const sent = [];
  let generated = 0;
  return {
    sent,
    generated: () => generated,
    generateVAPIDKeys() { generated++; return { publicKey: 'PUB' + generated, privateKey: 'PRIV' + generated }; },
    async sendNotification(sub, payload, options) {
      sent.push({ sub, payload: JSON.parse(payload), options });
      const b = behaviour[sub.endpoint];
      if (b) { const e = new Error('push error'); e.statusCode = b; throw e; }
      return { statusCode: 201 };
    },
  };
}

const sub = (id, endpoint, extra = {}) => ({ id, endpoint, p256dh: 'p' + id, auth: 'a' + id, failure_count: 0, last_success_at: null, ...extra });
const vapidRow = { id: 1, public_key: 'VPUB', private_key: 'VPRIV' };

// ── getOrCreateVapid ─────────────────────────────────────────────────────────
test('getOrCreateVapid returns the stored pair without generating', async () => {
  const sb = makeFakeSb({ push_vapid: [vapidRow] });
  const wp = makeFakeWebPush();
  const v = await getOrCreateVapid(sb, { webpush: wp });
  assert.deepEqual(v, { publicKey: 'VPUB', privateKey: 'VPRIV' });
  assert.equal(wp.generated(), 0);
  assert.equal(sb.writes.length, 0);
});

test('getOrCreateVapid generates and stores a pair (insert … on conflict do nothing)', async () => {
  const sb = makeFakeSb({ push_vapid: [] });
  const wp = makeFakeWebPush();
  const v = await getOrCreateVapid(sb, { webpush: wp });
  assert.deepEqual(v, { publicKey: 'PUB1', privateKey: 'PRIV1' });
  assert.equal(sb.writes.length, 1);
  assert.equal(sb.writes[0].op, 'upsert');
  assert.deepEqual(sb.writes[0].opts, { onConflict: 'id', ignoreDuplicates: true });
  assert.equal(sb.db.push_vapid.length, 1);
});

test('getOrCreateVapid race: a pair stored concurrently wins and is what is returned', async () => {
  const sb = makeFakeSb({ push_vapid: [] });
  const wp = makeFakeWebPush();
  // Another instance stores its pair between our read and our insert.
  const origUpsert = sb.from;
  let first = true;
  sb.from = (table) => {
    const q = origUpsert(table);
    if (table === 'push_vapid') {
      const up = q.upsert;
      q.upsert = (p, o) => {
        if (first) { first = false; sb.db.push_vapid.push({ ...vapidRow }); }
        return up(p, o);
      };
    }
    return q;
  };
  const v = await getOrCreateVapid(sb, { webpush: wp });
  assert.deepEqual(v, { publicKey: 'VPUB', privateKey: 'VPRIV' });
  assert.equal(sb.db.push_vapid.length, 1);
  assert.equal(sb.db.push_vapid[0].public_key, 'VPUB');
});

// ── sendPush ─────────────────────────────────────────────────────────────────
test('sendPush with no devices sends nothing and does not need a VAPID pair', async () => {
  const sb = makeFakeSb({ push_subscriptions: [], push_vapid: [] });
  const wp = makeFakeWebPush();
  const r = await sendPush(sb, { title: 'T', body: 'B' }, { webpush: wp });
  assert.deepEqual(r, { total: 0, sent: 0, removed: 0, failed: 0 });
  assert.equal(wp.sent.length, 0);
});

test('sendPush sends the JSON payload with VAPID details to every device and records success', async () => {
  const sb = makeFakeSb({
    push_vapid: [vapidRow],
    push_subscriptions: [sub(1, 'https://push.example/a', { failure_count: 2 }), sub(2, 'https://push.example/b')],
  });
  const wp = makeFakeWebPush();
  const r = await sendPush(sb, { title: 'Pool cold', body: 'Pool is 70°F', url: '/admin#pool', tag: 'not-ready' },
    { webpush: wp, now: () => Date.UTC(2026, 11, 21, 12) });
  assert.deepEqual(r, { total: 2, sent: 2, removed: 0, failed: 0 });
  assert.equal(wp.sent.length, 2);
  const s0 = wp.sent.find((s) => s.sub.endpoint === 'https://push.example/a');
  assert.deepEqual(s0.sub.keys, { p256dh: 'p1', auth: 'a1' });
  assert.deepEqual(s0.payload, { title: 'Pool cold', body: 'Pool is 70°F', url: '/admin#pool', tag: 'not-ready' });
  assert.deepEqual(s0.options.vapidDetails, { subject: VAPID_SUBJECT, publicKey: 'VPUB', privateKey: 'VPRIV' });
  assert.equal(VAPID_SUBJECT, 'https://nsbretreat.com');
  for (const row of sb.db.push_subscriptions) {
    assert.equal(row.last_success_at, '2026-12-21T12:00:00.000Z');
    assert.equal(row.failure_count, 0);
  }
});

test('sendPush deletes 404/410 subscriptions and increments failure_count on other errors', async () => {
  const sb = makeFakeSb({
    push_vapid: [vapidRow],
    push_subscriptions: [
      sub(1, 'https://push.example/gone', {}),
      sub(2, 'https://push.example/notfound', {}),
      sub(3, 'https://push.example/flaky', { failure_count: 4 }),
      sub(4, 'https://push.example/ok', {}),
    ],
  });
  const wp = makeFakeWebPush({
    'https://push.example/gone': 410,
    'https://push.example/notfound': 404,
    'https://push.example/flaky': 500,
  });
  const r = await sendPush(sb, { title: 'T' }, { webpush: wp });
  assert.deepEqual(r, { total: 4, sent: 1, removed: 2, failed: 1 });
  const ids = sb.db.push_subscriptions.map((s) => s.id).sort();
  assert.deepEqual(ids, [3, 4]);
  assert.equal(sb.db.push_subscriptions.find((s) => s.id === 3).failure_count, 5);
  assert.equal(sb.db.push_subscriptions.find((s) => s.id === 3).last_success_at, null);
  assert.ok(sb.db.push_subscriptions.find((s) => s.id === 4).last_success_at);
});

test('sendPush defaults url to /admin and truncates very long bodies', async () => {
  const sb = makeFakeSb({ push_vapid: [vapidRow], push_subscriptions: [sub(1, 'https://push.example/a')] });
  const wp = makeFakeWebPush();
  await sendPush(sb, { title: 'T', body: 'x'.repeat(5000) }, { webpush: wp });
  const p = wp.sent[0].payload;
  assert.equal(p.url, '/admin');
  assert.ok(p.body.length <= 1000);
});

test('sendPush throws when subscriptions cannot be read', async () => {
  const sb = makeFakeSb({ push_vapid: [vapidRow] }, { failRead: { push_subscriptions: true } });
  await assert.rejects(sendPush(sb, { title: 'T' }, { webpush: makeFakeWebPush() }), /push_subscriptions/);
});

test('sendPush without a stored VAPID pair sends nothing and reports failures', async () => {
  const sb = makeFakeSb({ push_vapid: [], push_subscriptions: [sub(1, 'https://push.example/a')] });
  const wp = makeFakeWebPush();
  const r = await sendPush(sb, { title: 'T' }, { webpush: wp });
  assert.deepEqual(r, { total: 1, sent: 0, removed: 0, failed: 1 });
  assert.equal(wp.sent.length, 0);
  assert.equal(wp.generated(), 0);
});

// ── authorizeAdmin ───────────────────────────────────────────────────────────
test('authorizeAdmin: missing / malformed header → 401', async () => {
  const sb = makeFakeSb({ admins: [{ email: 'owner@example.com' }] });
  assert.equal((await authorizeAdmin(sb, undefined)).status, 401);
  assert.equal((await authorizeAdmin(sb, 'Basic abc')).status, 401);
});

test('authorizeAdmin: invalid token → 401', async () => {
  const sb = makeFakeSb({ admins: [{ email: 'owner@example.com' }] });
  const r = await authorizeAdmin(sb, 'Bearer nope');
  assert.equal(r.ok, false);
  assert.equal(r.status, 401);
});

test('authorizeAdmin: valid token but not an admin → 403', async () => {
  const sb = makeFakeSb({ admins: [{ email: 'owner@example.com' }] },
    { authUsers: { tok: { email: 'someone@example.com' } } });
  const r = await authorizeAdmin(sb, 'Bearer tok');
  assert.equal(r.ok, false);
  assert.equal(r.status, 403);
});

test('authorizeAdmin: admin → ok with email', async () => {
  const sb = makeFakeSb({ admins: [{ email: 'owner@example.com' }] },
    { authUsers: { tok: { email: 'owner@example.com' } } });
  assert.deepEqual(await authorizeAdmin(sb, 'Bearer tok'), { ok: true, status: 200, email: 'owner@example.com' });
});
