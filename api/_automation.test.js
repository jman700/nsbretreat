import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runAutomation, runExecutor, computeDesired, emptyState, spaInUse, observeHeaterOwnership } from './_automation.js';
import { syncStays } from './_stays_sync.js';
import { normalizeSettings, zonedToUtc } from './_heat_plan.js';
import { makeFakeSb } from './_test_fake_sb.js';

const TZ = 'America/New_York';
const M = 60 * 1000;
const H = 60 * M;
const ny = (d, t) => zonedToUtc(d, t, TZ);

function fakeIaqua({ fail = false } = {}) {
  const sent = [];
  return { sent, async command(cmd, params = {}) { sent.push({ cmd, params }); if (fail) throw new Error('cloud down'); return {}; } };
}
function fakeNotifier() {
  const alerts = [];
  return { alerts, async alert(a) { alerts.push(a); } };
}
const baseStatus = (over = {}) => ({
  online: true, pool_temp: 80, pool_heater: 'off', pool_pump: 'on', pool_set_point: 80,
  spa_pump: 'off', spa_heater: 'off', spa_set_point: 102, _raw: { spa_set_point: '102' }, ...over,
});
const LIVE = normalizeSettings({ automation_enabled: true, dry_run: false });
const DRY = normalizeSettings({ automation_enabled: true, dry_run: true });

// Harness around runExecutor with in-memory log/alerts/state saves.
function harness(settings = LIVE, { saveOk = true, iaqua = fakeIaqua() } = {}) {
  const logs = [];
  const alerts = [];
  const state = emptyState();
  const tick = (desired, status, now, extra = {}) => runExecutor({
    desired, status, state, settings, now, spaBusy: false, iaqua,
    log: async (e) => { logs.push(e); }, alert: async (a) => { alerts.push(a); },
    saveState: async () => saveOk, ...extra,
  });
  return { logs, alerts, state, iaqua, tick };
}
const HEAT_ON = { pool_heater: 'on', pool_set_point: 90, pool_pump: null };
const T0 = Date.parse('2027-01-08T15:00:00Z');

// ── Executor ─────────────────────────────────────────────────────────────────

test('spaInUse: spa pump, spa heater, timer active / shutting_off / unknown', () => {
  assert.equal(spaInUse(baseStatus(), 'idle'), false);
  assert.equal(spaInUse(baseStatus({ spa_pump: 'on' }), 'idle'), true);
  assert.equal(spaInUse(baseStatus({ spa_heater: 'on' }), 'idle'), true);
  assert.equal(spaInUse(baseStatus(), 'active'), true);
  assert.equal(spaInUse(baseStatus(), 'shutting_off'), true);
  assert.equal(spaInUse(baseStatus(), 'unknown'), true);
  assert.equal(spaInUse(baseStatus(), 'settling'), true);
});

test('spa in use → nothing sent, nothing logged', async () => {
  const h = harness();
  const r = await h.tick(HEAT_ON, baseStatus(), T0, { spaBusy: true });
  assert.equal(r.action, 'spa_in_use');
  assert.equal(h.iaqua.sent.length, 0);
  assert.equal(h.logs.length, 0);
});

test('automation disabled → nothing sent or logged, retry state cleared', async () => {
  const h = harness(normalizeSettings({ automation_enabled: false, dry_run: false }));
  h.state.exec.pool_heater = { desired: 'on', attempts: 2 };
  const r = await h.tick(HEAT_ON, baseStatus(), T0);
  assert.equal(r.action, 'disabled');
  assert.equal(h.iaqua.sent.length, 0);
  assert.equal(h.logs.length, 0);
  assert.deepEqual(h.state.exec, {});
});

test('defaults (automation off, dry run on) are safe', () => {
  const s = normalizeSettings({});
  assert.equal(s.automation_enabled, false);
  assert.equal(s.dry_run, true);
  assert.equal(normalizeSettings({ dry_run: null }).dry_run, true);
});

test('dry run logs each intended command once per desired-state change, sends nothing', async () => {
  const h = harness(DRY);
  for (let i = 0; i < 10; i++) await h.tick(HEAT_ON, baseStatus(), T0 + i * M);
  assert.equal(h.iaqua.sent.length, 0);
  assert.deepEqual(h.logs.map((l) => [l.action, l.dry_run]), [['set_pool_temp', true], ['pool_heater_on', true]]);
  assert.match(h.logs[0].detail, /DRY RUN — would send set_temps \{"temp1":102,"temp2":90\}/);
  // Desired change (heater off) → one new dry-run log.
  h.state.heaterOwned = true;
  await h.tick({ pool_heater: 'off', pool_set_point: null, pool_pump: null }, baseStatus({ pool_heater: 'on' }), T0 + 20 * M);
  await h.tick({ pool_heater: 'off', pool_set_point: null, pool_pump: null }, baseStatus({ pool_heater: 'on' }), T0 + 21 * M);
  assert.equal(h.logs.length, 3);
  assert.equal(h.logs[2].action, 'pool_heater_off');
  assert.equal(h.iaqua.sent.length, 0);
});

test('only sends when actual ≠ desired', async () => {
  const h = harness();
  await h.tick(HEAT_ON, baseStatus({ pool_heater: 'on', pool_set_point: 90 }), T0);
  assert.equal(h.iaqua.sent.length, 0);
  assert.equal(h.logs.length, 0);
});

test('live: correct commands; set_temps uses temp1 = spa set point, temp2 = pool target', async () => {
  const h = harness();
  const r = await h.tick({ pool_heater: 'on', pool_set_point: 90, pool_pump: 'on' }, baseStatus({ pool_pump: 'off' }), T0);
  assert.equal(r.action, 'commands');
  assert.deepEqual(h.iaqua.sent, [
    { cmd: 'set_temps', params: { temp1: 102, temp2: 90 } },
    { cmd: 'set_pool_pump', params: {} },
    { cmd: 'set_pool_heater', params: {} },
  ]);
  assert.deepEqual(h.logs.map((l) => [l.action, l.success, l.dry_run]), [
    ['set_pool_temp', true, false], ['pool_pump_on', true, false], ['pool_heater_on', true, false],
  ]);
});

test('retries: ≤ 3 attempts ≥ 2 min apart, then one alert + log and silence (set point)', async () => {
  const h = harness();
  const want = { pool_heater: null, pool_set_point: 90, pool_pump: null };
  const st = baseStatus(); // set point stays 80 no matter what
  await h.tick(want, st, T0);                 // attempt 1
  await h.tick(want, st, T0 + 1 * M);         // too soon
  await h.tick(want, st, T0 + 2 * M);         // attempt 2
  await h.tick(want, st, T0 + 3 * M);         // too soon
  await h.tick(want, st, T0 + 4 * M);         // attempt 3
  await h.tick(want, st, T0 + 5 * M);         // waiting for it to take effect
  assert.equal(h.iaqua.sent.length, 3);
  assert.equal(h.alerts.length, 0);
  await h.tick(want, st, T0 + 6 * M);         // give up
  for (let i = 7; i < 30; i++) await h.tick(want, st, T0 + i * M);
  assert.equal(h.iaqua.sent.length, 3);
  assert.equal(h.alerts.length, 1);
  assert.match(h.alerts[0].title, /pool set point not responding/);
  const gaveUp = h.logs.filter((l) => /gave up/.test(l.detail));
  assert.equal(gaveUp.length, 1);
  assert.equal(gaveUp[0].success, false);
  // A new desired state re-arms.
  await h.tick({ pool_heater: null, pool_set_point: 85, pool_pump: null }, st, T0 + 31 * M);
  assert.equal(h.iaqua.sent.length, 4);
});

test('heater: a 502 that actually worked is confirmed by the next read, not re-sent', async () => {
  const h = harness(LIVE, { iaqua: fakeIaqua({ fail: true }) });
  const want = { pool_heater: 'off', pool_set_point: null, pool_pump: null };
  h.state.heaterOwned = true;
  await h.tick(want, baseStatus({ pool_heater: 'on' }), T0);       // send → "502"
  await h.tick(want, baseStatus({ pool_heater: 'off' }), T0 + M);  // it did turn off
  for (let i = 2; i < 20; i++) await h.tick(want, baseStatus({ pool_heater: 'off' }), T0 + i * M);
  assert.equal(h.iaqua.sent.length, 1);
  assert.equal(h.alerts.length, 0);
  assert.equal(h.state.exec.pool_heater.achieved, true);
});

test('heater off at checkout keeps retrying after 3 tries, alerts once, then says when it took', async () => {
  const h = harness(LIVE, { iaqua: fakeIaqua({ fail: true }) });
  const want = { pool_heater: 'off', pool_set_point: null, pool_pump: null };
  h.state.heaterOwned = true;
  const on = baseStatus({ pool_heater: 'on' });
  for (let i = 0; i <= 20; i++) await h.tick(want, on, T0 + i * M);
  assert.ok(h.iaqua.sent.length > 3);
  assert.equal(h.alerts.length, 1);
  assert.match(h.alerts[0].title, /pool heater not responding yet/);
  await h.tick(want, baseStatus({ pool_heater: 'off' }), T0 + 21 * M);
  assert.equal(h.alerts.length, 2);
  assert.match(h.alerts[1].title, /pool heater responded/);
});

test('a failed command counts as an attempt and is logged as failure', async () => {
  const h = harness(LIVE, { iaqua: fakeIaqua({ fail: true }) });
  await h.tick({ pool_heater: 'on', pool_set_point: null, pool_pump: null }, baseStatus(), T0);
  assert.equal(h.logs[0].success, false);
  assert.match(h.logs[0].detail, /cloud down/);
  assert.equal(h.state.exec.pool_heater.attempts, 1);
});

test('state save failure before a toggle → nothing is sent', async () => {
  const h = harness(LIVE, { saveOk: false });
  await h.tick({ pool_heater: 'on', pool_set_point: null, pool_pump: null }, baseStatus(), T0);
  assert.equal(h.iaqua.sent.length, 0);
  assert.equal(h.state.exec.pool_heater.attempts, 0);
  assert.match(h.logs[0].detail, /not sent/);
});

test('manual override after achieving: logged once, not fought, re-armed by a new desired state', async () => {
  const h = harness();
  const want = { pool_heater: 'on', pool_set_point: null, pool_pump: null };
  await h.tick(want, baseStatus(), T0);                                   // send
  await h.tick(want, baseStatus({ pool_heater: 'on' }), T0 + M);          // achieved
  assert.equal(h.state.heaterOwned, true);
  for (let i = 2; i < 10; i++) await h.tick(want, baseStatus({ pool_heater: 'off' }), T0 + i * M); // owner turned it off
  assert.equal(h.iaqua.sent.length, 1);
  const ov = h.logs.filter((l) => l.action === 'manual_override');
  assert.equal(ov.length, 1);
  assert.equal(h.state.heaterOwned, false, 'heater the owner switched off is no longer ours');
});

test('heater ownership: heater is always turned off at checkout, once', async () => {
  const HEATING = { heating: true, pumpOn: false, setPoint: 90 };
  const ENDED = { heating: false, pumpOn: false, setPoint: null };
  const want = { pool_heater: 'on', pool_set_point: null, pool_pump: null };

  // Case A: automation turned it on → at the end it is turned off.
  const a = harness();
  observeHeaterOwnership({ plan: HEATING, status: baseStatus(), state: a.state, spaBusy: false });
  await a.tick(want, baseStatus(), T0);
  await a.tick(want, baseStatus({ pool_heater: 'on' }), T0 + M);
  observeHeaterOwnership({ plan: ENDED, status: baseStatus({ pool_heater: 'on' }), state: a.state, spaBusy: false });
  const endDesired = computeDesired(ENDED, a.state);
  assert.equal(endDesired.pool_heater, 'off');
  await a.tick(endDesired, baseStatus({ pool_heater: 'on' }), T0 + 2 * M);
  assert.deepEqual(a.iaqua.sent.map((s) => s.cmd), ['set_pool_heater', 'set_pool_heater']);
  observeHeaterOwnership({ plan: ENDED, status: baseStatus({ pool_heater: 'off' }), state: a.state, spaBusy: false });
  assert.equal(a.state.heaterOwned, false);
  assert.equal(computeDesired(ENDED, a.state).pool_heater, null);

  // Case B: owner had it on by hand before the stay → still turned off at checkout.
  const b = harness();
  observeHeaterOwnership({ plan: HEATING, status: baseStatus({ pool_heater: 'on' }), state: b.state, spaBusy: false });
  await b.tick(want, baseStatus({ pool_heater: 'on' }), T0);
  assert.equal(b.iaqua.sent.length, 0, 'already on: nothing to send during the stay');
  observeHeaterOwnership({ plan: ENDED, status: baseStatus({ pool_heater: 'on' }), state: b.state, spaBusy: false });
  const endB = computeDesired(ENDED, b.state);
  assert.equal(endB.pool_heater, 'off');
  await b.tick(endB, baseStatus({ pool_heater: 'on' }), T0 + M);
  assert.deepEqual(b.iaqua.sent.map((s) => s.cmd), ['set_pool_heater']);

  // Case C: owner switched it off and on again mid-stay → still turned off at checkout.
  const c = harness();
  observeHeaterOwnership({ plan: HEATING, status: baseStatus({ pool_heater: 'off' }), state: c.state, spaBusy: false });
  observeHeaterOwnership({ plan: HEATING, status: baseStatus({ pool_heater: 'on' }), state: c.state, spaBusy: false });
  observeHeaterOwnership({ plan: ENDED, status: baseStatus({ pool_heater: 'on' }), state: c.state, spaBusy: false });
  assert.equal(computeDesired(ENDED, c.state).pool_heater, 'off');
});

test('heater ownership: after the checkout shutoff, a heater switched on by hand is left alone', () => {
  const ENDED = { heating: false, pumpOn: false, setPoint: null };
  const state = emptyState();
  state.heaterOwned = true;
  observeHeaterOwnership({ plan: ENDED, status: baseStatus({ pool_heater: 'off' }), state, spaBusy: false }); // shutoff done
  observeHeaterOwnership({ plan: ENDED, status: baseStatus({ pool_heater: 'on' }), state, spaBusy: false });  // owner turns it on later
  assert.equal(computeDesired(ENDED, state).pool_heater, null);
});

test('heater ownership: spa in use does not release ownership (shared heater reads off)', () => {
  const ENDED = { heating: false, pumpOn: false, setPoint: null };
  const state = emptyState();
  state.heaterOwned = true;
  observeHeaterOwnership({ plan: ENDED, status: baseStatus({ pool_heater: 'off' }), state, spaBusy: true });
  assert.equal(state.heaterOwned, true);
  assert.equal(computeDesired(ENDED, state).pool_heater, 'off');
});

test('pump: never forced off; schedule switch-off inside a forced window is re-asserted, not an override', async () => {
  const s = normalizeSettings({ automation_enabled: true, dry_run: false });
  const h = harness(s);
  const want = { pool_heater: null, pool_set_point: null, pool_pump: 'on' };
  const evening = ny('2027-01-07', '19:50');
  await h.tick(want, baseStatus({ pool_pump: 'on' }), evening);
  await h.tick(want, baseStatus({ pool_pump: 'off' }), ny('2027-01-07', '20:00'));
  assert.deepEqual(h.iaqua.sent.map((x) => x.cmd), ['set_pool_pump']);
  assert.equal(h.logs.filter((l) => l.action === 'manual_override').length, 0);
  // Window over → desired null → nothing, even though the pump is on.
  await h.tick({ pool_heater: null, pool_set_point: null, pool_pump: null }, baseStatus({ pool_pump: 'on' }), ny('2027-01-08', '08:00'));
  assert.equal(h.iaqua.sent.length, 1);
});

test('set_temps that moves the spa set point → blocked + alert (swapped mapping guard)', async () => {
  const h = harness();
  const want = { pool_heater: null, pool_set_point: 90, pool_pump: null };
  await h.tick(want, baseStatus(), T0);
  // Controller applied temp1 to the pool? Here: spa set point moved to 90.
  await h.tick(want, baseStatus({ pool_set_point: 80, _raw: { spa_set_point: '90' } }), T0 + 3 * M);
  assert.equal(h.state.setTempsBlocked, true);
  assert.equal(h.alerts.length, 1);
  for (let i = 4; i < 12; i++) await h.tick(want, baseStatus({ _raw: { spa_set_point: '90' } }), T0 + i * M);
  assert.equal(h.iaqua.sent.length, 1);
});

test('set_temps is not sent when the spa set point is unknown', async () => {
  const h = harness();
  await h.tick({ pool_heater: null, pool_set_point: 90, pool_pump: null }, baseStatus({ _raw: {} }), T0);
  await h.tick({ pool_heater: null, pool_set_point: 90, pool_pump: null }, baseStatus({ _raw: {} }), T0 + 5 * M);
  assert.equal(h.iaqua.sent.length, 0);
  assert.equal(h.logs.length, 1);
  assert.match(h.logs[0].detail, /spa set point unknown/);
  // Once the controller reports it, the command goes out.
  await h.tick({ pool_heater: null, pool_set_point: 90, pool_pump: null }, baseStatus(), T0 + 6 * M);
  assert.deepEqual(h.iaqua.sent, [{ cmd: 'set_temps', params: { temp1: 102, temp2: 90 } }]);
});

test('unknown actual state (field missing) → never act on a guess', async () => {
  const h = harness();
  const st = baseStatus();
  delete st.pool_heater;
  await h.tick({ pool_heater: 'on', pool_set_point: null, pool_pump: null }, st, T0);
  assert.equal(h.iaqua.sent.length, 0);
});

test('after a spa session the automation re-checks and re-asserts', async () => {
  const h = harness();
  const want = { pool_heater: 'on', pool_set_point: null, pool_pump: null };
  await h.tick(want, baseStatus(), T0);
  await h.tick(want, baseStatus({ pool_heater: 'on' }), T0 + M);
  await h.tick(want, baseStatus({ spa_pump: 'on' }), T0 + 2 * M, { spaBusy: true });
  await h.tick(want, baseStatus(), T0 + 30 * M); // spa over, heater found off
  assert.equal(h.iaqua.sent.length, 2);
  assert.equal(h.logs.filter((l) => l.action === 'manual_override').length, 0);
});

// ── iCal sync ────────────────────────────────────────────────────────────────

const cal = (events) => ['BEGIN:VCALENDAR', 'VERSION:2.0', ...events.flatMap((e) => [
  'BEGIN:VEVENT', `UID:${e.uid}`, `DTSTART;VALUE=DATE:${e.s.replace(/-/g, '')}`, `DTEND;VALUE=DATE:${e.e.replace(/-/g, '')}`,
  `SUMMARY:${e.summary || 'Reserved'}`,
  ...(e.code ? [`DESCRIPTION:Reservation URL: https://www.airbnb.com/hosting/reservations/details/${e.code}\\nPhone Number (Last 4 Digits): 5550`] : []),
  'END:VEVENT',
]), 'END:VCALENDAR'].join('\r\n');

function fakeFetch(map) {
  const calls = [];
  const fn = async (url) => {
    calls.push(url);
    const v = map[url];
    if (v instanceof Error) throw v;
    if (typeof v === 'number') return { ok: false, status: v, text: async () => '' };
    return { ok: true, status: 200, text: async () => v };
  };
  fn.calls = calls;
  return fn;
}
const NOW = Date.parse('2027-01-05T17:00:00Z'); // Jan 5 noon NY
const FEEDS = [{ source: 'airbnb', url: 'https://a.test/cal' }, { source: 'vrbo', url: 'https://v.test/cal' }];

test('sync: inserts new reservations with labels, never phone digits; ignores blocks', async () => {
  const sb = makeFakeSb({ stays: [], automation_log: [] });
  const fetchFn = fakeFetch({
    'https://a.test/cal': cal([{ uid: 'a1@airbnb.com', s: '2027-01-08', e: '2027-01-10', code: 'HMTEST1' }, { uid: 'a2', s: '2027-01-20', e: '2027-01-22', summary: 'Airbnb (Not available)' }]),
    'https://v.test/cal': cal([{ uid: 'v1', s: '2027-02-01', e: '2027-02-04', summary: 'Reserved - Pat' }, { uid: 'v2', s: '2027-02-10', e: '2027-02-12', summary: 'Blocked' }]),
  });
  const r = await syncStays({ sb, now: NOW, tz: TZ, feeds: FEEDS, fetchFn });
  assert.equal(r.changed, true);
  const rows = sb.tables.stays;
  assert.equal(rows.length, 2);
  const a1 = rows.find((x) => x.ical_uid === 'a1@airbnb.com');
  assert.equal(a1.source, 'airbnb');
  assert.equal(a1.label, 'HMTEST1');
  assert.equal(a1.check_in, '2027-01-08');
  assert.equal(a1.check_out, '2027-01-10');
  assert.equal(rows.find((x) => x.ical_uid === 'v1').label, 'Pat');
  assert.ok(!JSON.stringify(sb.tables).includes('5550'));
  assert.equal(sb.tables.automation_log.length, 1);
  assert.equal(sb.tables.automation_log[0].action, 'ical_sync');
  assert.equal(sb.tables.automation_log[0].success, true);
});

test('sync: updates dates/label but never pool_heat/notes; no log when nothing changed', async () => {
  const sb = makeFakeSb({
    stays: [{ id: 5, source: 'airbnb', ical_uid: 'a1', label: 'HMOLD', check_in: '2027-01-08', check_out: '2027-01-10', pool_heat: true, cancelled: false, notes: 'gate code given' }],
    automation_log: [],
  });
  const feed = { 'https://a.test/cal': cal([{ uid: 'a1', s: '2027-01-08', e: '2027-01-11', code: 'HMNEW' }]) };
  await syncStays({ sb, now: NOW, tz: TZ, feeds: [FEEDS[0]], fetchFn: fakeFetch(feed) });
  const row = sb.tables.stays[0];
  assert.equal(row.check_out, '2027-01-11');
  assert.equal(row.label, 'HMNEW');
  assert.equal(row.pool_heat, true);
  assert.equal(row.notes, 'gate code given');
  for (const c of sb.calls.filter((c) => c.table === 'stays' && (c.op === 'update' || c.op === 'insert'))) {
    assert.ok(!('pool_heat' in c.payload) && !('notes' in c.payload), 'sync must never write pool_heat/notes');
  }
  assert.equal(sb.tables.automation_log.length, 1);
  // Same feed again → only last_seen_at, no log.
  const r2 = await syncStays({ sb, now: NOW + H, tz: TZ, feeds: [FEEDS[0]], fetchFn: fakeFetch(feed) });
  assert.equal(r2.changed, false);
  assert.equal(sb.tables.automation_log.length, 1);
  assert.equal(sb.tables.stays[0].last_seen_at, new Date(NOW + H).toISOString());
});

test('sync: future stay missing from a successful fetch → cancelled; past/ongoing not; reappears → restored', async () => {
  const sb = makeFakeSb({
    stays: [
      { id: 1, source: 'vrbo', ical_uid: 'v-future', label: 'Ana', check_in: '2027-01-20', check_out: '2027-01-23', pool_heat: true, cancelled: false },
      { id: 2, source: 'vrbo', ical_uid: 'v-today', label: 'Bo', check_in: '2027-01-05', check_out: '2027-01-07', pool_heat: false, cancelled: false },
      { id: 3, source: 'vrbo', ical_uid: 'v-ongoing', label: 'Cy', check_in: '2027-01-03', check_out: '2027-01-06', pool_heat: false, cancelled: false },
      { id: 4, source: 'airbnb', ical_uid: 'a-other', label: 'HMX', check_in: '2027-01-25', check_out: '2027-01-27', pool_heat: false, cancelled: false },
      { id: 9, source: 'manual', ical_uid: null, label: 'Friends', check_in: '2027-02-01', check_out: '2027-02-03', pool_heat: true, cancelled: false },
    ],
    automation_log: [],
  });
  const empty = cal([{ uid: 'v-unrelated', s: '2027-03-01', e: '2027-03-02', summary: 'Blocked' }]);
  await syncStays({ sb, now: NOW, tz: TZ, feeds: [FEEDS[1]], fetchFn: fakeFetch({ 'https://v.test/cal': empty }) });
  const byId = Object.fromEntries(sb.tables.stays.map((s) => [s.id, s]));
  assert.equal(byId[1].cancelled, true);
  assert.equal(byId[1].pool_heat, true, 'pool_heat kept');
  assert.equal(byId[2].cancelled, true, 'check_in today counts as future (≥ today)');
  assert.equal(byId[3].cancelled, false, 'already checked in → not cancelled');
  assert.equal(byId[4].cancelled, false, 'other feed untouched');
  assert.equal(byId[9].cancelled, false, 'manual untouched');
  assert.match(sb.tables.automation_log[0].detail, /2 cancelled/);

  await syncStays({
    sb, now: NOW + H, tz: TZ, feeds: [FEEDS[1]],
    fetchFn: fakeFetch({ 'https://v.test/cal': cal([{ uid: 'v-future', s: '2027-01-20', e: '2027-01-23', summary: 'Reserved - Ana' }]) }),
  });
  assert.equal(sb.tables.stays.find((s) => s.id === 1).cancelled, false);
  assert.match(sb.tables.automation_log[1].detail, /1 restored/);
});

test('sync: a failed fetch never cancels anything and is logged as failure', async () => {
  for (const bad of [500, new Error('ENOTFOUND'), '<html>maintenance</html>']) {
    const sb = makeFakeSb({
      stays: [{ id: 1, source: 'airbnb', ical_uid: 'a1', label: 'HM1', check_in: '2027-01-20', check_out: '2027-01-23', pool_heat: true, cancelled: false }],
      automation_log: [],
    });
    const r = await syncStays({ sb, now: NOW, tz: TZ, feeds: [FEEDS[0]], fetchFn: fakeFetch({ 'https://a.test/cal': bad }) });
    assert.equal(r.failed, true);
    assert.equal(sb.tables.stays[0].cancelled, false);
    assert.equal(sb.tables.automation_log.length, 1);
    assert.equal(sb.tables.automation_log[0].success, false);
    assert.match(sb.tables.automation_log[0].detail, /airbnb: fetch failed/);
  }
});

test('sync: a calendar with no events at all is suspicious → nothing cancelled', async () => {
  const sb = makeFakeSb({
    stays: [{ id: 1, source: 'airbnb', ical_uid: 'a1', label: 'HM1', check_in: '2027-01-20', check_out: '2027-01-23', pool_heat: true, cancelled: false }],
    automation_log: [],
  });
  await syncStays({ sb, now: NOW, tz: TZ, feeds: [FEEDS[0]], fetchFn: fakeFetch({ 'https://a.test/cal': cal([]) }) });
  assert.equal(sb.tables.stays[0].cancelled, false);
  assert.equal(sb.tables.automation_log[0].success, false);
});

test('sync: one feed failing does not stop the other', async () => {
  const sb = makeFakeSb({ stays: [], automation_log: [] });
  const fetchFn = fakeFetch({ 'https://a.test/cal': 503, 'https://v.test/cal': cal([{ uid: 'v1', s: '2027-02-01', e: '2027-02-03', summary: 'Reserved - Lee' }]) });
  const r = await syncStays({ sb, now: NOW, tz: TZ, feeds: FEEDS, fetchFn });
  assert.equal(r.failed, true);
  assert.equal(sb.tables.stays.length, 1);
});

// ── runAutomation end to end (fake sb) ──────────────────────────────────────

function world({ settings = {}, stays = [], readings = [], timer = 'idle' } = {}) {
  return makeFakeSb({
    owner_settings: [{ id: 1, automation_enabled: false, dry_run: true, pool_target_temp: 90, checkin_ready_time: '16:00:00', morning_ready_time: '08:00:00', checkout_time: '10:00:00', controller_pump_on: '08:30:00', controller_pump_off: '20:00:00', heat_rate_f_per_hr: '2.50', cool_rate_f_per_hr: '0.80', preheat_buffer_minutes: 120, max_preheat_hours: 36, timezone: TZ, last_ical_sync_at: null, automation_state: null, ...settings }],
    stays, pool_readings: readings, automation_log: [], spa_timer: [{ id: 1, state: timer }],
  });
}
const heated = [{ id: 1, source: 'manual', ical_uid: null, label: 'Test', check_in: '2027-01-08', check_out: '2027-01-10', pool_heat: true, cancelled: false }];
const NO_FEEDS = {};

test('runAutomation with DEFAULT settings sends no command and stores a preview', async () => {
  const sb = world({ stays: heated });
  const iaqua = fakeIaqua();
  for (let i = 0; i < 5; i++) {
    await runAutomation({ sb, iaqua, status: baseStatus(), now: ny('2027-01-08', '12:00') + i * M, notifier: fakeNotifier(), env: NO_FEEDS, fetchFn: fakeFetch({}) });
  }
  assert.equal(iaqua.sent.length, 0);
  assert.equal(sb.tables.automation_log.length, 0);
  const st = sb.tables.owner_settings[0].automation_state;
  assert.equal(st.desired.pool_heater, 'on', 'plan is computed');
  assert.match(st.preview.summary, /Heating active/);
  assert.ok(Array.isArray(st.preview.items));
});

test('runAutomation enabled + dry run logs intended commands once, sends nothing', async () => {
  const sb = world({ settings: { automation_enabled: true, dry_run: true }, stays: heated });
  const iaqua = fakeIaqua();
  for (let i = 0; i < 5; i++) {
    await runAutomation({ sb, iaqua, status: baseStatus(), now: ny('2027-01-08', '12:00') + i * M, notifier: fakeNotifier(), env: NO_FEEDS, fetchFn: fakeFetch({}) });
  }
  assert.equal(iaqua.sent.length, 0);
  const logs = sb.tables.automation_log;
  assert.deepEqual(logs.map((l) => l.action).sort(), ['pool_heater_on', 'set_pool_temp']);
  assert.ok(logs.every((l) => l.dry_run === true && l.stay_id === 1));
});

test('runAutomation live: pre-heat sends heater/set point/pump at the right time only', async () => {
  const readings = [{ id: 1, read_at: new Date(ny('2027-01-08', '06:00')).toISOString(), pool_temp: 80, pool_pump: 1 }];
  const sb = world({ settings: { automation_enabled: true, dry_run: false }, stays: heated, readings });
  const iaqua = fakeIaqua();
  const off = baseStatus({ pool_pump: 'off', pool_temp: null });
  // 06:00 reading 80°F, pump off since; at 08:00 est 78.4 → lead 6.64h+... → start ≈ 09:22.
  await runAutomation({ sb, iaqua, status: off, now: ny('2027-01-08', '08:00'), notifier: fakeNotifier(), env: NO_FEEDS, fetchFn: fakeFetch({}) });
  assert.equal(iaqua.sent.length, 0);
  await runAutomation({ sb, iaqua, status: off, now: ny('2027-01-08', '10:00'), notifier: fakeNotifier(), env: NO_FEEDS, fetchFn: fakeFetch({}) });
  assert.deepEqual(iaqua.sent.map((s) => s.cmd), ['set_temps', 'set_pool_pump', 'set_pool_heater']);
  assert.deepEqual(iaqua.sent[0].params, { temp1: 102, temp2: 90 });
  const st = sb.tables.owner_settings[0].automation_state;
  assert.equal(st.exec.pool_heater.attempts, 1);
  assert.ok(st.preheat['1']);
});

test('runAutomation live: heater switched on by hand during the stay is turned off once at checkout', async () => {
  const sb = world({ settings: { automation_enabled: true, dry_run: false }, stays: heated });
  const iaqua = fakeIaqua();
  const run = (status, at) => runAutomation({ sb, iaqua, status, now: at, notifier: fakeNotifier(), env: NO_FEEDS, fetchFn: fakeFetch({}) });
  const heatingByHand = baseStatus({ pool_heater: 'on', pool_set_point: 90, pool_pump: 'on', pool_temp: 90 });
  // Mid-stay: heater already on at 90°F (owner did it) → nothing to send.
  await run(heatingByHand, ny('2027-01-09', '12:00'));
  assert.equal(iaqua.sent.length, 0);
  // Checkout 10:00 on 01-10: before → nothing; after → one heater toggle.
  await run(heatingByHand, ny('2027-01-10', '09:59'));
  assert.equal(iaqua.sent.filter((s) => s.cmd === 'set_pool_heater').length, 0);
  await run(heatingByHand, ny('2027-01-10', '10:01'));
  assert.deepEqual(iaqua.sent.filter((s) => s.cmd === 'set_pool_heater').length, 1);
  // Controller confirms off → done; owner later switches it on by hand → left alone.
  await run(baseStatus({ pool_heater: 'off', pool_pump: 'on' }), ny('2027-01-10', '10:04'));
  for (let i = 0; i < 10; i++) await run(baseStatus({ pool_heater: 'on', pool_pump: 'on' }), ny('2027-01-10', '15:00') + i * M);
  assert.equal(iaqua.sent.filter((s) => s.cmd === 'set_pool_heater').length, 1);
});

test('runAutomation: spa in use (timer active) → no command even when live', async () => {
  const sb = world({ settings: { automation_enabled: true, dry_run: false }, stays: heated, timer: 'active' });
  const iaqua = fakeIaqua();
  await runAutomation({ sb, iaqua, status: baseStatus(), now: ny('2027-01-08', '12:00'), notifier: fakeNotifier(), env: NO_FEEDS, fetchFn: fakeFetch({}) });
  assert.equal(iaqua.sent.length, 0);
  assert.equal(sb.tables.owner_settings[0].automation_state.spaPaused, true);
});

test('runAutomation: spa row changed < 3 min ago (spa just shut down) → no command yet', async () => {
  const sb = world({ settings: { automation_enabled: true, dry_run: false }, stays: heated });
  const now = ny('2027-01-08', '12:00');
  sb.tables.spa_timer[0].updated_at = new Date(now - 60 * 1000).toISOString();
  const iaqua = fakeIaqua();
  await runAutomation({ sb, iaqua, status: baseStatus(), now, notifier: fakeNotifier(), env: NO_FEEDS, fetchFn: fakeFetch({}) });
  assert.equal(iaqua.sent.length, 0);
  await runAutomation({ sb, iaqua, status: baseStatus(), now: now + 3 * M, notifier: fakeNotifier(), env: NO_FEEDS, fetchFn: fakeFetch({}) });
  assert.ok(iaqua.sent.length > 0);
});

test('runAutomation: stays query failure → no command', async () => {
  const sb = world({ settings: { automation_enabled: true, dry_run: false }, stays: heated });
  sb.failOn['stays.select'] = 'timeout';
  const iaqua = fakeIaqua();
  const r = await runAutomation({ sb, iaqua, status: baseStatus(), now: ny('2027-01-08', '12:00'), notifier: fakeNotifier(), env: NO_FEEDS, fetchFn: fakeFetch({}) });
  assert.equal(r.action, 'no_stays');
  assert.equal(iaqua.sent.length, 0);
});

test('runAutomation: iCal sync runs at most every 30 minutes', async () => {
  const sb = world();
  const env = { AIRBNB_ICAL_URL: 'https://a.test/cal' };
  const fetchFn = fakeFetch({ 'https://a.test/cal': cal([]) });
  const t = ny('2027-01-05', '12:00');
  await runAutomation({ sb, iaqua: fakeIaqua(), status: baseStatus(), now: t, notifier: fakeNotifier(), env, fetchFn });
  assert.equal(fetchFn.calls.length, 1);
  assert.equal(sb.tables.owner_settings[0].last_ical_sync_at, new Date(t).toISOString());
  await runAutomation({ sb, iaqua: fakeIaqua(), status: baseStatus(), now: t + 29 * M, notifier: fakeNotifier(), env, fetchFn });
  assert.equal(fetchFn.calls.length, 1);
  await runAutomation({ sb, iaqua: fakeIaqua(), status: baseStatus(), now: t + 30 * M, notifier: fakeNotifier(), env, fetchFn });
  assert.equal(fetchFn.calls.length, 2);
});

test('runAutomation: not-responding alert goes through notifier with email + automation tag', async () => {
  const sb = world({ settings: { automation_enabled: true, dry_run: false }, stays: heated });
  const iaqua = fakeIaqua();
  const notifier = fakeNotifier();
  const st = baseStatus({ pool_set_point: 90 }); // heater never comes on
  for (let i = 0; i <= 8; i++) {
    await runAutomation({ sb, iaqua, status: st, now: ny('2027-01-08', '12:00') + i * M, notifier, env: NO_FEEDS, fetchFn: fakeFetch({}) });
  }
  assert.equal(iaqua.sent.length, 4); // 0, 2, 4 min, then it keeps going every 3 min (7)
  assert.equal(notifier.alerts.length, 1);
  assert.equal(notifier.alerts[0].email, true);
  assert.equal(notifier.alerts[0].tag, 'automation');
});

test('pool pump ON keeps retrying every 3 min after 3 failures, with one alert', async () => {
  const h = harness(LIVE, { iaqua: fakeIaqua({ fail: true }) });
  const want = { pool_heater: null, pool_set_point: null, pool_pump: 'on' };
  const st = baseStatus({ pool_pump: 'off' });
  for (let i = 0; i <= 30; i++) await h.tick(want, st, T0 + i * M);
  // attempts at 0, 2, 4 (2-min gap), then every 3 min: 7, 10, …, 28 → 3 + 8
  assert.equal(h.iaqua.sent.length, 11);
  assert.equal(h.alerts.length, 1);
  assert.match(h.alerts[0].title, /pool pump not responding yet/);
  assert.equal(h.logs.filter((l) => /gave up/.test(l.detail)).length, 0);
  // Once it takes, it's achieved and quiet.
  await h.tick(want, baseStatus({ pool_pump: 'on' }), T0 + 31 * M);
  assert.equal(h.state.exec.pool_pump.achieved, true);
});

test('runAutomation: owner pause sends nothing until it ends, then re-checks from scratch', async () => {
  const until = new Date(ny('2027-01-08', '12:00') + 60 * M).toISOString();
  const sb = world({ settings: { automation_enabled: true, dry_run: false, automation_hold_until: until }, stays: heated });
  const iaqua = fakeIaqua();
  const off = baseStatus({ pool_heater: 'off' });
  const r = await runAutomation({ sb, iaqua, status: off, now: ny('2027-01-08', '12:00'), notifier: fakeNotifier(), env: NO_FEEDS, fetchFn: fakeFetch({}) });
  assert.equal(r.action, 'held');
  assert.equal(iaqua.sent.length, 0);
  assert.equal(sb.tables.owner_settings[0].automation_state.held, true);
  // After the pause: heater wanted on → sent, and the end of the pause is logged.
  await runAutomation({ sb, iaqua, status: off, now: ny('2027-01-08', '13:01'), notifier: fakeNotifier(), env: NO_FEEDS, fetchFn: fakeFetch({}) });
  assert.ok(iaqua.sent.some((s) => s.cmd === 'set_pool_heater'));
  assert.ok(sb.tables.automation_log.some((l) => l.action === 'owner_hold'));
  assert.equal(sb.tables.owner_settings[0].automation_state.held, false);
});
