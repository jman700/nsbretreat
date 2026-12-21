import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  planAt, zonedToUtc, localDate, leadMs, estimateTemp, normalizeSettings, buildPeriods, fmtTime, fmtDay,
} from './_heat_plan.js';

const TZ = 'America/New_York';
const H = 3600 * 1000;
const M = 60 * 1000;
const ny = (d, t) => zonedToUtc(d, t, TZ);
// DB-shaped settings row (times as Postgres returns them, numerics as strings).
const SETTINGS = {
  automation_enabled: false, dry_run: true, pool_target_temp: 90,
  checkin_ready_time: '16:00:00', morning_ready_time: '08:00:00', checkout_time: '10:00:00',
  controller_pump_on: '08:30:00', controller_pump_off: '20:00:00',
  heat_rate_f_per_hr: '2.50', cool_rate_f_per_hr: '0.80', preheat_buffer_minutes: 120,
  max_preheat_hours: 36, timezone: TZ,
};
const stay = (id, check_in, check_out, over = {}) => ({ id, check_in, check_out, pool_heat: true, cancelled: false, ...over });

// ── Time zone ────────────────────────────────────────────────────────────────

test('zonedToUtc: EST and EDT offsets', () => {
  assert.equal(new Date(ny('2027-01-08', '16:00')).toISOString(), '2027-01-08T21:00:00.000Z');
  assert.equal(new Date(ny('2027-07-08', '16:00')).toISOString(), '2027-07-08T20:00:00.000Z');
});

test('zonedToUtc: spring-forward gap → one hour later; fall-back ambiguity → first occurrence', () => {
  // 2027-03-14 02:30 does not exist in New York.
  assert.equal(new Date(ny('2027-03-14', '02:30')).toISOString(), '2027-03-14T07:30:00.000Z'); // 03:30 EDT
  // 2027-11-07 01:30 happens twice; first is EDT.
  assert.equal(new Date(ny('2027-11-07', '01:30')).toISOString(), '2027-11-07T05:30:00.000Z');
  // Just around the transitions.
  assert.equal(new Date(ny('2027-03-14', '08:00')).toISOString(), '2027-03-14T12:00:00.000Z');
  assert.equal(new Date(ny('2027-03-13', '08:00')).toISOString(), '2027-03-13T13:00:00.000Z');
  assert.equal(new Date(ny('2027-11-07', '08:00')).toISOString(), '2027-11-07T13:00:00.000Z');
  assert.equal(new Date(ny('2027-11-06', '08:00')).toISOString(), '2027-11-06T12:00:00.000Z');
});

test('localDate and formatting in the property time zone', () => {
  assert.equal(localDate(Date.parse('2027-01-09T03:00:00Z'), TZ), '2027-01-08');
  assert.equal(fmtTime(ny('2027-01-08', '02:10'), TZ), '2:10 AM');
  assert.equal(fmtTime(ny('2027-01-08', '16:00'), TZ), '4:00 PM');
  assert.equal(fmtTime(ny('2027-01-08', '00:05'), TZ), '12:05 AM');
  assert.equal(fmtDay(ny('2027-01-08', '12:00'), TZ), 'Fri Jan 8');
});

// ── Lead / temperature ───────────────────────────────────────────────────────

test('leadMs: deficit / rate + buffer, capped; unknown temp → cap', () => {
  const s = normalizeSettings(SETTINGS);
  assert.equal(leadMs(s, 80), 6 * H);       // 10°F / 2.5 = 4h + 2h buffer
  assert.equal(leadMs(s, 95), 2 * H);       // above target → buffer only
  assert.equal(leadMs(s, 0), 36 * H);       // capped
  assert.equal(leadMs(s, null), 36 * H);    // no reading
  assert.equal(leadMs({ ...s, heat_rate_f_per_hr: 0 }, 80), 36 * H);
});

test('estimateTemp: pump-on live reading, cooling while off, stale → null', () => {
  const s = normalizeSettings(SETTINGS);
  const now = Date.parse('2027-01-08T12:00:00Z');
  assert.equal(estimateTemp({ lastPumpReading: { read_at: new Date(now).toISOString(), pool_temp: 84 }, pumpOnNow: true, now, settings: s }), 84);
  const tenHoursAgo = new Date(now - 10 * H).toISOString();
  assert.equal(estimateTemp({ lastPumpReading: { read_at: tenHoursAgo, pool_temp: 90 }, pumpOnNow: false, now, settings: s }), 82);
  assert.equal(estimateTemp({ lastPumpReading: { read_at: new Date(now - 40 * H).toISOString(), pool_temp: 90 }, pumpOnNow: false, now, settings: s }), null);
  assert.equal(estimateTemp({ lastPumpReading: null, pumpOnNow: false, now, settings: s }), null);
  assert.equal(estimateTemp({ lastPumpReading: { read_at: tenHoursAgo, pool_temp: null }, pumpOnNow: false, now, settings: s }), null);
});

// ── Arrival pre-heat ─────────────────────────────────────────────────────────

test('arrival pre-heat starts at arrival − lead(estTemp); heater + set point + pump', () => {
  const stays = [stay(1, '2027-01-08', '2027-01-10')];
  // est 80 → lead 6h → start 10:00 for 16:00.
  const before = planAt({ stays, settings: SETTINGS, now: ny('2027-01-08', '09:59'), estTemp: 80 });
  assert.equal(before.heating, false);
  assert.equal(before.pumpOn, false);
  assert.equal(before.setPoint, null);
  const at = planAt({ stays, settings: SETTINGS, now: ny('2027-01-08', '10:00'), estTemp: 80 });
  assert.equal(at.heating, true);
  assert.equal(at.pumpOn, true);
  assert.equal(at.setPoint, 90);
  assert.equal(at.stayId, 1);
  assert.deepEqual(Object.keys(at.state.preheat), ['1']);
});

test('pre-heat latch: once started it does not un-start when the estimate improves', () => {
  const stays = [stay(1, '2027-01-08', '2027-01-10')];
  const first = planAt({ stays, settings: SETTINGS, now: ny('2027-01-08', '10:00'), estTemp: 80 });
  // Pool warmed fast: lead is now 2h (start would be 14:00), but we're latched.
  const later = planAt({ stays, settings: SETTINGS, now: ny('2027-01-08', '11:00'), estTemp: 95, state: first.state });
  assert.equal(later.heating, true);
  assert.equal(later.pumpOn, true, 'pump window is latched too');
  // Without the latch it would have stopped.
  const fresh = planAt({ stays, settings: SETTINGS, now: ny('2027-01-08', '11:00'), estTemp: 95 });
  assert.equal(fresh.heating, false);
});

test('no usable reading → max lead (36h)', () => {
  const stays = [stay(1, '2027-01-08', '2027-01-10')];
  const arrival = ny('2027-01-08', '16:00');
  assert.equal(planAt({ stays, settings: SETTINGS, now: arrival - 36 * H - M, estTemp: null }).heating, false);
  assert.equal(planAt({ stays, settings: SETTINGS, now: arrival - 36 * H, estTemp: null }).heating, true);
});

test('stay added after the arrival deadline is heated immediately', () => {
  const stays = [stay(1, '2027-01-08', '2027-01-10')];
  const p = planAt({ stays, settings: SETTINGS, now: ny('2027-01-08', '18:00'), estTemp: 90 });
  assert.equal(p.heating, true);
  assert.equal(p.pumpOn, false); // next deadline (Jan 9 08:00) window not open yet
});

// ── Mornings ─────────────────────────────────────────────────────────────────

test('morning pump windows: deadline − lead until the deadline, heater stays on all stay', () => {
  const stays = [stay(1, '2027-01-08', '2027-01-11')];
  // Overnight, est 85 → lead 2h + 2h = 4h → window 04:00–08:00 on Jan 9.
  const night = planAt({ stays, settings: SETTINGS, now: ny('2027-01-09', '03:59'), estTemp: 85 });
  assert.equal(night.heating, true);
  assert.equal(night.pumpOn, false);
  const open = planAt({ stays, settings: SETTINGS, now: ny('2027-01-09', '04:00'), estTemp: 85, state: night.state });
  assert.equal(open.pumpOn, true);
  const closed = planAt({ stays, settings: SETTINGS, now: ny('2027-01-09', '08:00'), estTemp: 90, state: open.state });
  assert.equal(closed.pumpOn, false, 'window ends at the deadline');
  assert.equal(closed.heating, true);
  assert.deepEqual(closed.state.pumpWindows, {}, 'past windows pruned');
});

test('checkout morning has a pump window; heating ends at checkout time', () => {
  const stays = [stay(1, '2027-01-08', '2027-01-10')];
  const p = planAt({ stays, settings: SETTINGS, now: ny('2027-01-10', '06:30'), estTemp: 86 });
  assert.equal(p.pumpOn, true); // checkout-morning 08:00 deadline, lead 3.6h
  assert.equal(planAt({ stays, settings: SETTINGS, now: ny('2027-01-10', '09:59'), estTemp: 90 }).heating, true);
  const after = planAt({ stays, settings: SETTINGS, now: ny('2027-01-10', '10:00'), estTemp: 90 });
  assert.equal(after.heating, false);
  assert.equal(after.pumpOn, false);
  assert.deepEqual(after.state.preheat, {}, 'latch pruned after the period');
});

test('deadlines per stay: arrival + each following morning through checkout morning', () => {
  const s = normalizeSettings(SETTINGS);
  const [p] = buildPeriods([stay(1, '2027-01-08', '2027-01-11')], s);
  assert.deepEqual(p.deadlines.map((d) => [d.kind, new Date(d.at).toISOString()]), [
    ['arrival', '2027-01-08T21:00:00.000Z'],
    ['morning', '2027-01-09T13:00:00.000Z'],
    ['morning', '2027-01-10T13:00:00.000Z'],
    ['morning', '2027-01-11T13:00:00.000Z'],
  ]);
  assert.equal(new Date(p.end).toISOString(), '2027-01-11T15:00:00.000Z');
});

// ── Back-to-back ─────────────────────────────────────────────────────────────

test('back-to-back heated stays merge: no gap between checkout and next arrival', () => {
  const stays = [stay(1, '2027-01-08', '2027-01-10'), stay(2, '2027-01-10', '2027-01-12')];
  const s = normalizeSettings(SETTINGS);
  const periods = buildPeriods(stays, s);
  assert.equal(periods.length, 1);
  assert.deepEqual(periods[0].stays, [1, 2]);
  const mid = planAt({ stays, settings: SETTINGS, now: ny('2027-01-10', '12:00'), estTemp: 90 });
  assert.equal(mid.heating, true);
  assert.equal(mid.stayId, 2);
  // Second arrival still gets its pump window (lead 2h at target).
  assert.equal(planAt({ stays, settings: SETTINGS, now: ny('2027-01-10', '14:00'), estTemp: 90, state: mid.state }).pumpOn, true);
  assert.equal(planAt({ stays, settings: SETTINGS, now: ny('2027-01-12', '10:00'), estTemp: 90 }).heating, false);
});

test('stays with a free night in between are separate periods (heating off in the gap)', () => {
  const stays = [stay(1, '2027-01-08', '2027-01-10'), stay(2, '2027-01-11', '2027-01-13')];
  assert.equal(buildPeriods(stays, normalizeSettings(SETTINGS)).length, 2);
  const gap = planAt({ stays, settings: SETTINGS, now: ny('2027-01-10', '12:00'), estTemp: 90 });
  assert.equal(gap.heating, false);
});

test('cancelled and unpaid stays are ignored', () => {
  const stays = [stay(1, '2027-01-08', '2027-01-10', { cancelled: true }), stay(2, '2027-01-08', '2027-01-10', { pool_heat: false })];
  const p = planAt({ stays, settings: SETTINGS, now: ny('2027-01-08', '15:00'), estTemp: 70 });
  assert.equal(p.heating, false);
  assert.equal(p.preview.items.length, 0);
});

// ── DST ──────────────────────────────────────────────────────────────────────

test('spring-forward stay: deadlines land on local wall-clock times', () => {
  const s = normalizeSettings(SETTINGS);
  const [p] = buildPeriods([stay(1, '2027-03-13', '2027-03-15')], s);
  assert.deepEqual(p.deadlines.map((d) => new Date(d.at).toISOString()), [
    '2027-03-13T21:00:00.000Z', // 16:00 EST
    '2027-03-14T12:00:00.000Z', // 08:00 EDT (DST began 02:00)
    '2027-03-15T12:00:00.000Z',
  ]);
  // Window on the transition night: est 85 → lead 4h → 04:00 EDT = 08:00Z.
  assert.equal(planAt({ stays: [stay(1, '2027-03-13', '2027-03-15')], settings: SETTINGS, now: Date.parse('2027-03-14T07:59:00Z'), estTemp: 85 }).pumpOn, false);
  assert.equal(planAt({ stays: [stay(1, '2027-03-13', '2027-03-15')], settings: SETTINGS, now: Date.parse('2027-03-14T08:00:00Z'), estTemp: 85 }).pumpOn, true);
});

test('fall-back stay: morning after the change is 08:00 EST; checkout 10:00 EST', () => {
  const s = normalizeSettings(SETTINGS);
  const [p] = buildPeriods([stay(1, '2027-11-06', '2027-11-08')], s);
  assert.deepEqual(p.deadlines.map((d) => new Date(d.at).toISOString()), [
    '2027-11-06T20:00:00.000Z', // 16:00 EDT
    '2027-11-07T13:00:00.000Z', // 08:00 EST
    '2027-11-08T13:00:00.000Z',
  ]);
  assert.equal(new Date(p.end).toISOString(), '2027-11-08T15:00:00.000Z');
  // The 25-hour night: lead 4h before 08:00 EST = 04:00 EST = 09:00Z.
  const stays = [stay(1, '2027-11-06', '2027-11-08')];
  assert.equal(planAt({ stays, settings: SETTINGS, now: Date.parse('2027-11-07T08:59:00Z'), estTemp: 85 }).pumpOn, false);
  assert.equal(planAt({ stays, settings: SETTINGS, now: Date.parse('2027-11-07T09:00:00Z'), estTemp: 85 }).pumpOn, true);
});

// ── Preview ──────────────────────────────────────────────────────────────────

test('preview lists pre-heat, morning pump windows and the end, in local time', () => {
  const stays = [stay(7, '2027-01-08', '2027-01-10')];
  // est 66 → 24/2.5 = 9.6h + 2h = 11.6h → pre-heat ~4:24 AM → shown ~4:25 AM.
  const p = planAt({ stays, settings: SETTINGS, now: ny('2027-01-07', '12:00'), estTemp: 66 });
  const texts = p.preview.items.map((i) => i.text);
  assert.equal(texts[0], 'Fri Jan 8: pre-heat starts ~4:25 AM for 4:00 PM arrival');
  // Morning: modeled cooling from 20:00 → 12h × 0.8 = 9.6°F → 3.84h + 2h → ~2:10 AM.
  assert.equal(texts[1], 'Sat Jan 9: pump on ~2:10 AM for 8:00 AM');
  assert.equal(texts[2], 'Sun Jan 10: pump on ~2:10 AM for 8:00 AM');
  assert.match(texts[3], /^Sun Jan 10: heating ends 10:00 AM \(checkout\)/);
  assert.equal(p.preview.est_temp, 66);
  assert.match(p.preview.summary, /^Idle\./);
});

test('preview while heating says so; pre-heat that would start the day before names the day', () => {
  const stays = [stay(7, '2027-01-08', '2027-01-10')];
  const p = planAt({ stays, settings: SETTINGS, now: ny('2027-01-06', '12:00'), estTemp: null });
  assert.equal(p.preview.items[0].text, 'Fri Jan 8: pre-heat starts ~4:00 AM Thu Jan 7 for 4:00 PM arrival');
  const h = planAt({ stays, settings: SETTINGS, now: ny('2027-01-08', '12:00'), estTemp: 85 });
  assert.match(h.preview.summary, /^Heating active \(stay #7\): heater on, set point 90°F, pump forced on/);
});
