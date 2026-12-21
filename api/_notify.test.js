import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeNotifier } from './_notify.js';

const fakeSb = { from() { throw new Error('sb must not be touched directly by the notifier'); } };

function makeFakes({ pushThrows = false, mailThrows = false, sent = 1 } = {}) {
  const calls = { push: [], mail: [] };
  const push = async (sb, msg) => {
    calls.push.push({ sb, msg });
    if (pushThrows) throw new Error('push down');
    return { total: sent, sent, removed: 0, failed: 0 };
  };
  const mailer = {
    async sendAlert(subject, text, to) {
      calls.mail.push({ subject, text, to });
      if (mailThrows) throw new Error('mail down');
    },
  };
  return { calls, push, mailer };
}

test('alert always pushes, with url defaulting to /admin; no email unless asked', async () => {
  const f = makeFakes();
  const n = makeNotifier({ sb: fakeSb, mailer: f.mailer, push: f.push });
  const r = await n.alert({ title: 'Pool not ready', body: 'Pool is 80°F', tag: 'not-ready' });
  assert.equal(f.calls.push.length, 1);
  assert.equal(f.calls.push[0].sb, fakeSb);
  assert.deepEqual(f.calls.push[0].msg, { title: 'Pool not ready', body: 'Pool is 80°F', url: '/admin', tag: 'not-ready' });
  assert.equal(f.calls.mail.length, 0);
  assert.equal(r.pushed, true);
  assert.equal(r.emailed, false);
});

test('alert with email:true also emails, passing emailTo through (spa safety path)', async () => {
  const f = makeFakes();
  const n = makeNotifier({ sb: fakeSb, mailer: f.mailer, push: f.push });
  const r = await n.alert({ title: 'Spa heater stuck on', body: 'details', tag: 'spa-safety', email: true, emailTo: 'safety@example.com' });
  assert.deepEqual(f.calls.mail, [{ subject: 'Spa heater stuck on', text: 'details', to: 'safety@example.com' }]);
  assert.equal(f.calls.push.length, 1);
  assert.equal(f.calls.push[0].msg.url, '/admin');
  assert.equal(r.emailed, true);
});

test('a failing push never blocks the email and never throws', async () => {
  const f = makeFakes({ pushThrows: true });
  const n = makeNotifier({ sb: fakeSb, mailer: f.mailer, push: f.push });
  const r = await n.alert({ title: 'Spa', body: 'x', email: true });
  assert.equal(f.calls.mail.length, 1);
  assert.equal(r.pushed, false);
  assert.equal(r.emailed, true);
});

test('a failing email never blocks the push and never throws', async () => {
  const f = makeFakes({ mailThrows: true });
  const n = makeNotifier({ sb: fakeSb, mailer: f.mailer, push: f.push });
  const r = await n.alert({ title: 'Spa', body: 'x', email: true });
  assert.equal(f.calls.push.length, 1);
  assert.equal(r.pushed, true);
  assert.equal(r.emailed, false);
});

test('pushed is false when no device received it', async () => {
  const f = makeFakes({ sent: 0 });
  const n = makeNotifier({ sb: fakeSb, mailer: f.mailer, push: f.push });
  const r = await n.alert({ title: 'T' });
  assert.equal(r.pushed, false);
});

test('default push (real sendPush) with a broken sb still never throws, and email still goes out', async () => {
  const f = makeFakes();
  const brokenSb = { from() { throw new Error('db unreachable'); } };
  const n = makeNotifier({ sb: brokenSb, mailer: f.mailer });
  const r = await n.alert({ title: 'Spa', body: 'x', email: true, emailTo: 'safety@example.com' });
  assert.equal(r.pushed, false);
  assert.equal(r.emailed, true);
  assert.equal(f.calls.mail.length, 1);
});

test('works without a mailer or sb (no-op channels)', async () => {
  const n = makeNotifier({});
  const r = await n.alert({ title: 'T', email: true });
  assert.deepEqual(r, { pushed: false, emailed: false, push: null });
});
