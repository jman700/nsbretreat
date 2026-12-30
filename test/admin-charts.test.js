// Unit tests for the pure helpers in js/admin-charts.js (window.ownerCharts.core).
// The browser file is a classic script; importing it here just runs it, which sets
// globalThis.ownerCharts without touching the DOM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../js/admin-charts.js';

const core = globalThis.ownerCharts.core;
const MIN = 60000;
const HOUR = 3600000;
const DAY = 86400000;
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg || ''} expected ${b} ± ${tol}, got ${a}`);

// Mirror of the SQL pool_readings_series(): per-minute rows -> RPC-shaped bucket rows
// (numbers as strings, like a numeric column can arrive).
function bucketize(rows, bucketMin) {
  const groups = new Map();
  for (const r of rows) {
    const t = core.bucketStart(Date.parse(r.read_at), bucketMin);
    if (!groups.has(t)) groups.set(t, []);
    groups.get(t).push(r);
  }
  const avg = (xs) => (xs.length ? (xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(2) : null);
  return [...groups.entries()].sort((a, b) => a[0] - b[0]).map(([t, rs]) => {
    const poolOn = rs.filter((r) => r.pool_pump === 1 && r.pool_temp != null);
    const sets = rs.filter((r) => r.pool_set_point != null);
    return {
      bucket_start: new Date(t).toISOString(),
      readings: rs.length,
      online_readings: rs.length,
      pool_temp: avg(poolOn.map((r) => r.pool_temp)),
      pool_temp_readings: poolOn.length,
      air_temp: avg(rs.map((r) => r.air_temp)),
      pool_set_point: sets.length ? sets[sets.length - 1].pool_set_point : null,
      pool_pump_minutes: rs.filter((r) => r.pool_pump === 1).length,
      pool_pump_fraction: (rs.filter((r) => r.pool_pump === 1).length / rs.length).toFixed(3),
      pool_heater_firing_minutes: rs.filter((r) => r.pool_heater === 1).length,
      pool_heater_enabled_minutes: rs.filter((r) => r.pool_heater === 1 || r.pool_heater === 3).length,
      spa_pump_minutes: rs.filter((r) => r.spa_pump === 1).length,
      spa_heater_minutes: rs.filter((r) => r.spa_heater === 1).length,
      spa_temp: null,
    };
  });
}

// Simulated pool: pump on 08:30–20:00 New York, heater firing 09:00–12:00, heat-up 2.4 °F/hr,
// cool-down 0.5 °F/hr with the pump off, flat otherwise. The sensor reads stale pipe water (70 °F)
// for the first 5 minutes after the pump starts, and whole °F like the controller.
function simulate({ days = 3, heatRate = 2.4, coolRate = 0.5, spaNight = -1, startTemp = 80 } = {}) {
  const rows = [];
  const start = core.nyToUtc(2027, 1, 4, 8, 0);
  let T = startTemp;
  let pumpOnAt = null;
  for (let t = start; t < start + days * DAY; t += MIN) {
    const p = core.nyParts(t);
    const mod = p.hour * 60 + p.minute;
    const pump = mod >= 510 && mod < 1200 ? 1 : 0;
    const heater = mod >= 540 && mod < 720 ? 1 : 0;
    if (pump && pumpOnAt === null) pumpOnAt = t;
    if (!pump) pumpOnAt = null;
    const night = Math.floor((t - start) / DAY);
    const spa = night === spaNight && mod >= 1260 && mod < 1320 ? 1 : 0;
    rows.push({
      read_at: new Date(t).toISOString(),
      pool_pump: pump,
      pool_heater: heater ? 1 : pump ? 3 : 0,
      pool_temp: pump ? (t - pumpOnAt < 5 * MIN ? 70 : Math.round(T)) : 70,
      air_temp: 65,
      pool_set_point: 90,
      spa_pump: spa,
      spa_heater: spa,
    });
    T += (heater ? heatRate : pump ? 0 : -coolRate) / 60;
  }
  return rows;
}

// ── time helpers ────────────────────────────────────────────────────────────
test('nyToUtc / nyOffsetMin handle EST, EDT and both DST switches', () => {
  assert.equal(core.nyToUtc(2026, 12, 21, 0, 0), Date.UTC(2026, 11, 21, 5, 0));
  assert.equal(core.nyToUtc(2027, 7, 1, 0, 0), Date.UTC(2027, 6, 1, 4, 0));
  assert.equal(core.nyOffsetMin(Date.UTC(2026, 11, 21, 12)), -300);
  assert.equal(core.nyOffsetMin(Date.UTC(2027, 6, 1, 12)), -240);
  // 2027-03-14: clocks jump 02:00 EST -> 03:00 EDT; 2027-11-07: 02:00 EDT -> 01:00 EST
  assert.equal(core.nyToUtc(2027, 3, 14, 0, 0), Date.UTC(2027, 2, 14, 5, 0));
  assert.equal(core.nyToUtc(2027, 3, 14, 4, 0), Date.UTC(2027, 2, 14, 8, 0));
  assert.equal(core.nyToUtc(2027, 11, 7, 0, 0), Date.UTC(2027, 10, 7, 4, 0));
  assert.equal(core.nyToUtc(2027, 11, 7, 12, 0), Date.UTC(2027, 10, 7, 17, 0));
  // day overflow rolls into the next month
  assert.equal(core.nyToUtc(2026, 12, 32, 0, 0), core.nyToUtc(2027, 1, 1, 0, 0));
  const p = core.nyParts(Date.UTC(2026, 11, 22, 0, 59));
  assert.deepEqual([p.year, p.month, p.day, p.hour, p.minute, p.weekday], [2026, 12, 21, 19, 59, 'Mon']);
});

test('date strings and formatting are New York local', () => {
  assert.equal(core.nyDateStr(Date.UTC(2026, 11, 22, 3, 0)), '2026-12-21');
  assert.equal(core.dateStrToMs('2026-12-21'), Date.UTC(2026, 11, 21, 5, 0));
  assert.equal(core.addDaysStr('2026-12-31', 1), '2027-01-01');
  assert.equal(core.addDaysStr('2027-03-01', -1), '2027-02-28');
  const now = Date.UTC(2026, 11, 22, 15, 0); // Dec 22, 10:00 AM EST
  assert.equal(core.fmtWhen(Date.UTC(2026, 11, 22, 14, 5), now), '9:05 AM');
  assert.equal(core.fmtWhen(Date.UTC(2026, 11, 22, 0, 59), now), 'yesterday 7:59 PM');
  assert.equal(core.fmtWhen(Date.UTC(2026, 11, 19, 20, 0), now), 'Dec 19, 3:00 PM');
  assert.equal(core.fmtStayDates('2026-12-22', '2026-12-24'), 'Dec 22 \u2013 24');
  assert.equal(core.fmtStayDates('2026-12-30', '2027-01-02'), 'Dec 30 \u2013 Jan 2');
});

test('bucketStart aligns like the SQL date_bin (UTC multiples of the bucket)', () => {
  const t = Date.UTC(2026, 11, 21, 15, 18, 30);
  assert.equal(core.bucketStart(t, 5), Date.UTC(2026, 11, 21, 15, 15));
  assert.equal(core.bucketStart(t, 15), Date.UTC(2026, 11, 21, 15, 15));
  assert.equal(core.bucketStart(t, 30), Date.UTC(2026, 11, 21, 15, 0));
  assert.equal(core.bucketStart(t, 120), Date.UTC(2026, 11, 21, 14, 0));
  assert.equal(core.bucketStart(Date.UTC(2026, 11, 21, 15, 15), 15), Date.UTC(2026, 11, 21, 15, 15));
});

test('chunkRange keeps every rates call under the 1000-row cap and covers the window', () => {
  const to = core.bucketStart(Date.UTC(2026, 11, 21, 15, 18), 10) + 10 * MIN;
  const from = core.bucketStart(to - 14 * DAY, 10);
  const chunks = core.chunkRange(from, to, 10, 3);
  assert.equal(chunks.length, 3);
  assert.equal(chunks[0][0], from);
  assert.equal(chunks[2][1], to);
  for (let i = 0; i < chunks.length; i++) {
    assert.ok((chunks[i][1] - chunks[i][0]) / (10 * MIN) <= 1000);
    assert.equal((chunks[i][0] - from) % (10 * MIN), 0);
    if (i) assert.equal(chunks[i][0], chunks[i - 1][1]);
  }
});

test('timeTicks land on local wall-clock boundaries, across a DST change', () => {
  const from = core.nyToUtc(2027, 3, 13, 12, 0);
  const to = core.nyToUtc(2027, 3, 14, 12, 0); // 23 real hours (spring forward)
  const ticks = core.timeTicks(from, to, 6);
  const hours = ticks.map((t) => core.nyParts(t.t).hour);
  assert.deepEqual(hours, [12, 16, 20, 0, 4, 8, 12]);
  assert.equal(ticks[3].label, 'Sun 14');
  assert.equal(ticks[3].major, true);
  assert.equal(ticks[1].label, '4 PM');
  // 30 days -> 5-day ticks at local midnight
  const t30 = core.timeTicks(core.nyToUtc(2027, 1, 1, 9, 0), core.nyToUtc(2027, 1, 31, 9, 0), 6);
  assert.ok(t30.length >= 5 && t30.length <= 7, String(t30.length));
  for (const t of t30) assert.equal(core.nyParts(t.t).hour, 0);
  assert.match(t30[0].label, /^Jan \d+$/);
  assert.deepEqual(core.timeTicks(5, 5, 6), []);
});

test('niceTempScale pads to whole 5° steps and is at least 10° tall', () => {
  assert.deepEqual(core.niceTempScale([71, 84, 90]), { lo: 70, hi: 95, ticks: [70, 75, 80, 85, 90, 95] });
  const flat = core.niceTempScale([82, 82]);
  assert.ok(flat.hi - flat.lo >= 10 && flat.lo <= 82 && flat.hi >= 82);
  const wide = core.niceTempScale([38, 90]);
  assert.equal(wide.ticks[1] - wide.ticks[0], 10);
  assert.deepEqual(core.niceTempScale([]).ticks.length > 0, true);
});

// ── series helpers ──────────────────────────────────────────────────────────
const B = (min, over = {}) => ({
  t: Date.UTC(2026, 11, 21, 12, 0) + min * MIN, n: 5, pool: 84, poolN: 5, air: 70, set: 90,
  pumpMin: 5, heatMin: 0, heatEnMin: 0, spaPumpMin: 0, spaHeatMin: 0, spa: null, ...over,
});

test('normalizeSeries parses numeric strings, sorts and keeps nulls', () => {
  const s = core.normalizeSeries([
    { bucket_start: '2026-12-21T12:05:00+00:00', readings: 5, pool_temp: null, air_temp: '70.40', pool_set_point: 90, pool_pump_minutes: 0 },
    { bucket_start: '2026-12-21T12:00:00+00:00', readings: 5, pool_temp: '84.20', pool_temp_readings: 5, pool_pump_minutes: 5, pool_heater_firing_minutes: 3 },
  ]);
  assert.equal(s.length, 2);
  assert.equal(s[0].pool, 84.2);
  assert.equal(s[0].heatMin, 3);
  assert.equal(s[1].pool, null);
  assert.equal(s[1].air, 70.4);
  assert.equal(s[1].pumpMin, 0);
});

test('lineSegments break at pump-off buckets and at missing buckets', () => {
  const s = [B(0), B(5), B(10, { pool: null }), B(15), B(20), B(35)];
  const segs = core.lineSegments(s, 'pool', 5);
  assert.deepEqual(segs.map((g) => g.length), [2, 2, 1]);
  assert.equal(segs[0][0].t, s[0].t + 2.5 * MIN); // plotted at the bucket middle
});

test('stepSegments and laneSegments merge contiguous equal buckets', () => {
  const s = [B(0), B(5), B(10, { set: 92 }), B(20, { set: 92 })];
  assert.deepEqual(core.stepSegments(s, 'set', 5).map((g) => [g.v, (g.t1 - g.t0) / MIN]), [[90, 10], [92, 5], [92, 5]]);
  const lanes = core.laneSegments([B(0, { heatMin: 5 }), B(5, { heatMin: 5 }), B(10, { heatMin: 2 }), B(15), B(20, { heatMin: 5 })], 'heatMin', 5);
  assert.deepEqual(lanes.map((g) => [g.frac, (g.t1 - g.t0) / MIN]), [[1, 10], [0.4, 5], [1, 5]]);
});

test('nearestIndex snaps to the closest bucket middle', () => {
  const s = [B(0), B(5), B(10), B(30)];
  assert.equal(core.nearestIndex(s, s[0].t, 5), 0);
  assert.equal(core.nearestIndex(s, s[1].t + 3 * MIN, 5), 1);
  assert.equal(core.nearestIndex(s, s[2].t + 12 * MIN, 5), 2);
  assert.equal(core.nearestIndex(s, s[3].t + 99 * MIN, 5), 3);
  assert.equal(core.nearestIndex([], 0, 5), -1);
});

test('aggregateBuckets groups on local hours with pump-weighted pool averages', () => {
  const t0 = core.nyToUtc(2026, 12, 21, 9, 0);
  const s = [
    { t: t0, n: 30, pool: 80, poolN: 30, air: 60, set: 90, pumpMin: 30, heatMin: 10, spaHeatMin: 0 },
    { t: t0 + 30 * MIN, n: 30, pool: 83, poolN: 10, air: 62, set: 91, pumpMin: 10, heatMin: 0, spaHeatMin: 0 },
    { t: t0 + 60 * MIN, n: 30, pool: null, poolN: 0, air: 64, set: 91, pumpMin: 0, heatMin: 0, spaHeatMin: 0 },
  ];
  const g = core.aggregateBuckets(s, 60);
  assert.equal(g.length, 2);
  assert.equal(g[0].t, t0);
  near(g[0].pool, 80.75, 1e-9);
  assert.equal(g[0].air, 61);
  assert.equal(g[0].set, 91);
  assert.equal(g[0].pumpMin, 40);
  assert.equal(g[1].pool, null);
});

// ── learned rates ───────────────────────────────────────────────────────────
test('median and slope', () => {
  assert.equal(core.median([3, 1, 2]), 2);
  assert.equal(core.median([4, 1, 2, 3]), 2.5);
  assert.equal(core.median([]), null);
  assert.equal(core.slope([0, 1, 2], [1, 3, 5]), 2);
  assert.equal(core.slope([1], [1]), null);
});

for (const bucket of [5, 10]) {
  test(`estimateRates recovers heat-up and cool-down from ${bucket}-minute buckets`, () => {
    const series = core.normalizeSeries(bucketize(simulate({ days: 3 }), bucket));
    const r = core.estimateRates(series, bucket);
    assert.equal(r.cool.count, 2, 'two complete nights');
    assert.equal(r.heat.count, 3, 'one 3 h run per day');
    assert.ok(r.cool.enough && r.heat.enough);
    near(r.cool.median, 0.5, 0.1, 'cool-down');
    near(r.heat.median, 2.4, 0.15, 'heat-up');
    for (const n of r.cool.samples) {
      near(n.hours, 12.5, 0.2, 'hours off');
      assert.ok(n.after > 70, 'never uses the stale first readings after the pump starts');
    }
    for (const run of r.heat.samples) assert.ok(run.minutes >= 60);
  });
}

test('estimateRates: too little data says so', () => {
  const series = core.normalizeSeries(bucketize(simulate({ days: 1 }), 10));
  const r = core.estimateRates(series, 10);
  assert.equal(r.cool.count, 0);
  assert.equal(r.cool.enough, false);
  assert.equal(r.cool.median, null);
  assert.equal(r.heat.count, 1);
  assert.equal(r.heat.enough, false);
  assert.deepEqual(core.ratesToSave(r), {});
  assert.equal(core.estimateRates([], 10).heat.count, 0);
});

test('estimateRates skips nights with spa use, data gaps or short pump-off periods', () => {
  const rows = simulate({ days: 3, spaNight: 0 });
  let r = core.estimateRates(core.normalizeSeries(bucketize(rows, 10)), 10);
  assert.equal(r.cool.count, 1, 'night 0 had the spa running');

  // A 40-minute logging gap in the middle of night 1 drops that night.
  const gapStart = core.nyToUtc(2027, 1, 6, 1, 0);
  const gapped = rows.filter((x) => { const t = Date.parse(x.read_at); return t < gapStart || t >= gapStart + 40 * MIN; });
  r = core.estimateRates(core.normalizeSeries(bucketize(gapped, 10)), 10);
  assert.equal(r.cool.count, 0);

  // Pump off for only 2 h is not an overnight cool-down.
  const short = simulate({ days: 3 }).map((x) => {
    const p = core.nyParts(Date.parse(x.read_at));
    const mod = p.hour * 60 + p.minute;
    return mod >= 1200 || mod < 510 ? { ...x, pool_pump: mod >= 1200 && mod < 1320 ? 0 : 1, pool_temp: 80 } : x;
  });
  r = core.estimateRates(core.normalizeSeries(bucketize(short, 10)), 10);
  assert.equal(r.cool.count, 0);
});

test('ratesToSave rounds to 2 dp and refuses nonsense', () => {
  const part = (median, enough = true) => ({ median, enough });
  assert.deepEqual(core.ratesToSave({ heat: part(2.456), cool: part(0.5049) }), { heat_rate_f_per_hr: 2.46, cool_rate_f_per_hr: 0.5 });
  assert.deepEqual(core.ratesToSave({ heat: part(-0.3), cool: part(0.6, false) }), {});
  assert.deepEqual(core.ratesToSave({ heat: part(40), cool: part(0.6) }), { cool_rate_f_per_hr: 0.6 });
});

// ── status tiles ────────────────────────────────────────────────────────────
const NOW = Date.UTC(2026, 11, 22, 1, 30); // Dec 21, 8:30 PM EST
const latestRow = (over = {}) => ({
  read_at: new Date(NOW - MIN).toISOString(), online: true, air_temp: 66, pool_temp: 71, pool_set_point: 90,
  pool_pump: 0, pool_heater: 0, spa_pump: 0, spa_heater: 0, swc_present: true, swc_output_pct: 40, swc_status: null, ...over,
});

test('describeStatus: pump off shows the last pump-on reading and its time', () => {
  const st = core.describeStatus(latestRow(), { read_at: '2026-12-22T00:59:00Z', pool_temp: 84 }, NOW);
  const pool = st.tiles.find((t) => t.key === 'pool');
  assert.equal(pool.value, '84\u00b0F');
  assert.equal(pool.sub, 'pump off \u2014 last reading at 7:59 PM');
  assert.equal(st.tiles.find((t) => t.key === 'heater').value, 'Off');
  assert.equal(st.tiles.find((t) => t.key === 'swc').value, '40%');
  assert.equal(st.tiles.find((t) => t.key === 'set').value, '90\u00b0F');
  assert.equal(st.warning, null);
});

test('describeStatus: pump on uses the live reading; heater codes; stale + offline warnings', () => {
  let st = core.describeStatus(latestRow({ pool_pump: 1, pool_temp: 85, pool_heater: 1 }), null, NOW);
  assert.equal(st.tiles[0].value, '85\u00b0F');
  assert.equal(st.tiles[0].sub, 'as of 8:29 PM');
  assert.equal(st.tiles.find((t) => t.key === 'heater').value, 'Heating');
  st = core.describeStatus(latestRow({ pool_pump: 1, pool_heater: 3 }), null, NOW);
  assert.equal(st.tiles.find((t) => t.key === 'heater').value, 'On, idle');
  st = core.describeStatus(latestRow({ read_at: new Date(NOW - 30 * MIN).toISOString() }), null, NOW);
  assert.match(st.warning, /No new reading since 8:00 PM/);
  st = core.describeStatus(latestRow({ online: false, air_temp: null, pool_pump: null }), null, NOW);
  assert.match(st.warning, /offline/);
  assert.equal(st.tiles[0].value, '\u2014');
  assert.equal(st.tiles.find((t) => t.key === 'swc').value, '40%');
  st = core.describeStatus(latestRow({ swc_present: false }), null, NOW);
  assert.equal(st.tiles.find((t) => t.key === 'swc').sub, 'not fitted');
  assert.deepEqual(core.describeStatus(null, null, NOW).tiles, []);
});

// ── heating per stay ────────────────────────────────────────────────────────
test('stayRows: fee, heater hours per night, status and hidden pre-logging stays', () => {
  const now = Date.UTC(2027, 0, 10, 17, 0);
  const row = (over) => ({
    stay_id: 1, label: 'TEST-A', source: 'airbnb', check_in: '2027-01-02', check_out: '2027-01-05', nights: 3,
    window_start: '2026-12-31T05:00:00+00:00', window_end: '2027-01-05T15:00:00+00:00',
    heater_minutes: 540, pump_minutes: 3000, readings: 7800, ...over,
  });
  const out = core.stayRows([
    row({ stay_id: 3, check_in: '2027-01-20', check_out: '2027-01-22', nights: 2, window_start: '2027-01-18T05:00:00Z', window_end: '2027-01-22T15:00:00Z', heater_minutes: 0, readings: 0 }),
    row({}),
    row({ stay_id: 2, readings: 0, heater_minutes: 0, window_start: '2026-11-01T04:00:00Z', window_end: '2026-11-05T15:00:00Z' }),
  ], now);
  assert.equal(out.hidden, 1);
  assert.equal(out.rows.length, 2);
  const [up, done] = out.rows;
  assert.equal(up.status, 'upcoming');
  assert.equal(up.heaterHours, null);
  assert.equal(up.fee, 80);
  assert.equal(done.status, 'done');
  assert.equal(done.fee, 120);
  assert.equal(done.heaterHours, 9);
  assert.equal(done.perNight, 3);
  assert.equal(done.coverage, 1);
  assert.equal(done.feeEstimated, true);
});

test('stayRows: a recorded pool-heat fee replaces the per-night estimate', () => {
  const now = Date.UTC(2027, 0, 10, 17, 0);
  const out = core.stayRows([{
    stay_id: 33, label: 'TEST-B', source: 'vrbo', check_in: '2027-01-01', check_out: '2027-01-08', nights: 7,
    window_start: '2026-12-30T05:00:00Z', window_end: '2027-01-08T15:00:00Z', heater_minutes: 600, pump_minutes: 900, readings: 12000,
  }], now, { 33: 245 });
  assert.equal(out.rows[0].fee, 245);
  assert.equal(out.rows[0].feeEstimated, false);
});

// ── pool hero ───────────────────────────────────────────────────────────────
test('heroStatus: heating with an ETA, the stay name and progress toward the set point', () => {
  const settings = { pool_target_temp: 88, heat_rate_f_per_hr: 2.5 };
  let hs = core.heroStatus(latestRow({ pool_pump: 1, pool_temp: 85, pool_heater: 1 }), null, settings, NOW, 'Guest D');
  assert.equal(hs.temp, 85);
  assert.equal(hs.live, true);
  assert.equal(hs.target, 90); // the controller's set point wins over the settings target
  assert.deepEqual(hs.pill, { kind: 'heat', text: 'Heating' });
  assert.equal(hs.sentence, 'Heating to 90\u00b0 for Guest D \u2014 on target by about 10:30 PM.');
  assert.equal(hs.progress, 0.75);
  assert.equal(hs.asOf, 'Updated 8:29 PM');
  // ETA after midnight carries the date
  hs = core.heroStatus(latestRow({ pool_pump: 1, pool_temp: 80, pool_heater: 1 }), null, { heat_rate_f_per_hr: 2 }, NOW);
  assert.equal(hs.sentence, 'Heating to 90\u00b0 \u2014 on target by about Dec 22, 1:30 AM.');
  // no rate -> no ETA; at target
  hs = core.heroStatus(latestRow({ pool_pump: 1, pool_temp: 90, pool_heater: 1 }), null, {}, NOW);
  assert.equal(hs.sentence, 'Heating to 90\u00b0 \u2014 at target.');
  assert.equal(hs.progress, 1);
});

test('heroStatus: idle, pump off, holding, stale and offline', () => {
  let hs = core.heroStatus(latestRow(), { read_at: '2026-12-22T00:59:00Z', pool_temp: 84 }, {}, NOW);
  assert.equal(hs.temp, 84);
  assert.equal(hs.live, false);
  assert.deepEqual(hs.pill, { kind: 'idle', text: 'Pump off' });
  assert.equal(hs.sentence, 'Pump off \u2014 water temperature from 7:59 PM.');
  hs = core.heroStatus(latestRow({ pool_pump: 1, pool_temp: 82 }), null, {}, NOW);
  assert.deepEqual(hs.pill, { kind: 'idle', text: 'Idle' });
  assert.equal(hs.sentence, 'Heater off, pump running \u00b7 set point 90\u00b0.');
  hs = core.heroStatus(latestRow({ pool_pump: 1, pool_temp: 89, pool_heater: 3, pool_set_point: null }), null, { pool_target_temp: 89 }, NOW);
  assert.equal(hs.sentence, 'Heater on, holding 89\u00b0.');
  hs = core.heroStatus(latestRow({ read_at: new Date(NOW - 30 * MIN).toISOString() }), null, {}, NOW);
  assert.deepEqual(hs.pill, { kind: 'warn', text: 'No data' });
  assert.match(hs.sentence, /^No new reading since 8:00 PM/);
  hs = core.heroStatus(latestRow({ online: false }), null, {}, NOW);
  assert.deepEqual(hs.pill, { kind: 'warn', text: 'Offline' });
  assert.equal(hs.temp, null);
  assert.equal(hs.progress, null);
  assert.equal(core.heroStatus(null, null, {}, NOW), null);
});
