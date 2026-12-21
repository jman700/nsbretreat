import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  zonedTimeToUtc, localParts, deadlinesForStay, inAnyDeadlineWindow, evaluateAlerts,
  notReadyRule, offlineRule, freezeRule, heaterRule, normalizeReadings, runAlerts, fmtTime,
} from './_alerts.js';
import { makeFakeSupabase } from '../test/fake-supabase.js';

const TZ = 'America/New_York';
const MIN = 60 * 1000;
const T = (s) => Date.parse(s);
const SETTINGS = { timezone: TZ, pool_target_temp: 90, checkin_ready_time: '16:00:00', morning_ready_time: '08:00:00', automation_enabled: true };

// One reading per minute from `from` to `to` (inclusive); fn(t, i) returns overrides.
function series(from, to, fn = () => ({})) {
  const out = [];
  for (let t = from, i = 0; t <= to; t += MIN, i++) {
    out.push({ read_at: new Date(t).toISOString(), online: true, pool_pump: 0, pool_heater: 0, pool_temp: null, freeze_protection: 0, air_temp: 60, ...fn(t, i) });
  }
  return out;
}
const R = (rows) => normalizeReadings(rows);
const STAY = { id: 7, source: 'airbnb', label: 'HMTEST123', check_in: '2026-12-20', check_out: '2026-12-23', pool_heat: true, cancelled: false };

// ── Time zone ────────────────────────────────────────────────────────────────

describe('time zone (Intl, DST-correct)', () => {
  test('zonedTimeToUtc on both sides of spring-forward (2026-03-08)', () => {
    assert.equal(new Date(zonedTimeToUtc('2026-03-07', '08:00', TZ)).toISOString(), '2026-03-07T13:00:00.000Z');
    assert.equal(new Date(zonedTimeToUtc('2026-03-08', '08:00', TZ)).toISOString(), '2026-03-08T12:00:00.000Z');
    assert.equal(new Date(zonedTimeToUtc('2026-03-08', '03:00', TZ)).toISOString(), '2026-03-08T07:00:00.000Z');
    assert.equal(new Date(zonedTimeToUtc('2026-03-07', '16:00:00', TZ)).toISOString(), '2026-03-07T21:00:00.000Z');
  });

  test('zonedTimeToUtc on both sides of fall-back (2026-11-01)', () => {
    assert.equal(new Date(zonedTimeToUtc('2026-10-31', '08:00', TZ)).toISOString(), '2026-10-31T12:00:00.000Z');
    assert.equal(new Date(zonedTimeToUtc('2026-11-01', '08:00', TZ)).toISOString(), '2026-11-01T13:00:00.000Z');
    assert.equal(new Date(zonedTimeToUtc('2026-11-01', '00:30', TZ)).toISOString(), '2026-11-01T04:30:00.000Z');
  });

  test('localParts gives the local date and hour', () => {
    const p = localParts(T('2026-12-21T04:30:00Z'), TZ);
    assert.equal(p.date, '2026-12-20');
    assert.equal(p.hour, 23);
    assert.equal(fmtTime(T('2026-12-21T13:00:00Z'), TZ), '8:00 AM');
  });

  test('stay deadlines cross spring-forward correctly', () => {
    const stay = { ...STAY, check_in: '2026-03-06', check_out: '2026-03-09' };
    const d = deadlinesForStay(stay, SETTINGS).map((x) => [x.kind, new Date(x.t).toISOString()]);
    assert.deepEqual(d, [
      ['checkin', '2026-03-06T21:00:00.000Z'], // 4 PM EST
      ['morning', '2026-03-07T13:00:00.000Z'], // 8 AM EST
      ['morning', '2026-03-08T12:00:00.000Z'], // 8 AM EDT (DST started 2 AM)
      ['morning', '2026-03-09T12:00:00.000Z'], // checkout morning
    ]);
  });

  test('stay deadlines cross fall-back correctly', () => {
    const stay = { ...STAY, check_in: '2026-10-31', check_out: '2026-11-02' };
    const d = deadlinesForStay(stay, SETTINGS).map((x) => new Date(x.t).toISOString());
    assert.deepEqual(d, ['2026-10-31T20:00:00.000Z', '2026-11-01T13:00:00.000Z', '2026-11-02T13:00:00.000Z']);
  });

  test('inAnyDeadlineWindow only around the ready times', () => {
    assert.equal(inAnyDeadlineWindow(SETTINGS, T('2026-12-21T13:00:00Z')), true);
    assert.equal(inAnyDeadlineWindow(SETTINGS, T('2026-12-21T13:10:00Z')), true);
    assert.equal(inAnyDeadlineWindow(SETTINGS, T('2026-12-21T13:11:00Z')), false);
    assert.equal(inAnyDeadlineWindow(SETTINGS, T('2026-12-21T21:05:00Z')), true);
    assert.equal(inAnyDeadlineWindow(SETTINGS, T('2026-12-21T12:59:00Z')), false);
  });
});

// ── not_ready ────────────────────────────────────────────────────────────────

describe('not_ready', () => {
  const dl = T('2026-12-21T13:00:00Z'); // 8:00 AM EST, morning of a stay day
  const now = dl + 2 * MIN;
  const warm = (temp) => R(series(now - 20 * MIN, now, () => ({ pool_pump: 1, pool_temp: temp })));

  test('raises when the pool is below target − 1 at the deadline', () => {
    const r = notReadyRule({ now, settings: SETTINGS, stays: [STAY], readings: warm(86), alerts: [] });
    assert.equal(r.raise.length, 1);
    const a = r.raise[0];
    assert.equal(a.key, 'not_ready:7:2026-12-21T13:00:00.000Z');
    assert.equal(a.severity, 'warning');
    assert.equal(a.email, false);
    assert.match(a.body, /Pool is 86°F, not 90°F, at 8:00 AM for HMTEST123/);
  });

  test('no alert at target − 1 or above', () => {
    assert.equal(notReadyRule({ now, settings: SETTINGS, stays: [STAY], readings: warm(89), alerts: [] }).raise.length, 0);
  });

  test('raises when there is no pump-on reading in the last 15 min', () => {
    const readings = R(series(now - 30 * MIN, now, (t) => ({ pool_pump: t < now - 16 * MIN ? 1 : 0, pool_temp: 91 })));
    const r = notReadyRule({ now, settings: SETTINGS, stays: [STAY], readings, alerts: [] });
    assert.equal(r.raise.length, 1);
    assert.match(r.raise[0].body, /No pool temperature at 8:00 AM/);
  });

  test('arrival-day deadline is 4 PM check-in', () => {
    const at = T('2026-12-20T21:05:00Z');
    const readings = R(series(at - 10 * MIN, at, () => ({ pool_pump: 1, pool_temp: 84 })));
    const r = notReadyRule({ now: at, settings: SETTINGS, stays: [STAY], readings, alerts: [] });
    assert.equal(r.raise[0].key, 'not_ready:7:2026-12-20T21:00:00.000Z');
    assert.match(r.raise[0].body, /at 4:00 PM check-in/);
  });

  test('only inside [deadline, deadline + 10 min]', () => {
    for (const at of [dl - MIN, dl + 11 * MIN, T('2026-12-21T15:00:00Z')]) {
      const readings = R(series(at - 10 * MIN, at, () => ({ pool_pump: 1, pool_temp: 80 })));
      assert.equal(notReadyRule({ now: at, settings: SETTINGS, stays: [STAY], readings, alerts: [] }).raise.length, 0);
    }
  });

  test('ignores stays without pool heat, cancelled stays, and days outside the stay', () => {
    const stays = [{ ...STAY, pool_heat: false }, { ...STAY, id: 8, cancelled: true }, { ...STAY, id: 9, check_in: '2026-12-22', check_out: '2026-12-25' }];
    assert.equal(notReadyRule({ now, settings: SETTINGS, stays, readings: warm(80), alerts: [] }).raise.length, 0);
  });

  test('no duplicate when the key already exists (open or resolved)', () => {
    const alerts = [{ id: 1, kind: 'not_ready', key: 'not_ready:7:2026-12-21T13:00:00.000Z', created_at: new Date(dl).toISOString(), resolved_at: new Date(dl + MIN).toISOString() }];
    assert.equal(notReadyRule({ now, settings: SETTINGS, stays: [STAY], readings: warm(80), alerts }).raise.length, 0);
  });

  test('resolves once the pool reaches target', () => {
    const alerts = [{ id: 1, kind: 'not_ready', key: 'not_ready:7:x', created_at: new Date(dl).toISOString(), resolved_at: null }];
    const later = dl + 3 * 60 * MIN;
    const readings = R(series(later - 5 * MIN, later, () => ({ pool_pump: 1, pool_temp: 90 })));
    assert.deepEqual(notReadyRule({ now: later, settings: SETTINGS, stays: [], readings, alerts }).resolve.map((r) => r.id), [1]);
    const cold = R(series(later - 5 * MIN, later, () => ({ pool_pump: 1, pool_temp: 85 })));
    assert.equal(notReadyRule({ now: later, settings: SETTINGS, stays: [], readings: cold, alerts }).resolve.length, 0);
  });

  test('mentions when automation is off', () => {
    const r = notReadyRule({ now, settings: { ...SETTINGS, automation_enabled: false }, stays: [STAY], readings: warm(80), alerts: [] });
    assert.match(r.raise[0].body, /automation is off/);
  });
});

// ── offline ──────────────────────────────────────────────────────────────────

describe('offline', () => {
  const start = T('2026-12-21T15:00:00Z');
  const rows = (offFrom, now) => R(series(start, now, (t) => (t >= offFrom ? { online: false, pool_temp: null, pool_pump: null, freeze_protection: null } : {})));

  test('not before 15 consecutive offline minutes', () => {
    const off = start + 30 * MIN;
    assert.equal(offlineRule({ now: off + 14 * MIN, settings: SETTINGS, readings: rows(off, off + 14 * MIN), alerts: [] }).raise.length, 0);
  });

  test('raises at 15 min: critical, push + email', () => {
    const off = start + 30 * MIN;
    const now = off + 15 * MIN;
    const r = offlineRule({ now, settings: SETTINGS, readings: rows(off, now), alerts: [] });
    assert.equal(r.raise.length, 1);
    assert.equal(r.raise[0].key, `offline:${new Date(off).toISOString()}`);
    assert.equal(r.raise[0].severity, 'critical');
    assert.equal(r.raise[0].email, true);
  });

  test('no duplicate while an offline alert is open', () => {
    const off = start + 30 * MIN;
    const now = off + 40 * MIN;
    const alerts = [{ id: 3, kind: 'offline', key: `offline:${new Date(off).toISOString()}`, created_at: new Date(off + 15 * MIN).toISOString(), resolved_at: null }];
    assert.deepEqual(offlineRule({ now, settings: SETTINGS, readings: rows(off, now), alerts }), { raise: [], resolve: [] });
  });

  test('resolves when back online with a "back online" push', () => {
    const off = start + 10 * MIN;
    const now = start + 60 * MIN;
    const readings = R(series(start, now, (t) => (t >= off && t < now ? { online: false } : {})));
    const alerts = [{ id: 3, kind: 'offline', key: `offline:${new Date(off).toISOString()}`, created_at: new Date(off + 15 * MIN).toISOString(), resolved_at: null }];
    const r = offlineRule({ now, settings: SETTINGS, readings, alerts });
    assert.equal(r.resolve.length, 1);
    assert.equal(r.resolve[0].notify.title, 'Pool controller back online');
    assert.match(r.resolve[0].notify.body, /after 50 min offline/);
  });

  test('does nothing on stale data', () => {
    const now = start + 60 * MIN;
    const readings = R(series(start, start + 20 * MIN, () => ({ online: false })));
    assert.deepEqual(offlineRule({ now, settings: SETTINGS, readings, alerts: [] }), { raise: [], resolve: [] });
  });
});

// ── freeze ───────────────────────────────────────────────────────────────────

describe('freeze', () => {
  const start = T('2027-01-10T08:00:00Z');
  const now = start + 30 * MIN;

  test('raises when freeze_protection > 0 in the latest reading', () => {
    const readings = R(series(start, now, (t) => ({ freeze_protection: t >= now - 5 * MIN ? 1 : 0, air_temp: 36 })));
    const r = freezeRule({ now, settings: SETTINGS, readings, alerts: [] });
    assert.equal(r.raise.length, 1);
    assert.equal(r.raise[0].key, `freeze:${new Date(now - 5 * MIN).toISOString()}`);
    assert.equal(r.raise[0].email, false);
    assert.match(r.raise[0].body, /air 36°F/);
  });

  test('no duplicate while open; resolves when back to 0', () => {
    const alerts = [{ id: 4, kind: 'freeze', key: 'freeze:x', created_at: new Date(start).toISOString(), resolved_at: null }];
    const on = R(series(start, now, () => ({ freeze_protection: 1 })));
    assert.deepEqual(freezeRule({ now, settings: SETTINGS, readings: on, alerts }), { raise: [], resolve: [] });
    const off = R(series(start, now, (t) => ({ freeze_protection: t < now ? 1 : 0 })));
    assert.deepEqual(freezeRule({ now, settings: SETTINGS, readings: off, alerts }).resolve.map((x) => x.id), [4]);
  });

  test('an offline reading neither raises nor resolves', () => {
    const alerts = [{ id: 4, kind: 'freeze', key: 'freeze:x', created_at: new Date(start).toISOString(), resolved_at: null }];
    const readings = R(series(start, now, (t) => (t === now ? { online: false, freeze_protection: null } : { freeze_protection: 1 })));
    assert.deepEqual(freezeRule({ now, settings: SETTINGS, readings, alerts }), { raise: [], resolve: [] });
  });
});

// ── heater_not_heating ───────────────────────────────────────────────────────

describe('heater_not_heating', () => {
  const runStart = T('2026-12-21T14:00:00Z');
  // Heater firing + pump on from runStart; temp via tempAt(minutesSinceStart).
  const heating = (now, tempAt, from = now - 120 * MIN) =>
    R(series(from, now, (t) => (t >= runStart
      ? { pool_heater: 1, pool_pump: 1, pool_temp: tempAt((t - runStart) / MIN) }
      : { pool_heater: 0, pool_pump: 0 })));

  test('raises after 90 min firing with < 1°F rise (push + email)', () => {
    const now = runStart + 90 * MIN;
    const r = heaterRule({ now, readings: heating(now, () => 78), alerts: [] });
    assert.equal(r.raise.length, 1);
    assert.equal(r.raise[0].key, `heater_not_heating:${new Date(runStart).toISOString()}`);
    assert.equal(r.raise[0].email, true);
    assert.match(r.raise[0].body, /firing with the pump on for 1 h 30 min/);
  });

  test('not before 90 min', () => {
    const now = runStart + 80 * MIN;
    assert.equal(heaterRule({ now, readings: heating(now, () => 78), alerts: [] }).raise.length, 0);
  });

  test('no alert when the pool warmed ≥ 1°F', () => {
    const now = runStart + 95 * MIN;
    assert.equal(heaterRule({ now, readings: heating(now, (m) => 78 + Math.floor(m / 60)), alerts: [] }).raise.length, 0);
  });

  test('heater enabled but not firing (code 3) is not a run', () => {
    const now = runStart + 100 * MIN;
    const readings = R(series(runStart, now, () => ({ pool_heater: 3, pool_pump: 1, pool_temp: 78 })));
    assert.equal(heaterRule({ now, readings, alerts: [] }).raise.length, 0);
  });

  test('a gap in readings breaks "continuous"', () => {
    const now = runStart + 95 * MIN;
    const readings = heating(now, () => 78).filter((r) => r.t < runStart + 30 * MIN || r.t > runStart + 40 * MIN);
    assert.equal(heaterRule({ now, readings, alerts: [] }).raise.length, 0);
  });

  test('one alert per episode, even once the run is longer than the fetched window', () => {
    const key = `heater_not_heating:${new Date(runStart).toISOString()}`;
    const alerts = [{ id: 5, kind: 'heater_not_heating', key, created_at: new Date(runStart + 90 * MIN).toISOString(), resolved_at: null }];
    for (const mins of [91, 150, 300]) {
      const now = runStart + mins * MIN;
      assert.deepEqual(heaterRule({ now, readings: heating(now, () => 78), alerts }), { raise: [], resolve: [] }, `at ${mins} min`);
    }
  });

  test('resolves when the heater stops; a new episode raises again', () => {
    const key = `heater_not_heating:${new Date(runStart).toISOString()}`;
    const alerts = [{ id: 5, kind: 'heater_not_heating', key, created_at: new Date(runStart + 90 * MIN).toISOString(), resolved_at: null }];
    const now = runStart + 120 * MIN;
    const stopped = R(series(now - 120 * MIN, now, (t) => (t < now - 2 * MIN ? { pool_heater: 1, pool_pump: 1, pool_temp: 78 } : { pool_heater: 0, pool_pump: 1, pool_temp: 78 })));
    assert.deepEqual(heaterRule({ now, readings: stopped, alerts }).resolve.map((r) => r.id), [5]);

    const resolved = [{ ...alerts[0], resolved_at: new Date(now).toISOString() }];
    const start2 = now + 10 * MIN;
    const now2 = start2 + 90 * MIN;
    const readings2 = R(series(now2 - 120 * MIN, now2, (t) => (t >= start2 ? { pool_heater: 1, pool_pump: 1, pool_temp: 79 } : {})));
    const r2 = heaterRule({ now: now2, readings: readings2, alerts: resolved });
    assert.equal(r2.raise.length, 1);
    assert.equal(r2.raise[0].key, `heater_not_heating:${new Date(start2).toISOString()}`);
  });

  test('resolves when the pool starts warming, and does not re-raise in the same episode', () => {
    const key = `heater_not_heating:${new Date(runStart).toISOString()}`;
    const open = [{ id: 5, kind: 'heater_not_heating', key, created_at: new Date(runStart + 90 * MIN).toISOString(), resolved_at: null }];
    const now = runStart + 110 * MIN;
    const warming = heating(now, (m) => (m < 60 ? 78 : 80));
    assert.deepEqual(heaterRule({ now, readings: warming, alerts: open }).resolve.map((r) => r.id), [5]);

    const resolved = [{ ...open[0], resolved_at: new Date(now).toISOString() }];
    const later = runStart + 200 * MIN;
    assert.equal(heaterRule({ now: later, readings: heating(later, () => 80), alerts: resolved }).raise.length, 0);
  });
});

// ── evaluateAlerts + runAlerts glue ──────────────────────────────────────────

describe('runAlerts (with an in-memory supabase)', () => {
  function setup({ readings = [], stays = [STAY], alerts = [], clock }) {
    const sb = makeFakeSupabase({
      owner_settings: [{ id: 1, ...SETTINGS }],
      pool_readings: readings,
      stays,
      owner_alerts: alerts,
    }, { clock });
    const sent = [];
    const notifier = { async alert(n) { sent.push(n); } };
    return { sb, sent, notifier };
  }

  test('creates a row and notifies once; the next minute does not notify again', async () => {
    const dl = T('2026-12-21T13:00:00Z');
    let now = dl + MIN;
    const readings = series(dl - 20 * MIN, now, () => ({ pool_pump: 1, pool_temp: 84 }));
    const { sb, sent, notifier } = setup({ readings, clock: () => now });

    const out1 = await runAlerts({ sb, status: null, reading: null, now, notifier });
    assert.deepEqual(out1.raised, ['not_ready:7:2026-12-21T13:00:00.000Z']);
    assert.equal(sent.length, 1);
    assert.deepEqual(Object.keys(sent[0]).sort(), ['body', 'email', 'tag', 'title', 'url']);
    assert.equal(sent[0].tag, 'not_ready');
    assert.equal(sent[0].url, '/admin');
    assert.equal(sent[0].email, false);
    const row = sb._db.owner_alerts[0];
    assert.equal(row.kind, 'not_ready');
    assert.equal(row.pushed, true);
    assert.equal(row.resolved_at, null);

    now += MIN;
    const out2 = await runAlerts({ sb, status: null, reading: null, now, notifier });
    assert.deepEqual(out2.raised, []);
    assert.equal(sent.length, 1);
    assert.equal(sb._db.owner_alerts.length, 1);
  });

  test('stays are only read near a deadline', async () => {
    const now = T('2026-12-21T17:00:00Z');
    const { sb, notifier } = setup({ readings: series(now - 10 * MIN, now) });
    await runAlerts({ sb, now, notifier });
    assert.equal(sb._calls.filter((c) => c.table === 'stays').length, 0);
    assert.equal(sb._calls.filter((c) => c.op === 'select').length, 3);
  });

  test('offline end-to-end: raise with email, then resolve with a back-online push', async () => {
    const off = T('2026-12-21T17:00:00Z');
    let now = off + 15 * MIN;
    const readings = series(off - 10 * MIN, now - MIN, (t) => (t >= off ? { online: false, freeze_protection: null } : {}));
    const { sb, sent, notifier } = setup({ readings, clock: () => now });
    // The current run's reading is passed in, not yet visible in the fetched rows.
    const reading = { read_at: new Date(now).toISOString(), online: false };
    const out = await runAlerts({ sb, reading, now, notifier });
    assert.deepEqual(out.raised, [`offline:${new Date(off).toISOString()}`]);
    assert.equal(sent[0].email, true);
    assert.equal(sb._db.owner_alerts[0].emailed, true);

    now += 30 * MIN;
    sb._db.pool_readings.push({ read_at: new Date(now).toISOString(), online: true, freeze_protection: 0 });
    const out2 = await runAlerts({ sb, now, notifier });
    assert.equal(out2.resolved.length, 1);
    assert.equal(sb._db.owner_alerts[0].resolved_at, new Date(now).toISOString());
    assert.equal(sent.length, 2);
    assert.equal(sent[1].title, 'Pool controller back online');

    const out3 = await runAlerts({ sb, now: now + MIN, notifier });
    assert.deepEqual(out3, { raised: [], resolved: [] });
    assert.equal(sent.length, 2);
  });

  test('builds the current reading from status when reading is null', async () => {
    const off = T('2026-12-21T17:00:00Z');
    const now = off + 16 * MIN;
    const readings = series(off, now - MIN, () => ({ online: false }));
    const { sb, notifier } = setup({ readings, clock: () => now });
    const out = await runAlerts({ sb, status: { online: false, _raw: {} }, reading: null, now, notifier });
    assert.equal(out.raised.length, 1);
  });

  test('evaluateAlerts combines all rules', () => {
    const now = T('2027-01-10T08:30:00Z');
    const readings = series(now - 100 * MIN, now, () => ({ freeze_protection: 2, pool_heater: 1, pool_pump: 1, pool_temp: 70 }));
    const { raise } = evaluateAlerts({ now, settings: SETTINGS, readings, alerts: [] });
    assert.deepEqual(raise.map((r) => r.kind).sort(), ['freeze', 'heater_not_heating']);
  });
});
