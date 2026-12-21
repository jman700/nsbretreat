import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { runMaintenance, maintenanceDue, maintenanceThreshold } from './_maintenance.js';
import { makeFakeSupabase } from '../test/fake-supabase.js';

const TZ = 'America/New_York';
const T = (s) => Date.parse(s);
const DAY = 24 * 60 * 60 * 1000;

function setup({ last = null, now, rpcFails = false, fail = {}, extra = {} } = {}) {
  const rollups = [];
  const sb = makeFakeSupabase({
    owner_settings: [{ id: 1, timezone: TZ, last_maintenance_at: last }],
    automation_log: [
      { id: 1, created_at: new Date(now - 400 * DAY).toISOString(), action: 'old' },
      { id: 2, created_at: new Date(now - 10 * DAY).toISOString(), action: 'recent' },
    ],
    owner_alerts: [
      { id: 1, kind: 'freeze', key: 'a', created_at: new Date(now - 400 * DAY).toISOString(), resolved_at: new Date(now - 399 * DAY).toISOString() },
      { id: 2, kind: 'freeze', key: 'b', created_at: new Date(now - 400 * DAY).toISOString(), resolved_at: null },
      { id: 3, kind: 'freeze', key: 'c', created_at: new Date(now - 5 * DAY).toISOString(), resolved_at: new Date(now - 4 * DAY).toISOString() },
    ],
    ...extra,
  }, {
    fail,
    rpc: {
      rollup_pool_readings: (args) => {
        rollups.push(args);
        if (rpcFails) throw new Error('boom');
        return 42;
      },
    },
  });
  return { sb, rollups };
}

describe('maintenance gating', () => {
  test('threshold is 03:00 local, DST-correct', () => {
    assert.equal(new Date(maintenanceThreshold(T('2026-12-21T12:00:00Z'), TZ)).toISOString(), '2026-12-21T08:00:00.000Z');
    assert.equal(new Date(maintenanceThreshold(T('2026-07-04T12:00:00Z'), TZ)).toISOString(), '2026-07-04T07:00:00.000Z');
    assert.equal(new Date(maintenanceThreshold(T('2026-03-08T12:00:00Z'), TZ)).toISOString(), '2026-03-08T07:00:00.000Z');
    // 11 PM local on Dec 20 is already Dec 21 in UTC: still Dec 20's threshold.
    assert.equal(new Date(maintenanceThreshold(T('2026-12-21T04:00:00Z'), TZ)).toISOString(), '2026-12-20T08:00:00.000Z');
  });

  test('maintenanceDue', () => {
    const at = (s, last) => maintenanceDue({ now: T(s), timezone: TZ, lastMaintenanceAt: last });
    assert.equal(at('2026-12-21T07:59:00Z', null), false);                  // 2:59 AM
    assert.equal(at('2026-12-21T08:00:00Z', null), true);                   // 3:00 AM
    assert.equal(at('2026-12-21T08:01:00Z', '2026-12-20T08:01:00Z'), true); // yesterday's run
    assert.equal(at('2026-12-21T15:00:00Z', '2026-12-21T08:01:00Z'), false); // already today
    assert.equal(at('2026-12-22T04:30:00Z', '2026-12-21T08:01:00Z'), false); // 11:30 PM same local day
    assert.equal(at('2026-12-22T07:30:00Z', '2026-12-21T08:01:00Z'), false); // 2:30 AM next day
    assert.equal(at('2026-12-22T08:00:00Z', '2026-12-21T08:01:00Z'), true);  // 3:00 AM next day
  });
});

describe('runMaintenance', () => {
  test('does nothing before 3 AM', async () => {
    const now = T('2026-12-21T07:30:00Z'); // 2:30 AM EST
    const { sb, rollups } = setup({ now });
    assert.deepEqual(await runMaintenance({ sb, now }), { ran: false });
    assert.equal(rollups.length, 0);
    assert.equal(sb._db.owner_settings[0].last_maintenance_at, null);
  });

  test('runs once after 3 AM, not twice the same day, again the next day', async () => {
    let now = T('2026-12-21T08:02:00Z'); // 3:02 AM EST
    const { sb, rollups } = setup({ now, last: '2026-12-20T08:01:00Z' });

    const out = await runMaintenance({ sb, now });
    assert.equal(out.ran, true);
    assert.equal(out.rolledUp, 42);
    assert.deepEqual(rollups, [{ keep_days: 90 }]);
    assert.equal(out.deletedLog, 1);
    assert.equal(out.deletedAlerts, 1);
    assert.deepEqual(out.errors, []);
    assert.deepEqual(sb._db.automation_log.map((r) => r.id), [2]);
    assert.deepEqual(sb._db.owner_alerts.map((r) => r.id), [2, 3]); // unresolved and recent kept
    assert.equal(sb._db.owner_settings[0].last_maintenance_at, new Date(now).toISOString());

    for (const later of [now + 60 * 1000, T('2026-12-21T23:00:00Z'), T('2026-12-22T07:59:00Z')]) {
      assert.equal((await runMaintenance({ sb, now: later })).ran, false);
    }
    assert.equal(rollups.length, 1);

    now = T('2026-12-22T08:00:00Z');
    assert.equal((await runMaintenance({ sb, now })).ran, true);
    assert.equal(rollups.length, 2);
  });

  test('DST day: 3 AM EDT on spring-forward Sunday', async () => {
    const { sb, rollups } = setup({ now: T('2026-03-08T06:59:00Z'), last: '2026-03-07T08:00:00Z' });
    assert.equal((await runMaintenance({ sb, now: T('2026-03-08T06:59:00Z') })).ran, false);
    assert.equal((await runMaintenance({ sb, now: T('2026-03-08T07:00:00Z') })).ran, true);
    assert.equal(rollups.length, 1);
  });

  test('a failing step is reported, the others still run, and it never throws', async () => {
    const now = T('2026-12-21T09:00:00Z');
    const { sb } = setup({ now, rpcFails: true });
    const out = await runMaintenance({ sb, now });
    assert.equal(out.ran, true);
    assert.equal(out.rolledUp, null);
    assert.equal(out.errors.length, 1);
    assert.match(out.errors[0], /rollup/);
    assert.equal(out.deletedLog, 1);
  });

  test('settings read failure → { ran: false }, no throw', async () => {
    const now = T('2026-12-21T09:00:00Z');
    const { sb, rollups } = setup({ now, fail: { owner_settings: 'select' } });
    const out = await runMaintenance({ sb, now });
    assert.equal(out.ran, false);
    assert.match(out.error, /settings/);
    assert.equal(rollups.length, 0);
  });

  test('even a throwing client never throws', async () => {
    const sb = { from() { throw new Error('kaput'); } };
    const out = await runMaintenance({ sb, now: T('2026-12-21T09:00:00Z') });
    assert.deepEqual(out, { ran: false, error: 'kaput' });
  });

  test('a concurrent run that already claimed today is not repeated', async () => {
    const now = T('2026-12-21T09:00:00Z');
    const { sb, rollups } = setup({ now, last: null });
    // Simulate another run claiming between this run's read and its claim.
    const realFrom = sb.from;
    let first = true;
    sb.from = (t) => {
      const b = realFrom(t);
      if (t === 'owner_settings' && first) {
        first = false;
        const realThen = b.then;
        b.then = (res, rej) => realThen((r) => {
          sb._db.owner_settings[0].last_maintenance_at = new Date(now - 1000).toISOString();
          return r;
        }).then(res, rej);
      }
      return b;
    };
    const out = await runMaintenance({ sb, now });
    assert.deepEqual(out, { ran: false, reason: 'already claimed' });
    assert.equal(rollups.length, 0);
  });
});
