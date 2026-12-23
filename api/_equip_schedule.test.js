import { test } from 'node:test';
import assert from 'node:assert/strict';
import { wantedPumpSchedule, runPumpSchedule, MAX_SENDS } from './_equip_schedule.js';
import { normalizeSettings, zonedToUtc } from './_heat_plan.js';

const TZ = 'America/New_York';
const M = 60 * 1000;
const ny = (d, t) => zonedToUtc(d, t, TZ);
const EPS = ['r-api-v2', 'p-api-v2'];
const LIVE = normalizeSettings({ automation_enabled: true, dry_run: false });
const STAY = { id: 33, pool_heat: true, cancelled: false, check_in: '2027-01-10', check_out: '2027-01-14' };

// Fake equipment: { pump: [start, stop] }, edits applied per mode.
//   mode 'ok'       → applied, answered OK
//   mode '502'      → applied, answered 502
//   mode 'never'    → not applied, answered 502
//   mode 'offline'  → every read answers device_status Offline
function equipment(mode = 'ok', start = '08:00') {
  const e = { start, stop: '20:00', mode, sends: 0 };
  const list = () => ({ is_error: false, count: 2, totalCount: 2, scheduleList: [
    { id: 0, deviceId: 1, startHrs: +e.start.slice(0, 2), startMins: +e.start.slice(3), stopHrs: +e.stop.slice(0, 2), stopMins: +e.stop.slice(3), scheduleDays: 'AllDays' },
    { id: 3, deviceId: 13, startHrs: 17, startMins: 45, stopHrs: 23, stopMins: 0, scheduleDays: 'AllDays' },
  ] });
  e.callVia = async (ep, cmd, p) => {
    if (e.mode === 'offline') return { device_status: 'Offline', is_error: true, response: 'Offline' };
    if (cmd === 'get_schedule_list') return Number(p.pageNum) === 0 ? list() : { count: 0, scheduleList: [] };
    if (cmd === 'do_schedule_operation') {
      e.sends++;
      assert.equal(p.scheduleId, '0'); assert.equal(p.deviceId, 1); assert.equal(p.scheduleDays, 'AllDays');
      if (e.mode !== 'never') e.start = `${String(p.startHrs).padStart(2, '0')}:${String(p.startMins).padStart(2, '0')}`;
      if (e.mode === 'ok') return list();
      throw new Error('iAqualink command "do_schedule_operation" failed: 502 {"message": "Internal server error"}');
    }
    throw new Error('unexpected ' + cmd);
  };
  return e;
}
function rig(eq, settings = LIVE, stays = [STAY]) {
  const state = {};
  const logs = [];
  const alerts = [];
  const tick = (now) => runPumpSchedule({ stays, settings, state, now, callVia: eq.callVia, endpointIds: EPS,
    log: async (l) => logs.push(l), alert: async (a) => alerts.push(a), sleep: async () => {} });
  return { state, logs, alerts, tick };
}

test('wanted schedule: heated from noon the day before check-in until checkout time', () => {
  const w = (d, t) => wantedPumpSchedule({ stays: [STAY], settings: LIVE, now: ny(d, t) });
  assert.equal(w('2027-01-09', '11:59').mode, 'normal');
  assert.deepEqual([w('2027-01-09', '12:00').mode, w('2027-01-09', '12:00').start, w('2027-01-09', '12:00').stop], ['heated', '04:00', '20:00']);
  assert.equal(w('2027-01-14', '09:59').mode, 'heated');
  assert.deepEqual([w('2027-01-14', '10:00').mode, w('2027-01-14', '10:00').start], ['normal', '08:00']);
  assert.equal(wantedPumpSchedule({ stays: [{ ...STAY, pool_heat: false }], settings: LIVE, now: ny('2027-01-12', '12:00') }).mode, 'normal');
  assert.equal(wantedPumpSchedule({ stays: [{ ...STAY, cancelled: true }], settings: LIVE, now: ny('2027-01-12', '12:00') }).mode, 'normal');
});

test('happy path: one send, confirmed on the next check, then quiet', async () => {
  const eq = equipment('ok');
  const r = rig(eq);
  const t0 = ny('2027-01-09', '12:00');
  assert.equal((await r.tick(t0)).action, 'sent');
  assert.equal((await r.tick(t0 + M)).action, 'wait');
  assert.equal((await r.tick(t0 + 3 * M)).action, 'confirmed');
  for (let i = 4; i < 120; i++) await r.tick(t0 + i * M);
  assert.equal(eq.sends, 1);
  assert.equal(r.alerts.length, 0);
  assert.equal(r.state.pumpSchedule.confirmed, true);
  assert.ok(r.logs.some((l) => /confirmed on the equipment: Filter Pump 4:00 AM – 8:00 PM \(after 1 send\)/.test(l.detail)));
});

test('502 that actually worked: re-check confirms it, nothing re-sent, no alert', async () => {
  const eq = equipment('502');
  const r = rig(eq);
  const t0 = ny('2027-01-09', '12:00');
  await r.tick(t0);
  assert.ok(r.logs.some((l) => /may still apply — will re-check/.test(l.detail)));
  for (let i = 1; i < 60; i++) await r.tick(t0 + i * M);
  assert.equal(eq.sends, 1);
  assert.equal(r.alerts.length, 0);
  assert.equal(r.state.pumpSchedule.confirmed, true);
});

test('never takes: 3 sends with 2 re-checks between, then ONE alert, re-send every 30 min, "confirmed" alert when it finally takes', async () => {
  const eq = equipment('never');
  const r = rig(eq);
  const t0 = ny('2027-01-09', '12:00');
  for (let i = 0; i <= 20; i++) await r.tick(t0 + i * M);
  assert.equal(eq.sends, MAX_SENDS);            // sends at 0, 6, 12 min
  assert.equal(r.alerts.length, 1);             // after the 2 checks at 15, 18
  assert.match(r.alerts[0].title, /NOT changed/);
  for (let i = 21; i <= 40; i++) await r.tick(t0 + i * M);
  assert.equal(eq.sends, MAX_SENDS);            // next re-send ≥ 30 min after the last
  for (let i = 41; i <= 50; i++) await r.tick(t0 + i * M);
  assert.equal(eq.sends, MAX_SENDS + 1);
  assert.equal(r.alerts.length, 1);             // no repeat alert
  eq.mode = 'ok'; eq.start = '04:00';           // e.g. it finally applied / set by hand
  for (let i = 51; i <= 60; i++) await r.tick(t0 + i * M);
  assert.equal(r.alerts.length, 2);
  assert.match(r.alerts[1].title, /confirmed/);
});

test('controller offline: nothing sent; alert after 45 min; sends once it is back', async () => {
  const eq = equipment('offline');
  const r = rig(eq);
  const t0 = ny('2027-01-09', '12:00');
  for (let i = 0; i <= 44; i++) await r.tick(t0 + i * M);
  assert.equal(eq.sends, 0);
  assert.equal(r.alerts.length, 0);
  for (let i = 45; i <= 47; i++) await r.tick(t0 + i * M);
  assert.equal(r.alerts.length, 1);
  assert.match(r.alerts[0].body, /could not be reached/);
  eq.mode = 'ok';
  for (let i = 48; i <= 60; i++) await r.tick(t0 + i * M);
  assert.equal(eq.sends, 1);
  assert.equal(r.state.pumpSchedule.confirmed, true);
  assert.equal(r.alerts.length, 2); // "confirmed"
});

test('already in place → confirmed with no send', async () => {
  const eq = equipment('ok', '04:00');
  const r = rig(eq);
  await r.tick(ny('2027-01-11', '12:00'));
  assert.equal(eq.sends, 0);
  assert.equal(r.state.pumpSchedule.confirmed, true);
  assert.ok(r.logs.some((l) => /already set/.test(l.detail)));
});

test('changed by hand after confirmation → one alert, left alone until the wanted schedule changes', async () => {
  const eq = equipment('ok');
  const r = rig(eq);
  const t0 = ny('2027-01-09', '12:00');
  for (let i = 0; i <= 5; i++) await r.tick(t0 + i * M);
  assert.equal(r.state.pumpSchedule.confirmed, true);
  eq.start = '06:00';                                    // owner edits in the app
  await r.tick(t0 + 7 * 60 * M);                         // 6-hour re-verify
  assert.equal(r.alerts.length, 1);
  assert.match(r.alerts[0].title, /changed by hand/);
  for (let i = 0; i < 20; i++) await r.tick(t0 + 14 * 60 * M + i * M);
  assert.equal(eq.sends, 1);
  // Checkout: wanted becomes normal 08:00 → acts again.
  const co = ny('2027-01-14', '10:00');
  for (let i = 0; i <= 5; i++) await r.tick(co + i * M);
  assert.equal(eq.start, '08:00');
  assert.equal(r.state.pumpSchedule.confirmed, true);
});

test('checkout restores the normal schedule', async () => {
  const eq = equipment('ok', '04:00');
  const r = rig(eq);
  await r.tick(ny('2027-01-13', '12:00'));
  const co = ny('2027-01-14', '10:00');
  for (let i = 0; i <= 5; i++) await r.tick(co + i * M);
  assert.equal(eq.start, '08:00');
  assert.ok(r.logs.some((l) => /wanted: Filter Pump 8:00 AM – 8:00 PM \(normal\)/.test(l.detail)));
});

test('dry run logs once and sends nothing; disabled does nothing', async () => {
  const eq = equipment('ok');
  const r = rig(eq, normalizeSettings({ automation_enabled: true, dry_run: true }));
  for (let i = 0; i < 30; i++) await r.tick(ny('2027-01-09', '12:00') + i * M);
  assert.equal(eq.sends, 0);
  assert.equal(r.logs.filter((l) => l.dry_run).length, 1);
  const off = rig(eq, normalizeSettings({ automation_enabled: true, dry_run: false, pump_schedule_enabled: false }));
  assert.equal((await off.tick(ny('2027-01-09', '12:00'))).action, 'disabled');
});

test('no single pump schedule → one alert, nothing sent', async () => {
  const eq = equipment('ok');
  const r = rig(eq, normalizeSettings({ automation_enabled: true, dry_run: false, pump_schedule_device_id: 99 }));
  for (let i = 0; i < 10; i++) await r.tick(ny('2027-01-09', '12:00') + i * M);
  assert.equal(eq.sends, 0);
  assert.equal(r.alerts.length, 1);
});
