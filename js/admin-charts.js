// js/admin-charts.js — Pool tab of the owner app (admin page).
//
// window.ownerCharts = { load(), core } renders:
//   into #owner-charts      1. the pool "hero" card (water temperature, Heating/Idle, progress
//                              toward the set point, one-line status) + Air / Pump / Salt cell tiles,
//                           2. a hand-built SVG chart (pool water / air / set point, pump-off bands,
//                              heater / pump / spa-heater lanes) from the pool_readings_series RPC,
//   into #owner-rates       3. "Learned rates" (heat-up / cool-down °F/hr from the last 14 days),
//   into #owner-heat-stays  4. "Heating per stay" from the pool_heating_by_stay RPC.
// (3 and 4 fall back to #owner-charts when their container is missing.)
// Reads the global `sb` (browser Supabase client, is_admin() via RLS). All times are shown in
// America/New_York. The pure helpers live in `core` and are unit-tested in
// test/admin-charts.test.js (node imports this file; nothing touches the DOM until load()).
(function (root) {
  'use strict';

  var TZ = 'America/New_York';
  var MIN = 60000;
  var HOUR = 3600000;
  var DAY = 86400000;
  var BUCKET_ORIGIN = Date.UTC(2000, 0, 3);     // same origin as the SQL date_bin()
  var LOGGING_START = '2026-12-21';             // first day pool_readings was written
  var FEE_PER_NIGHT = 40;                       // pool heating fee, $ per night
  var RATE_DAYS = 14;                           // look-back for learned rates
  var RATE_BUCKET = 10;                         // minutes per bucket for learned rates
  var RATE_CHUNKS = 3;                          // 14 d / 10 min = 2016 buckets -> 3 calls of ≤ 672
  var STALE_MS = 10 * MIN;                      // no reading for this long = logger looks down
  var RANGES = {
    '24h': { hours: 24, bucket: 5, label: '24h', title: 'last 24 hours' },
    '3d': { hours: 72, bucket: 15, label: '3d', title: 'last 3 days' },
    '7d': { hours: 168, bucket: 30, label: '7d', title: 'last 7 days' },
    '30d': { hours: 720, bucket: 120, label: '30d', title: 'last 30 days' },
  };

  // ── Numbers ───────────────────────────────────────────────────────────────
  function num(v) {
    if (v === null || v === undefined || v === '') return null;
    var n = Number(v);
    return isFinite(n) ? n : null;
  }
  function round(v, dp) {
    var f = Math.pow(10, dp || 0);
    return Math.round(v * f) / f;
  }
  function median(values) {
    var a = values.filter(function (v) { return typeof v === 'number' && isFinite(v); })
      .sort(function (x, y) { return x - y; });
    if (!a.length) return null;
    var m = Math.floor(a.length / 2);
    return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
  }
  // Least-squares slope of ys over xs (null when undefined).
  function slope(xs, ys) {
    var n = xs.length;
    if (n < 2) return null;
    var mx = 0, my = 0, i;
    for (i = 0; i < n; i++) { mx += xs[i]; my += ys[i]; }
    mx /= n; my /= n;
    var sxx = 0, sxy = 0;
    for (i = 0; i < n; i++) { sxx += (xs[i] - mx) * (xs[i] - mx); sxy += (xs[i] - mx) * (ys[i] - my); }
    return sxx === 0 ? null : sxy / sxx;
  }

  // ── Time (America/New_York via Intl, DST-safe) ─────────────────────────────
  var fmtCache = {};
  function fmtr(key, opts) {
    if (!fmtCache[key]) {
      var o = { timeZone: TZ };
      for (var k in opts) o[k] = opts[k];
      fmtCache[key] = new Intl.DateTimeFormat('en-US', o);
    }
    return fmtCache[key];
  }
  // Wall-clock parts of an instant in New York.
  function nyParts(ms) {
    var out = {};
    fmtr('parts', {
      hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', second: 'numeric', weekday: 'short',
    }).formatToParts(new Date(ms)).forEach(function (p) { out[p.type] = p.value; });
    return {
      year: +out.year, month: +out.month, day: +out.day,
      hour: (+out.hour) % 24, minute: +out.minute, second: +out.second, weekday: out.weekday,
    };
  }
  // New York's UTC offset in minutes at an instant (-300 in winter, -240 in summer).
  function nyOffsetMin(ms) {
    var t = Math.floor(ms / 1000) * 1000;
    var p = nyParts(t);
    return Math.round((Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - t) / MIN);
  }
  // Instant of a New York wall-clock time (month 1-12). Day overflow is allowed (day 32 = next month).
  function nyToUtc(y, m, d, h, mi) {
    var guess = Date.UTC(y, m - 1, d, h || 0, mi || 0);
    var off1 = nyOffsetMin(guess);
    var t = guess - off1 * MIN;
    var off2 = nyOffsetMin(t);
    return off2 === off1 ? t : guess - off2 * MIN;
  }
  // 'YYYY-MM-DD' in New York for an instant.
  function nyDateStr(ms) {
    var p = nyParts(ms);
    return p.year + '-' + pad2(p.month) + '-' + pad2(p.day);
  }
  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  // 'YYYY-MM-DD' -> midnight New York.
  function dateStrToMs(s) {
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s || '');
    return m ? nyToUtc(+m[1], +m[2], +m[3], 0, 0) : null;
  }
  function addDaysStr(s, days) {
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
    var d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3] + days));
    return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate());
  }
  // Start of the bucket containing ms (buckets aligned like the SQL date_bin()).
  function bucketStart(ms, bucketMin) {
    var b = bucketMin * MIN;
    return Math.floor((ms - BUCKET_ORIGIN) / b) * b + BUCKET_ORIGIN;
  }

  function fmtTime(ms) { return fmtr('time', { hour: 'numeric', minute: '2-digit' }).format(new Date(ms)); }
  function fmtHour(ms) { return fmtr('hour', { hour: 'numeric' }).format(new Date(ms)); }
  function fmtMonthDay(ms) { return fmtr('md', { month: 'short', day: 'numeric' }).format(new Date(ms)); }
  function fmtWeekdayDay(ms) { var p = nyParts(ms); return p.weekday + ' ' + p.day; }
  // "7:59 PM" today, "yesterday 7:59 PM", else "Dec 19, 7:59 PM".
  function fmtWhen(ms, nowMs) {
    var d = nyDateStr(ms);
    var today = nyDateStr(nowMs);
    if (d === today) return fmtTime(ms);
    if (d === addDaysStr(today, -1)) return 'yesterday ' + fmtTime(ms);
    return fmtMonthDay(ms) + ', ' + fmtTime(ms);
  }
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  // 'YYYY-MM-DD' pair -> "Dec 22 – 24" / "Dec 30 – Jan 2" (dates are already local).
  function fmtStayDates(ci, co) {
    var a = /^(\d{4})-(\d{2})-(\d{2})/.exec(ci || '');
    var b = /^(\d{4})-(\d{2})-(\d{2})/.exec(co || '');
    if (!a || !b) return '';
    var left = MONTHS[+a[2] - 1] + ' ' + (+a[3]);
    var right = (a[2] === b[2] && a[1] === b[1]) ? String(+b[3]) : MONTHS[+b[2] - 1] + ' ' + (+b[3]);
    return left + ' \u2013 ' + right;
  }

  // X-axis ticks on New York wall-clock boundaries. Returns [{ t, label, major }].
  function timeTicks(from, to, maxTicks) {
    maxTicks = maxTicks || 6;
    var span = to - from;
    if (!(span > 0)) return [];
    var hourSteps = [1, 2, 3, 4, 6, 12];
    var daySteps = [1, 2, 5, 7, 14];
    var step = null, unit = null, i;
    for (i = 0; i < hourSteps.length && !step; i++) {
      if (span / (hourSteps[i] * HOUR) <= maxTicks) { step = hourSteps[i]; unit = 'h'; }
    }
    for (i = 0; i < daySteps.length && !step; i++) {
      if (span / (daySteps[i] * DAY) <= maxTicks) { step = daySteps[i]; unit = 'd'; }
    }
    if (!step) { step = Math.ceil(span / DAY / maxTicks); unit = 'd'; }
    var out = [];
    var p = nyParts(from);
    var y = p.year, m = p.month, d = p.day - 1;
    for (var guard = 0; guard < 400; guard++, d++) {
      var dayStart = nyToUtc(y, m, d, 0, 0);
      if (dayStart > to) break;
      if (unit === 'h') {
        for (var h = 0; h < 24; h += step) {
          var t = h === 0 ? dayStart : nyToUtc(y, m, d, h, 0);
          if (t >= from && t <= to) out.push({ t: t, label: h === 0 ? fmtWeekdayDay(t) : fmtHour(t), major: h === 0 });
        }
      } else {
        var dayIndex = Math.round((Date.UTC(y, m - 1, d) - Date.UTC(2000, 0, 2)) / DAY);
        if (dayIndex % step === 0 && dayStart >= from && dayStart <= to) {
          out.push({ t: dayStart, label: step === 1 ? fmtWeekdayDay(dayStart) : fmtMonthDay(dayStart), major: true });
        }
      }
    }
    return out;
  }

  // Y-axis domain + ticks for °F values: whole multiples of 5 (or 10 for wide spans), ≥ 10° tall.
  function niceTempScale(values) {
    var v = values.filter(function (x) { return typeof x === 'number' && isFinite(x); });
    if (!v.length) return { lo: 60, hi: 90, ticks: [60, 70, 80, 90] };
    var mn = Math.min.apply(null, v), mx = Math.max.apply(null, v);
    var step = (mx - mn) > 35 ? 10 : 5;
    var lo = Math.floor((mn - 1) / step) * step;
    var hi = Math.ceil((mx + 1) / step) * step;
    while (hi - lo < 10) { lo -= step; if (hi - lo < 10) hi += step; }
    var ticks = [];
    for (var t = lo; t <= hi + 1e-9; t += step) ticks.push(t);
    return { lo: lo, hi: hi, ticks: ticks };
  }

  // ── Series ────────────────────────────────────────────────────────────────
  // RPC rows -> plain buckets, sorted by time.
  function normalizeSeries(rows) {
    return (rows || []).map(function (r) {
      return {
        t: Date.parse(r.bucket_start),
        n: num(r.readings) || 0,
        online: num(r.online_readings),
        pool: num(r.pool_temp),
        poolN: num(r.pool_temp_readings) || 0,
        air: num(r.air_temp),
        set: num(r.pool_set_point),
        pumpMin: num(r.pool_pump_minutes) || 0,
        heatMin: num(r.pool_heater_firing_minutes) || 0,
        heatEnMin: num(r.pool_heater_enabled_minutes) || 0,
        spaPumpMin: num(r.spa_pump_minutes) || 0,
        spaHeatMin: num(r.spa_heater_minutes) || 0,
        spa: num(r.spa_temp),
      };
    }).filter(function (b) { return isFinite(b.t); })
      .sort(function (a, b) { return a.t - b.t; });
  }

  // Merge per-call chunks, dropping duplicate buckets.
  function mergeSeries(chunks) {
    var seen = {}, out = [];
    chunks.forEach(function (c) {
      (c || []).forEach(function (b) { if (!seen[b.t]) { seen[b.t] = 1; out.push(b); } });
    });
    return out.sort(function (a, b) { return a.t - b.t; });
  }

  // Split [from, to) into `parts` bucket-aligned windows: [[from, to], ...].
  function chunkRange(from, to, bucketMin, parts) {
    var b = bucketMin * MIN;
    var nb = Math.ceil((to - from) / b);
    var per = Math.ceil(nb / parts);
    var out = [];
    for (var s = from; s < to; s += per * b) out.push([s, Math.min(to, s + per * b)]);
    return out;
  }

  // Polyline points split at nulls and at missing buckets: [[{t, v}], ...]. t = bucket middle.
  function lineSegments(series, key, bucketMin) {
    var b = bucketMin * MIN;
    var segs = [], cur = null, prevT = null;
    series.forEach(function (x) {
      var v = x[key];
      var contiguous = prevT !== null && x.t - prevT <= b * 1.5;
      if (v === null || v === undefined || !contiguous) { if (cur && cur.length) segs.push(cur); cur = null; }
      if (v !== null && v !== undefined) { if (!cur) cur = []; cur.push({ t: x.t + b / 2, v: v }); }
      prevT = x.t;
    });
    if (cur && cur.length) segs.push(cur);
    return segs;
  }

  // Step segments for a value that holds over each bucket (e.g. the set point): [{t0, t1, v}].
  function stepSegments(series, key, bucketMin) {
    var b = bucketMin * MIN;
    var out = [];
    series.forEach(function (x) {
      var v = x[key];
      if (v === null || v === undefined) return;
      var last = out[out.length - 1];
      if (last && last.v === v && last.t1 === x.t) last.t1 = x.t + b;
      else out.push({ t0: x.t, t1: x.t + b, v: v });
    });
    return out;
  }

  // Activity lane: contiguous buckets with the same on-fraction merged: [{t0, t1, frac}], frac in (0,1].
  function laneSegments(series, minutesKey, bucketMin) {
    var b = bucketMin * MIN;
    var out = [];
    series.forEach(function (x) {
      if (!x.n) return;
      var frac = Math.min(1, (x[minutesKey] || 0) / x.n);
      frac = Math.round(frac * 20) / 20;
      if (frac <= 0) return;
      var last = out[out.length - 1];
      if (last && last.frac === frac && last.t1 === x.t) last.t1 = x.t + b;
      else out.push({ t0: x.t, t1: x.t + b, frac: frac });
    });
    return out;
  }

  // Index of the bucket whose middle is nearest to t (series sorted). -1 when empty.
  function nearestIndex(series, t, bucketMin) {
    if (!series.length) return -1;
    var half = bucketMin * MIN / 2;
    var lo = 0, hi = series.length - 1;
    while (hi - lo > 1) {
      var mid = (lo + hi) >> 1;
      if (series[mid].t + half < t) lo = mid; else hi = mid;
    }
    return Math.abs(series[lo].t + half - t) <= Math.abs(series[hi].t + half - t) ? lo : hi;
  }

  // Coarser rows for the table view, grouped on New York wall-clock slots of stepMin minutes.
  function aggregateBuckets(series, stepMin) {
    var groups = [], byKey = {};
    series.forEach(function (x) {
      var p = nyParts(x.t);
      var slot = Math.floor((p.hour * 60 + p.minute) / stepMin);
      var key = p.year + '-' + p.month + '-' + p.day + '#' + slot;
      var g = byKey[key];
      if (!g) {
        var sm = slot * stepMin;
        g = byKey[key] = {
          t: nyToUtc(p.year, p.month, p.day, Math.floor(sm / 60), sm % 60),
          n: 0, poolSum: 0, poolN: 0, airSum: 0, airN: 0, set: null,
          pumpMin: 0, heatMin: 0, spaHeatMin: 0,
        };
        groups.push(g);
      }
      g.n += x.n;
      if (x.pool !== null) { g.poolSum += x.pool * (x.poolN || 1); g.poolN += (x.poolN || 1); }
      if (x.air !== null) { g.airSum += x.air * (x.n || 1); g.airN += (x.n || 1); }
      if (x.set !== null) g.set = x.set;
      g.pumpMin += x.pumpMin; g.heatMin += x.heatMin; g.spaHeatMin += x.spaHeatMin;
    });
    return groups.map(function (g) {
      return {
        t: g.t, n: g.n,
        pool: g.poolN ? g.poolSum / g.poolN : null,
        air: g.airN ? g.airSum / g.airN : null,
        set: g.set, pumpMin: g.pumpMin, heatMin: g.heatMin, spaHeatMin: g.spaHeatMin,
      };
    });
  }

  // ── Learned rates ─────────────────────────────────────────────────────────
  // series: normalized buckets of bucketMin minutes (one reading ≈ one minute).
  // Cool-down (per night): the last pump-on reading before the pump turned off vs the first
  //   reading ≥ settleMin after it came back on, divided by the hours it was off. Only off
  //   periods ≥ minOffHours with no missing bucket and no spa pump activity count.
  // Heat-up (per run): least-squares slope of pool_temp over contiguous buckets where the pool
  //   heater fired and the pump ran the whole bucket (skipping the first settleMin after the
  //   pump started), runs ≥ minRunMin.
  function estimateRates(series, bucketMin, opts) {
    opts = opts || {};
    var minOffHours = opts.minOffHours != null ? opts.minOffHours : 4;
    var settleMin = opts.settleMin != null ? opts.settleMin : 10;
    var maxAfterMin = opts.maxAfterMin != null ? opts.maxAfterMin : 60;
    var minRunMin = opts.minRunMin != null ? opts.minRunMin : 60;
    var minSamples = opts.minSamples != null ? opts.minSamples : 2;
    var b = bucketMin * MIN;
    var s = (series || []).filter(function (x) { return x.n > 0; }).slice().sort(function (x, y) { return x.t - y.t; });
    function cont(i) { return i > 0 && i < s.length && s[i].t - s[i - 1].t === b; }
    function fullyOn(x) { return x.pumpMin > 0 && x.pumpMin >= x.n; }

    // Cool-down nights
    var nights = [];
    var i = 0;
    while (i < s.length) {
      if (s[i].pumpMin !== 0) { i++; continue; }
      var j = i;
      while (j + 1 < s.length && s[j + 1].pumpMin === 0 && cont(j + 1)) j++;
      var prev = s[i - 1], q = s[j + 1];
      var ok = prev && q && cont(i) && cont(j + 1) && prev.pumpMin > 0 && prev.pool !== null && q.pumpMin > 0;
      for (var k = i - 1; ok && k <= j + 1; k++) if (s[k].spaPumpMin > 0) ok = false;
      if (ok) {
        var offAt = fullyOn(prev) ? prev.t + b : prev.t + Math.min(b, prev.pumpMin * MIN);
        var onAt = fullyOn(q) ? q.t : q.t + b - Math.min(b, q.pumpMin * MIN);
        var hours = (onAt - offAt) / HOUR;
        var after = null;
        for (var a = j + 1; a < s.length; a++) {
          if (a > j + 1 && !cont(a)) break;
          if (s[a].pumpMin === 0 || s[a].spaPumpMin > 0) break;
          if (s[a].t - onAt > maxAfterMin * MIN) break;
          if (s[a].t >= onAt + settleMin * MIN && fullyOn(s[a]) && s[a].pool !== null) { after = s[a]; break; }
        }
        if (hours >= minOffHours && after) {
          nights.push({
            offAt: offAt, onAt: onAt, hours: hours,
            before: prev.pool, after: after.pool, afterAt: after.t,
            rate: (prev.pool - after.pool) / hours,
          });
        }
      }
      i = j + 1;
    }

    // Heat-up runs
    var runs = [];
    var onSince = null, cur = null;
    function closeRun() {
      if (!cur) return;
      var first = cur[0], last = cur[cur.length - 1];
      var minutes = (last.t + b - first.t) / MIN;
      if (minutes >= minRunMin && cur.length >= 3) {
        var xs = cur.map(function (x) { return (x.t + b / 2 - first.t) / HOUR; });
        var ys = cur.map(function (x) { return x.pool; });
        var sl = slope(xs, ys);
        if (sl !== null) runs.push({ start: first.t, end: last.t + b, minutes: minutes, from: first.pool, to: last.pool, rate: sl });
      }
      cur = null;
    }
    for (var r = 0; r < s.length; r++) {
      var x = s[r], c = cont(r), p = c ? s[r - 1] : null;
      if (x.pumpMin === 0) onSince = null;
      else if (!fullyOn(x)) {
        // Pump changed state inside this bucket: switching off if it was running before, else on.
        if (!(p && fullyOn(p) && onSince !== null)) onSince = x.t + b - Math.min(b, x.pumpMin * MIN);
      } else if (!p || p.pumpMin === 0 || onSince === null) {
        onSince = x.t;   // started at (or before, unseen in a data gap) this bucket: be conservative
      }
      var steady = fullyOn(x) && x.heatMin >= x.n && x.pool !== null && !x.spaPumpMin &&
        onSince !== null && x.t >= onSince + settleMin * MIN;
      if (steady) {
        if (cur && c && cur[cur.length - 1] === p) cur.push(x);
        else { closeRun(); cur = [x]; }
      } else closeRun();
    }
    closeRun();

    function summary(samples) {
      var rates = samples.map(function (z) { return z.rate; });
      return {
        samples: samples,
        count: samples.length,
        median: median(rates),
        min: rates.length ? Math.min.apply(null, rates) : null,
        max: rates.length ? Math.max.apply(null, rates) : null,
        enough: samples.length >= minSamples,
      };
    }
    return { cool: summary(nights), heat: summary(runs), minSamples: minSamples };
  }

  // Which learned values are sane enough to write to owner_settings (numeric(4,2)).
  function ratesToSave(rates) {
    var out = {};
    if (rates.heat.enough && rates.heat.median > 0 && rates.heat.median <= 15) out.heat_rate_f_per_hr = round(rates.heat.median, 2);
    if (rates.cool.enough && rates.cool.median > 0 && rates.cool.median <= 10) out.cool_rate_f_per_hr = round(rates.cool.median, 2);
    return out;
  }

  // ── Status tiles ──────────────────────────────────────────────────────────
  var HEATER_TEXT = { 0: 'Off', 1: 'Heating', 3: 'On, idle' };
  function degrees(v) { return v === null || v === undefined ? '\u2014' : Math.round(v) + '\u00b0F'; }

  // latest: newest pool_readings row; lastPoolOn: newest row with pool_pump = 1 and a pool_temp.
  // Returns { tiles: [{ key, label, value, sub }], warning }.
  function describeStatus(latest, lastPoolOn, nowMs) {
    if (!latest) return { tiles: [], warning: 'No readings logged yet.' };
    var at = Date.parse(latest.read_at);
    var asOf = 'as of ' + fmtWhen(at, nowMs);
    var warning = null;
    if (nowMs - at > STALE_MS) warning = 'No new reading since ' + fmtWhen(at, nowMs) + ' \u2014 the logger may be down.';
    else if (latest.online === false) warning = 'The controller was offline at the last reading (' + fmtTime(at) + ').';

    var pumpOn = latest.pool_pump === 1;
    var pool;
    if (pumpOn && latest.pool_temp !== null && latest.pool_temp !== undefined) {
      pool = { value: degrees(latest.pool_temp), sub: asOf };
    } else if (lastPoolOn && lastPoolOn.pool_temp !== null && lastPoolOn.pool_temp !== undefined) {
      pool = {
        value: degrees(lastPoolOn.pool_temp),
        sub: (latest.online === false ? 'no data' : 'pump off') + ' \u2014 last reading at ' + fmtWhen(Date.parse(lastPoolOn.read_at), nowMs),
      };
    } else {
      pool = { value: '\u2014', sub: 'no reading with the pump on yet' };
    }

    var heaterCode = latest.pool_heater;
    var heater = HEATER_TEXT.hasOwnProperty(heaterCode) ? HEATER_TEXT[heaterCode] : (heaterCode == null ? '\u2014' : 'Code ' + heaterCode);
    var swc;
    if (latest.swc_present === false) swc = { value: '\u2014', sub: 'not fitted' };
    else if (latest.swc_output_pct === null || latest.swc_output_pct === undefined) swc = { value: '\u2014', sub: 'no data' };
    else swc = { value: latest.swc_output_pct + '%', sub: latest.swc_status && !/^\d+$/.test(String(latest.swc_status)) ? 'output \u00b7 ' + latest.swc_status : 'output' };

    return {
      warning: warning,
      tiles: [
        { key: 'pool', label: 'Pool water', value: pool.value, sub: pool.sub },
        { key: 'air', label: 'Air', value: degrees(latest.air_temp), sub: asOf },
        { key: 'heater', label: 'Pool heater', value: heater, sub: pumpOn ? 'pump on' : 'pump off' },
        { key: 'set', label: 'Set point', value: degrees(latest.pool_set_point), sub: 'pool' },
        { key: 'swc', label: 'Salt chlorinator', value: swc.value, sub: swc.sub },
      ],
    };
  }

  // ── Heating per stay ──────────────────────────────────────────────────────
  // RPC rows -> table rows (newest first), hiding past stays with no data at all.
  // feesByStay (optional): { stayId: total pool-heat fee recorded in guest_fees }.
  // A stay without a recorded fee falls back to nights × FEE_PER_NIGHT (feeEstimated).
  function stayRows(rows, nowMs, feesByStay) {
    var out = [], hidden = 0;
    (rows || []).forEach(function (r) {
      var ws = Date.parse(r.window_start), we = Date.parse(r.window_end);
      var readings = num(r.readings) || 0;
      var nights = num(r.nights) || 0;
      var status = nowMs < ws ? 'upcoming' : nowMs < we ? 'in progress' : 'done';
      if (status === 'done' && readings === 0) { hidden++; return; }
      var expected = Math.max(1, (Math.min(nowMs, we) - ws) / MIN);
      var coverage = status === 'upcoming' ? null : Math.min(1, readings / expected);
      var heaterHours = (num(r.heater_minutes) || 0) / 60;
      out.push({
        id: r.stay_id, label: r.label || '', source: r.source || '',
        checkIn: r.check_in, checkOut: r.check_out, nights: nights,
        status: status, coverage: coverage,
        heaterHours: status === 'upcoming' ? null : heaterHours,
        pumpHours: status === 'upcoming' ? null : (num(r.pump_minutes) || 0) / 60,
        fee: feesByStay && feesByStay[r.stay_id] !== undefined ? feesByStay[r.stay_id] : nights * FEE_PER_NIGHT,
        feeEstimated: !(feesByStay && feesByStay[r.stay_id] !== undefined),
        perNight: status === 'upcoming' || !nights ? null : heaterHours / nights,
      });
    });
    return { rows: out, hidden: hidden };
  }

  // ── Pool hero card ────────────────────────────────────────────────────────
  // latest / lastPoolOn as for describeStatus; settings: owner_settings subset
  // ({ pool_target_temp, heat_rate_f_per_hr }); stayLabel: name of the heated stay in progress.
  // Returns null without a reading, else
  // { temp, live, target, firing, pill: { kind: 'heat'|'idle'|'warn', text }, sentence, progress, asOf }.
  function heroStatus(latest, lastPoolOn, settings, nowMs, stayLabel) {
    if (!latest) return null;
    settings = settings || {};
    var at = Date.parse(latest.read_at);
    var stale = nowMs - at > STALE_MS;
    var offline = latest.online === false;
    var pumpOn = latest.pool_pump === 1;
    var temp = null, live = false, tempAt = null;
    if (pumpOn && num(latest.pool_temp) !== null) { temp = num(latest.pool_temp); live = true; tempAt = at; }
    else if (lastPoolOn && num(lastPoolOn.pool_temp) !== null) { temp = num(lastPoolOn.pool_temp); tempAt = Date.parse(lastPoolOn.read_at); }
    var set = num(latest.pool_set_point);
    var target = set !== null ? set : num(settings.pool_target_temp);
    var firing = latest.pool_heater === 1;
    var holding = latest.pool_heater === 3;
    var rate = num(settings.heat_rate_f_per_hr);
    var forWho = stayLabel ? ' for ' + stayLabel : '';

    var pill;
    if (stale) pill = { kind: 'warn', text: 'No data' };
    else if (offline) pill = { kind: 'warn', text: 'Offline' };
    else if (firing) pill = { kind: 'heat', text: 'Heating' };
    else if (!pumpOn) pill = { kind: 'idle', text: 'Pump off' };
    else pill = { kind: 'idle', text: 'Idle' };

    var sentence;
    if (stale) sentence = 'No new reading since ' + fmtWhen(at, nowMs) + ' \u2014 the logger may be down.';
    else if (offline) sentence = 'The controller was offline at the last reading (' + fmtTime(at) + ').';
    else if (firing && target !== null) {
      sentence = 'Heating to ' + target + '\u00b0' + forWho;
      if (temp !== null && live && rate > 0 && temp < target) {
        var eta = Math.ceil((nowMs + (target - temp) / rate * HOUR) / (5 * MIN)) * 5 * MIN;
        sentence += ' \u2014 on target by about ' + (nyDateStr(eta) === nyDateStr(nowMs) ? fmtTime(eta) : fmtWhen(eta, nowMs));
      } else if (temp !== null && temp >= target) sentence += ' \u2014 at target';
      sentence += '.';
    } else if (holding && target !== null) sentence = 'Heater on, holding ' + target + '\u00b0' + forWho + '.';
    else if (!pumpOn) sentence = 'Pump off' + (tempAt !== null ? ' \u2014 water temperature from ' + fmtWhen(tempAt, nowMs) : '') + '.';
    else sentence = 'Heater off, pump running' + (target !== null ? ' \u00b7 set point ' + target + '\u00b0' : '') + '.';

    var progress = temp !== null && target !== null ? Math.max(0, Math.min(1, (temp - (target - 20)) / 20)) : null;
    return {
      temp: temp, live: live, target: target, firing: firing, pill: pill, sentence: sentence,
      progress: progress, asOf: 'Updated ' + fmtWhen(at, nowMs),
    };
  }

  var core = {
    TZ: TZ, RANGES: RANGES, FEE_PER_NIGHT: FEE_PER_NIGHT, LOGGING_START: LOGGING_START,
    num: num, round: round, median: median, slope: slope,
    nyParts: nyParts, nyOffsetMin: nyOffsetMin, nyToUtc: nyToUtc, nyDateStr: nyDateStr,
    dateStrToMs: dateStrToMs, addDaysStr: addDaysStr, bucketStart: bucketStart,
    fmtTime: fmtTime, fmtWhen: fmtWhen, fmtStayDates: fmtStayDates,
    timeTicks: timeTicks, niceTempScale: niceTempScale,
    normalizeSeries: normalizeSeries, mergeSeries: mergeSeries, chunkRange: chunkRange,
    lineSegments: lineSegments, stepSegments: stepSegments, laneSegments: laneSegments,
    nearestIndex: nearestIndex, aggregateBuckets: aggregateBuckets,
    estimateRates: estimateRates, ratesToSave: ratesToSave,
    describeStatus: describeStatus, stayRows: stayRows, heroStatus: heroStatus,
  };

  // ═════════════════════════════════ DOM ═════════════════════════════════════
  var SVGNS = 'http://www.w3.org/2000/svg';
  var COLORS = {
    pool: '#006039',     // racing green (app tint) — the hero series
    air: '#8E5CC7',      // violet: well apart from green and the heating orange
    heater: '#E2701B',   // heating orange (heating state only)
    pump: '#5d9c7d',     // soft green lane (labelled lane, not a line)
    spa: '#c2467f',
    ink: '#2d2926', ink2: '#5c5550', set: '#9a8d6c', grid: '#f1e8d2', axis: '#e3d6b5', track: '#f3ead3',
    pumpOff: '#f8f2e3',
  };
  var LANES = [
    { key: 'heatMin', label: 'Heater firing', color: COLORS.heater },
    { key: 'pumpMin', label: 'Pump', color: COLORS.pump },
    { key: 'spaHeatMin', label: 'Spa heater', color: COLORS.spa, onlyIfAny: true },
  ];
  var RANGE_KEYS = ['24h', '7d', '30d'];
  var RANGE_LABEL = { '24h': '24H', '3d': '3D', '7d': '7D', '30d': '30D' };

  var CSS = [
    '.oc{--oc-pool:' + COLORS.pool + ';--oc-air:' + COLORS.air + ';--oc-heater:' + COLORS.heater + ';--oc-pump:' + COLORS.pump + ';--oc-spa:' + COLORS.spa + '}',
    '#owner-charts{display:flex;flex-direction:column;gap:12px}',
    '.oc .oc-warn{background:var(--warn-bg);color:var(--warn-text);border-radius:14px;padding:10px 14px;font-size:15px;line-height:1.4}',
    // Hero
    '.oc .oc-hero{display:flex;flex-direction:column;gap:14px;padding:18px 18px 16px}',
    '.oc .oc-hero-top{display:flex;justify-content:space-between;align-items:flex-start;gap:12px}',
    '.oc .oc-hero-l{font-size:13px;font-weight:600;color:var(--label-2)}',
    '.oc .oc-hero-temp{font-size:64px;font-weight:300;letter-spacing:-2px;line-height:1;font-variant-numeric:tabular-nums;margin-top:2px}',
    '.oc .oc-hero-temp small{font-size:15px;font-weight:500;letter-spacing:0;color:var(--label-2);margin-left:6px;vertical-align:top;position:relative;top:10px}',
    '.oc .oc-hero .bar>i{background:linear-gradient(90deg,var(--tint),var(--heat))}',
    '.oc .oc-hero .bar.cool>i{background:var(--tint)}',
    '.oc .oc-hero-text{font-size:15px;color:#3d3733;line-height:1.4}',
    '.oc .oc-hero-text strong{font-weight:600;color:var(--label)}',
    '.oc .oc-hero-asof{font-size:12px;color:var(--label-2);margin-top:-8px}',
    // Chart card
    '.oc .oc-chart-card{display:flex;flex-direction:column;gap:10px;padding:14px 16px 12px}',
    '.oc .oc-head{display:flex;justify-content:space-between;align-items:center;gap:12px}',
    '.oc .oc-title{font-size:17px;font-weight:600}',
    '.oc .oc-legend{display:flex;flex-wrap:wrap;gap:4px 12px;font-size:12px;color:var(--label-2)}',
    '.oc .oc-key{display:inline-flex;align-items:center;gap:5px}',
    '.oc .oc-key i{display:inline-block;width:14px;height:0;border-top:2.5px solid;border-radius:2px}',
    '.oc .oc-key i.oc-dash{border-top:1.5px dashed ' + COLORS.set + '}',
    '.oc .oc-key i.oc-box{height:7px;border:0;border-radius:3px}',
    '.oc .oc-key i.oc-band{height:10px;width:12px;border:1px solid var(--sep);background:' + COLORS.pumpOff + ';border-radius:2px}',
    '.oc .oc-chart{position:relative;transition:opacity .2s}',
    '.oc .oc-chart.oc-busy{opacity:.5}',
    '.oc .oc-chart svg{display:block;width:100%;height:auto;touch-action:pan-y;-webkit-user-select:none;user-select:none;font-family:var(--font)}',
    '.oc .oc-chart svg:focus{outline:none}',
    '.oc .oc-chart svg:focus-visible{outline:2px solid var(--tint);outline-offset:2px;border-radius:4px}',
    '.oc .oc-tip{position:absolute;top:0;pointer-events:none;background:rgba(255,255,255,.97);border:1px solid var(--hair);box-shadow:0 6px 24px rgba(45,41,38,.14);border-radius:12px;padding:8px 10px;font-size:12px;min-width:150px;display:none;z-index:2}',
    '.oc .oc-tip.show{display:block}',
    '.oc .oc-tip-time{color:var(--label-2);margin-bottom:4px;white-space:nowrap;font-weight:600}',
    '.oc .oc-tip-row{display:flex;align-items:center;gap:6px;white-space:nowrap;line-height:1.6}',
    '.oc .oc-tip-row i{display:inline-block;width:10px;height:0;border-top:2.5px solid;border-radius:2px}',
    '.oc .oc-tip-row b{font-weight:600;color:var(--label);font-variant-numeric:tabular-nums}',
    '.oc .oc-tip-row span{color:var(--label-2)}',
    '.oc .oc-foot{display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap}',
    '.oc .oc-note{font-size:12px;color:var(--label-2)}',
    '.oc .oc-link{background:none;border:0;min-height:44px;margin:-10px 0;padding:0 2px;font-size:13px;font-weight:500;color:var(--tint);cursor:pointer}',
    '.oc .oc-empty{padding:28px 12px;text-align:center;color:var(--label-2);font-size:15px;line-height:1.5}',
    '.oc table.oc-table{width:100%;border-collapse:collapse;font-size:12px;table-layout:fixed}',
    '.oc .oc-table th,.oc .oc-table td{padding:7px 3px;text-align:left;border-bottom:.5px solid var(--sep)}',
    '.oc .oc-table th{font-size:11px;text-transform:uppercase;letter-spacing:.3px;color:var(--label-2);font-weight:600}',
    '.oc .oc-table td.oc-num,.oc .oc-table th.oc-num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}',
    '.oc .oc-table th:first-child{width:30%}',
    '.oc .oc-err{color:var(--red);font-size:15px;padding:12px 16px}',
    // Rates + per stay (render into other containers)
    '.oc .oc-actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;padding:6px 16px 0}',
    '.oc .oc-msg{font-size:13px;color:var(--label-2);line-height:1.35}',
    '.oc .oc-msg.oc-ok{color:var(--ok)}',
    '.oc .oc-msg.oc-err{color:var(--red);padding:0}',
    '.oc .oc-total .row-text .t{font-weight:600}',
  ].join('\n');

  var state = {
    built: false, range: '24h', series: [], from: 0, to: 0, xFrom: 0, settings: null,
    rates: null, chartReq: 0, timer: null, el: {}, hoverIdx: -1, tipPinned: false, lastWidth: 0,
    status: null, heroSettings: null, stayData: null,
  };

  function h(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  }
  function s(tag, attrs, parent) {
    var e = document.createElementNS(SVGNS, tag);
    for (var k in attrs) if (attrs[k] !== undefined && attrs[k] !== null) e.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(e);
    return e;
  }
  function client() { return root.sb; }
  function errText(err) { return (err && (err.message || err.hint)) || String(err || 'unknown error'); }
  function section(title) {
    var sec = h('section', 'section');
    if (title) sec.appendChild(h('h2', 'section-h', title));
    return sec;
  }

  function injectCss() {
    if (document.getElementById('owner-charts-css')) return;
    var st = document.createElement('style');
    st.id = 'owner-charts-css';
    st.textContent = CSS;
    document.head.appendChild(st);
  }

  // main: Pool tab container; ratesBox / staysBox: their own containers (fall back to main).
  function build(main, ratesBox, staysBox) {
    main.textContent = '';
    [main, ratesBox, staysBox].forEach(function (c) { c.classList.add('oc'); });
    var el = state.el;
    el.warn = h('div', 'oc-warn'); el.warn.hidden = true;
    el.warn.setAttribute('role', 'status');
    main.appendChild(el.warn);

    // Hero
    el.hero = h('section', 'card oc-hero');
    el.hero.setAttribute('aria-label', 'Pool water');
    el.hero.appendChild(h('div', 'dash-loading', 'Loading\u2026'));
    main.appendChild(el.hero);
    el.tiles = h('div', 'tiles');
    main.appendChild(el.tiles);

    // Chart card
    var card = h('section', 'card oc-chart-card');
    card.setAttribute('aria-labelledby', 'oc-chart-title');
    var head = h('div', 'oc-head');
    var title = h('h2', 'oc-title', 'Temperature');
    title.id = 'oc-chart-title';
    head.appendChild(title);
    var seg = h('div', 'seg');
    seg.setAttribute('role', 'group');
    seg.setAttribute('aria-label', 'Time range');
    el.rangeBtns = {};
    RANGE_KEYS.forEach(function (k) {
      var b = h('button', null, RANGE_LABEL[k]);
      b.type = 'button';
      b.setAttribute('aria-label', RANGES[k].title);
      b.setAttribute('aria-pressed', k === state.range ? 'true' : 'false');
      b.addEventListener('click', function () { setRange(k); });
      el.rangeBtns[k] = b;
      seg.appendChild(b);
    });
    head.appendChild(seg);
    card.appendChild(head);

    el.chart = h('div', 'oc-chart');
    el.chart.appendChild(h('div', 'dash-loading', 'Loading\u2026'));
    card.appendChild(el.chart);
    el.legend = h('div', 'oc-legend');
    card.appendChild(el.legend);
    renderLegend(false);

    var foot = h('div', 'oc-foot');
    el.chartSub = h('p', 'oc-note', '');
    foot.appendChild(el.chartSub);
    el.tableToggle = h('button', 'oc-link', 'Show as table');
    el.tableToggle.type = 'button';
    el.tableToggle.setAttribute('aria-expanded', 'false');
    el.tableToggle.addEventListener('click', function () {
      var show = el.tableWrap.hidden;
      el.tableWrap.hidden = !show;
      el.tableToggle.textContent = show ? 'Hide table' : 'Show as table';
      el.tableToggle.setAttribute('aria-expanded', show ? 'true' : 'false');
      if (show) renderDataTable();
    });
    foot.appendChild(el.tableToggle);
    card.appendChild(foot);
    el.chartNote = h('p', 'oc-note');
    el.chartNote.hidden = true;
    card.appendChild(el.chartNote);
    el.tableWrap = h('div', 'oc-scroll');
    el.tableWrap.hidden = true;
    card.appendChild(el.tableWrap);
    main.appendChild(card);

    // Learned rates
    if (ratesBox !== main) ratesBox.textContent = '';
    el.rates = section('Learned from readings');
    el.rates.appendChild(h('div', 'dash-loading', 'Loading\u2026'));
    ratesBox.appendChild(el.rates);

    // Heating per stay
    if (staysBox !== main) staysBox.textContent = '';
    el.stays = section('Heating per stay');
    el.stays.appendChild(h('div', 'dash-loading', 'Loading\u2026'));
    staysBox.appendChild(el.stays);

    state.built = true;
  }

  function renderLegend(hasSpa) {
    var legend = state.el.legend;
    legend.textContent = '';
    [
      { label: 'Pool water', color: COLORS.pool, kind: 'line' },
      { label: 'Air', color: COLORS.air, kind: 'line' },
      { label: 'Set point', kind: 'dash' },
      { label: 'Heater firing', color: COLORS.heater, kind: 'box' },
      { label: 'Pump', color: COLORS.pump, kind: 'box' },
      { label: 'Pump off', kind: 'band' },
      hasSpa ? { label: 'Spa heater', color: COLORS.spa, kind: 'box' } : null,
    ].forEach(function (it) {
      if (!it) return;
      var k = h('span', 'oc-key');
      var sw = h('i', it.kind === 'dash' ? 'oc-dash' : it.kind === 'box' ? 'oc-box' : it.kind === 'band' ? 'oc-band' : '');
      if (it.kind === 'line') sw.style.borderTopColor = it.color;
      if (it.kind === 'box') sw.style.background = it.color;
      k.appendChild(sw);
      k.appendChild(document.createTextNode(it.label));
      legend.appendChild(k);
    });
  }

  // ── Status: hero + tiles ──────────────────────────────────────────────────
  var STATUS_COLS = 'read_at,online,air_temp,pool_temp,pool_set_point,pool_pump,pool_heater,spa_pump,spa_heater,swc_present,swc_output_pct,swc_status';
  function loadStatus() {
    var sb = client();
    return Promise.all([
      sb.from('pool_readings').select(STATUS_COLS).order('read_at', { ascending: false }).limit(1),
      sb.from('pool_readings').select('read_at,pool_temp').eq('pool_pump', 1).not('pool_temp', 'is', null)
        .order('read_at', { ascending: false }).limit(1),
      sb.from('owner_settings').select('pool_target_temp,heat_rate_f_per_hr').eq('id', 1).maybeSingle(),
    ]).then(function (res) {
      if (res[0].error) throw res[0].error;
      state.status = {
        latest: (res[0].data || [])[0] || null,
        lastOn: res[1].error ? null : ((res[1].data || [])[0] || null),
      };
      if (!res[2].error && res[2].data) state.heroSettings = res[2].data;
      renderStatus();
    }).catch(function (err) {
      state.el.hero.textContent = '';
      state.el.hero.appendChild(h('div', 'oc-err', 'Could not load the current status: ' + errText(err)));
    });
  }

  // Name of the heated stay in progress (booking codes like "HMZH5QM3FF" are not names).
  function currentStayLabel() {
    var rows = state.stayData ? state.stayData.rows : [];
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].status === 'in progress' && rows[i].label && !/^[A-Z0-9]{8,}$/.test(rows[i].label)) return rows[i].label;
    }
    return null;
  }

  function renderStatus() {
    if (!state.status) return;
    var el = state.el;
    var now = Date.now();
    var latest = state.status.latest;
    var st = describeStatus(latest, state.status.lastOn, now);
    var hero = heroStatus(latest, state.status.lastOn, state.heroSettings, now, currentStayLabel());
    // The hero sentence carries the stale / offline warning; the banner is only for "no hero".
    el.warn.hidden = !!hero || !st.warning;
    el.warn.textContent = st.warning || '';
    el.hero.textContent = '';
    el.tiles.textContent = '';
    if (!hero) {
      el.hero.appendChild(h('div', 'oc-empty', 'No readings logged yet. They start arriving once a minute after the pool-health cron runs.'));
      el.tiles.hidden = true;
      return;
    }
    el.tiles.hidden = false;
    var top = h('div', 'oc-hero-top');
    var left = h('div');
    left.appendChild(h('div', 'oc-hero-l', 'Pool water'));
    var t = h('div', 'oc-hero-temp', hero.temp === null ? '\u2014' : Math.round(hero.temp) + '\u00b0');
    if (hero.temp !== null && !hero.live) t.appendChild(h('small', null, 'last reading'));
    left.appendChild(t);
    top.appendChild(left);
    var pill = h('span', 'pill ' + (hero.pill.kind === 'heat' ? 'heat' : hero.pill.kind === 'warn' ? 'warn' : ''));
    if (hero.pill.kind === 'heat') {
      pill.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2c1 4 6 6 6 12a6 6 0 0 1-12 0c0-3 2-5 3-7 0 2 1 3 3 3 0-3-1-5 0-8z"/></svg>';
    }
    pill.appendChild(document.createTextNode(hero.pill.text));
    top.appendChild(pill);
    el.hero.appendChild(top);
    if (hero.progress !== null) {
      var bar = h('div', 'bar' + (hero.firing ? '' : ' cool'));
      bar.setAttribute('aria-hidden', 'true');
      var fill = h('i');
      fill.style.width = Math.round(hero.progress * 100) + '%';
      bar.appendChild(fill);
      el.hero.appendChild(bar);
    }
    var txt = h('p', 'oc-hero-text');
    // Bold the target temperature, as in "Heating to <b>90°</b> …"
    var m = /^(.*?)(\d+\u00b0)(.*)$/.exec(hero.sentence);
    if (m && hero.firing) {
      txt.appendChild(document.createTextNode(m[1]));
      txt.appendChild(h('strong', null, m[2]));
      txt.appendChild(document.createTextNode(m[3]));
    } else txt.textContent = hero.sentence;
    el.hero.appendChild(txt);
    el.hero.appendChild(h('p', 'oc-hero-asof', hero.asOf + (hero.target !== null && !hero.firing ? ' \u00b7 set point ' + hero.target + '\u00b0' : '')));

    // Small tiles: Air · Pump · Salt cell
    var air = latest.air_temp === null || latest.air_temp === undefined ? '\u2014' : Math.round(latest.air_temp) + '\u00b0';
    var pumpOn = latest.pool_pump === 1;
    var swc = st.tiles.filter(function (x) { return x.key === 'swc'; })[0] || { value: '\u2014', sub: '' };
    [
      { l: 'Air', v: air },
      { l: 'Pump', v: latest.pool_pump == null ? '\u2014' : pumpOn ? 'On' : 'Off', cls: pumpOn ? 'good' : 'muted' },
      { l: 'Salt cell', v: swc.value, cls: swc.value === '\u2014' ? 'muted' : '', title: swc.sub },
    ].forEach(function (x) {
      var tile = h('div', 'tile');
      tile.appendChild(h('div', 'tile-l', x.l));
      var v = h('div', 'tile-v' + (x.cls ? ' ' + x.cls : ''), x.v);
      tile.appendChild(v);
      if (x.title) tile.title = x.title;
      el.tiles.appendChild(tile);
    });
  }

  // ── Main chart ────────────────────────────────────────────────────────────
  function setRange(k) {
    if (!RANGES[k] || k === state.range && state.series.length) return;
    state.range = k;
    try { localStorage.setItem('ownerCharts.range', k); } catch (e) { /* private mode */ }
    RANGE_KEYS.forEach(function (key) { state.el.rangeBtns[key].setAttribute('aria-pressed', key === k ? 'true' : 'false'); });
    loadChart();
  }

  function loadChart() {
    var cfg = RANGES[state.range];
    var now = Date.now();
    var to = bucketStart(now, cfg.bucket) + cfg.bucket * MIN;
    var from = bucketStart(now - cfg.hours * HOUR, cfg.bucket);
    var req = ++state.chartReq;
    var el = state.el;
    el.chart.classList.add('oc-busy');   // keep the previous render while refetching
    return client().rpc('pool_readings_series', {
      p_from: new Date(from).toISOString(), p_to: new Date(to).toISOString(), p_bucket_minutes: cfg.bucket,
    }).then(function (res) {
      if (req !== state.chartReq) return;
      el.chart.classList.remove('oc-busy');
      if (res.error) throw res.error;
      state.series = normalizeSeries(res.data);
      state.from = from;
      state.to = now;
      var loggingStart = dateStrToMs(LOGGING_START);
      var withData = state.series.filter(function (b) { return b.n > 0; });
      state.xFrom = from;
      var clamped = false;
      if (withData.length && from < loggingStart && withData[0].t > from) { state.xFrom = withData[0].t; clamped = true; }
      el.chartSub.textContent = cfg.title.charAt(0).toUpperCase() + cfg.title.slice(1) + ' \u00b7 Eastern time';
      el.chartNote.hidden = !clamped;
      el.chartNote.textContent = clamped ? 'Logging started ' + fmtMonthDay(loggingStart) + ' \u2014 showing from the first reading.' : '';
      renderChart();
      if (!el.tableWrap.hidden) renderDataTable();
    }).catch(function (err) {
      if (req !== state.chartReq) return;
      el.chart.classList.remove('oc-busy');
      state.series = [];
      el.chart.textContent = '';
      el.chart.appendChild(h('div', 'oc-err', 'Could not load readings: ' + errText(err)));
    });
  }

  // Contiguous buckets with readings but the pool pump off the whole bucket: [{t0, t1}].
  function pumpOffBands(series, bucketMin) {
    var b = bucketMin * MIN, out = [];
    series.forEach(function (x) {
      if (!x.n || x.pumpMin > 0) return;
      var last = out[out.length - 1];
      if (last && last.t1 === x.t) last.t1 = x.t + b;
      else out.push({ t0: x.t, t1: x.t + b });
    });
    return out;
  }

  function renderChart() {
    var el = state.el;
    var cfg = RANGES[state.range];
    var series = state.series;
    hideTip();
    el.chart.textContent = '';
    var withData = series.filter(function (b) { return b.n > 0; });
    if (!withData.length) {
      var msg = h('div', 'oc-empty');
      msg.appendChild(document.createTextNode('No readings in the ' + cfg.title + ' yet.'));
      msg.appendChild(document.createElement('br'));
      msg.appendChild(document.createTextNode('Logging started ' + fmtMonthDay(dateStrToMs(LOGGING_START)) + ', 2026; the chart fills in as readings arrive (one a minute).'));
      el.chart.appendChild(msg);
      return;
    }

    var hasSpa = series.some(function (b) { return b.spaHeatMin > 0; });
    renderLegend(hasSpa);
    var lanes = LANES.filter(function (l) { return !l.onlyIfAny || hasSpa; });

    var W = Math.max(260, Math.round(el.chart.clientWidth || 320));
    state.lastWidth = W;
    var M = { l: 30, r: 4, t: 16 };
    var plotH = W < 480 ? 150 : 200;
    var laneLabelH = 12, laneH = 6, laneGap = 6;
    var lanesTop = M.t + plotH + 26;
    var lanesH = lanes.length * (laneLabelH + laneH + laneGap);
    var H = lanesTop + lanesH;
    var x0 = M.l, x1 = W - M.r;
    var xFrom = state.xFrom, xTo = state.to;
    var bMs = cfg.bucket * MIN;
    function X(t) { return x0 + (Math.min(Math.max(t, xFrom), xTo) - xFrom) / (xTo - xFrom) * (x1 - x0); }

    var temps = [];
    series.forEach(function (b) { if (b.pool !== null) temps.push(b.pool); if (b.air !== null) temps.push(b.air); if (b.set !== null) temps.push(b.set); });
    var ys = niceTempScale(temps);
    function Y(v) { return M.t + (ys.hi - v) / (ys.hi - ys.lo) * plotH; }

    var svg = s('svg', {
      viewBox: '0 0 ' + W + ' ' + H, width: W, height: H, tabindex: '0', role: 'img',
      'aria-label': 'Pool water, air and set-point temperatures with pump and heater activity, ' + cfg.title + '. Use the left and right arrow keys to step through values, or show the table below.',
    });

    // Pump-off bands (the pool temperature isn't measured while the pump is off)
    pumpOffBands(series, cfg.bucket).forEach(function (bd) {
      var bx0 = X(bd.t0), bx1 = X(bd.t1);
      s('rect', { x: bx0, y: M.t, width: Math.max(0.5, bx1 - bx0), height: plotH, fill: COLORS.pumpOff }, svg);
      if (bx1 - bx0 > 56) {
        var tx = s('text', { x: (bx0 + bx1) / 2, y: M.t + plotH - 6, 'text-anchor': 'middle', 'font-size': 10, fill: COLORS.ink2 }, svg);
        tx.textContent = 'Pump off';
      }
    });

    // Heater firing wash in the plot (faint), so heating lines up with the temperature rise
    laneSegments(series, 'heatMin', cfg.bucket).forEach(function (sg) {
      s('rect', { x: X(sg.t0), y: M.t, width: Math.max(0.5, X(sg.t1) - X(sg.t0)), height: plotH, fill: COLORS.heater, 'fill-opacity': (0.10 * sg.frac).toFixed(3) }, svg);
    });

    // Grid + y labels
    ys.ticks.forEach(function (v) {
      s('line', { x1: x0, x2: x1, y1: Y(v), y2: Y(v), stroke: COLORS.grid, 'stroke-width': 1, 'shape-rendering': 'crispEdges' }, svg);
      var tx = s('text', { x: x0 - 6, y: Y(v) + 3.5, 'text-anchor': 'end', 'font-size': 10.5, fill: COLORS.ink2, style: 'font-variant-numeric:tabular-nums' }, svg);
      tx.textContent = v + '\u00b0';
    });

    // Set point (dashed reference) + its name and number at the right end
    var setSegs = stepSegments(series, 'set', cfg.bucket);
    if (setSegs.length) {
      var d = '';
      setSegs.forEach(function (sg, i) {
        var prev = setSegs[i - 1];
        d += (prev && prev.t1 === sg.t0 ? 'L' : 'M') + X(sg.t0).toFixed(1) + ' ' + Y(sg.v).toFixed(1) + 'H' + X(sg.t1).toFixed(1);
      });
      s('path', { d: d, fill: 'none', stroke: COLORS.set, 'stroke-width': 1.25, 'stroke-dasharray': '3 4' }, svg);
      var lastSet = setSegs[setSegs.length - 1];
      var lbl = s('text', { x: x1, y: Y(lastSet.v) - 5, 'text-anchor': 'end', 'font-size': 10.5, fill: COLORS.ink2 }, svg);
      lbl.textContent = 'Set ' + lastSet.v + '\u00b0';
    }

    // Lines: air under pool
    var lastPool = null;
    [['air', COLORS.air, 1.75], ['pool', COLORS.pool, 2.5]].forEach(function (tr) {
      var segs = lineSegments(series, tr[0], cfg.bucket);
      var d2 = '';
      segs.forEach(function (sg) {
        sg.forEach(function (pt, i) { d2 += (i ? 'L' : 'M') + X(pt.t).toFixed(1) + ' ' + Y(pt.v).toFixed(1); });
        if (sg.length === 1) d2 += 'h0.01';
      });
      if (d2) s('path', { d: d2, fill: 'none', stroke: tr[1], 'stroke-width': tr[2], 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }, svg);
      if (tr[0] === 'pool' && segs.length) { var ls = segs[segs.length - 1]; lastPool = ls[ls.length - 1]; }
    });
    if (lastPool) s('circle', { cx: X(lastPool.t), cy: Y(lastPool.v), r: 4, fill: COLORS.pool, stroke: '#fff', 'stroke-width': 2 }, svg);

    // X axis
    s('line', { x1: x0, x2: x1, y1: M.t + plotH, y2: M.t + plotH, stroke: COLORS.axis, 'stroke-width': 1, 'shape-rendering': 'crispEdges' }, svg);
    var maxTicks = Math.max(3, Math.floor((x1 - x0) / 60));
    timeTicks(xFrom, xTo, maxTicks).forEach(function (tk) {
      var x = X(tk.t);
      if (tk.major) s('line', { x1: x, x2: x, y1: M.t, y2: M.t + plotH, stroke: COLORS.grid, 'stroke-width': 1, 'shape-rendering': 'crispEdges' }, svg);
      var anchor = x < x0 + 20 ? 'start' : x > x1 - 20 ? 'end' : 'middle';
      var t = s('text', { x: x, y: M.t + plotH + 15, 'text-anchor': anchor, 'font-size': 10.5, fill: COLORS.ink2, 'font-weight': tk.major ? 600 : 400 }, svg);
      t.textContent = tk.label;
    });

    // Activity lanes (duty cycle per bucket: full height = on the whole bucket)
    lanes.forEach(function (lane, li) {
      var top = lanesTop + li * (laneLabelH + laneH + laneGap);
      var tl = s('text', { x: x0, y: top + 9, 'font-size': 10, fill: COLORS.ink2 }, svg);
      tl.textContent = lane.label;
      var ty = top + laneLabelH;
      s('rect', { x: x0, y: ty, width: x1 - x0, height: laneH, rx: 3, fill: COLORS.track }, svg);
      laneSegments(series, lane.key, cfg.bucket).forEach(function (sg) {
        var hgt = Math.max(1.5, laneH * sg.frac);
        s('rect', { x: X(sg.t0), y: ty + laneH - hgt, width: Math.max(0.75, X(sg.t1) - X(sg.t0)), height: hgt, rx: Math.min(3, hgt / 2), fill: lane.color }, svg);
      });
    });

    // Crosshair layer + hit area
    var cross = s('g', { 'pointer-events': 'none', visibility: 'hidden' }, svg);
    var crossLine = s('line', { y1: M.t, y2: H - laneGap / 2, stroke: COLORS.ink, 'stroke-width': 1, 'stroke-opacity': 0.45 }, cross);
    var dotAir = s('circle', { r: 4, fill: COLORS.air, stroke: '#fff', 'stroke-width': 2 }, cross);
    var dotPool = s('circle', { r: 4.5, fill: COLORS.pool, stroke: '#fff', 'stroke-width': 2 }, cross);
    var hit = s('rect', { x: x0, y: 0, width: x1 - x0, height: H, fill: 'transparent' }, svg);

    el.chart.appendChild(svg);
    var tip = h('div', 'oc-tip');
    tip.setAttribute('aria-live', 'polite');
    el.chart.appendChild(tip);
    state.tip = tip;

    function show(idx) {
      if (idx < 0 || idx >= series.length) return;
      state.hoverIdx = idx;
      var b = series[idx];
      var x = X(b.t + bMs / 2);
      crossLine.setAttribute('x1', x); crossLine.setAttribute('x2', x);
      [[dotPool, b.pool], [dotAir, b.air]].forEach(function (pr) {
        if (pr[1] === null) pr[0].setAttribute('visibility', 'hidden');
        else { pr[0].setAttribute('visibility', 'visible'); pr[0].setAttribute('cx', x); pr[0].setAttribute('cy', Y(pr[1])); }
      });
      cross.setAttribute('visibility', 'visible');
      fillTip(tip, b, cfg.bucket);
      tip.classList.add('show');
      var tw = tip.offsetWidth || 160;
      var left = x + 12;
      if (left + tw > W) left = x - 12 - tw;
      tip.style.left = Math.max(0, left) + 'px';
      tip.style.top = M.t + 'px';
    }
    function hide() { cross.setAttribute('visibility', 'hidden'); tip.classList.remove('show'); state.hoverIdx = -1; }
    state.hideCross = hide;
    function idxAt(evt) {
      var rect = svg.getBoundingClientRect();
      var px = (evt.clientX - rect.left) * (W / rect.width);
      var t = xFrom + (px - x0) / (x1 - x0) * (xTo - xFrom);
      return nearestIndex(series, t, cfg.bucket);
    }
    hit.addEventListener('pointermove', function (e) { show(idxAt(e)); });
    hit.addEventListener('pointerdown', function (e) { state.tipPinned = e.pointerType !== 'mouse'; show(idxAt(e)); });
    hit.addEventListener('pointerleave', function (e) { if (e.pointerType === 'mouse') hide(); });
    svg.addEventListener('keydown', function (e) {
      var i = state.hoverIdx;
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        if (i < 0) i = series.length - 1;
        else i = Math.max(0, Math.min(series.length - 1, i + (e.key === 'ArrowLeft' ? -1 : 1)));
        show(i);
      } else if (e.key === 'Escape') hide();
    });
    svg.addEventListener('focus', function () { if (state.hoverIdx < 0) show(series.length - 1); });
    svg.addEventListener('blur', hide);
  }

  function hideTip() { if (state.hideCross) { try { state.hideCross(); } catch (e) { /* re-rendered */ } } }

  function fillTip(tip, b, bucketMin) {
    tip.textContent = '';
    var t0 = b.t, t1 = b.t + bucketMin * MIN;
    var head = h('div', 'oc-tip-time', fmtWhen(t0, Date.now()) + ' \u2013 ' + fmtTime(t1));
    tip.appendChild(head);
    function row(color, dashed, value, label) {
      var r = h('div', 'oc-tip-row');
      var k = h('i');
      if (dashed) k.style.borderTop = '1.5px dashed ' + COLORS.set; else k.style.borderTopColor = color;
      r.appendChild(k);
      r.appendChild(h('b', null, value));
      r.appendChild(h('span', null, label));
      tip.appendChild(r);
    }
    function deg(v) { return v === null ? '\u2014' : (Math.round(v * 10) / 10) + '\u00b0F'; }
    function mins(m) {
      if (!m) return 'off';
      if (m >= b.n) return b.n >= 60 ? 'on ' + fmtDur(m) : 'on';
      return fmtDur(m) + ' of ' + fmtDur(b.n);
    }
    row(COLORS.pool, false, b.pool === null ? 'pump off' : deg(b.pool), 'pool water');
    row(COLORS.air, false, deg(b.air), 'air');
    row(null, true, deg(b.set), 'set point');
    row(COLORS.heater, false, mins(b.heatMin), 'heater firing');
    row(COLORS.pump, false, mins(b.pumpMin), 'pump');
    if (b.spaHeatMin || b.spaPumpMin) row(COLORS.spa, false, mins(b.spaHeatMin), 'spa heater');
  }
  function fmtDur(m) {
    if (m < 60) return Math.round(m) + ' min';
    var hrs = Math.floor(m / 60), mm = Math.round(m % 60);
    return hrs + ' h' + (mm ? ' ' + mm + ' min' : '');
  }
  function fmtDurShort(m) {
    if (!m) return '\u2014';
    if (m < 60) return Math.round(m) + 'm';
    var hrs = Math.floor(m / 60), mm = Math.round(m % 60);
    return hrs + 'h' + (mm ? ' ' + mm + 'm' : '');
  }

  // Table view of the chart (coarser rows so it fits a phone without scrolling sideways).
  var TABLE_STEP = { '24h': 60, '3d': 180, '7d': 360, '30d': 1440 };
  function renderDataTable() {
    var wrap = state.el.tableWrap;
    wrap.textContent = '';
    var rows = aggregateBuckets(state.series.filter(function (b) { return b.n > 0; }), TABLE_STEP[state.range]);
    if (!rows.length) { wrap.appendChild(h('p', 'oc-note', 'No readings in this range.')); return; }
    var hasSpa = rows.some(function (r) { return r.spaHeatMin > 0; });
    var tbl = h('table', 'oc-table');
    var cap = h('caption', 'sr-only', 'Pool readings, ' + RANGES[state.range].title);
    tbl.appendChild(cap);
    var thead = h('thead'), tr = h('tr');
    var cols = [['Time', ''], ['Pool', 'oc-num'], ['Air', 'oc-num'], ['Set', 'oc-num'], ['Pump', 'oc-num'], ['Heat', 'oc-num']];
    if (hasSpa) cols.push(['Spa', 'oc-num']);
    cols.forEach(function (c) { var th = h('th', c[1], c[0]); th.scope = 'col'; tr.appendChild(th); });
    thead.appendChild(tr); tbl.appendChild(thead);
    var tbody = h('tbody');
    var daily = TABLE_STEP[state.range] >= 1440;
    rows.slice().reverse().forEach(function (r) {
      var row = h('tr');
      var cells = [
        [daily ? nyParts(r.t).weekday + ', ' + fmtMonthDay(r.t) : fmtWhen(r.t, Date.now()), ''],
        [r.pool === null ? '\u2014' : r.pool.toFixed(1) + '\u00b0', 'oc-num'],
        [r.air === null ? '\u2014' : r.air.toFixed(1) + '\u00b0', 'oc-num'],
        [r.set === null ? '\u2014' : r.set + '\u00b0', 'oc-num'],
        [fmtDurShort(r.pumpMin), 'oc-num'],
        [fmtDurShort(r.heatMin), 'oc-num'],
      ];
      if (hasSpa) cells.push([fmtDurShort(r.spaHeatMin), 'oc-num']);
      cells.forEach(function (c) { row.appendChild(h('td', c[1], c[0])); });
      tbody.appendChild(row);
    });
    tbl.appendChild(tbody);
    wrap.appendChild(tbl);
    wrap.appendChild(h('p', 'oc-note', 'Pool water averages only minutes with the pump running. Pump / heat columns are time on within each row.'));
  }

  // ── Learned rates ─────────────────────────────────────────────────────────
  function loadRates() {
    var sb = client();
    var now = Date.now();
    var to = bucketStart(now, RATE_BUCKET) + RATE_BUCKET * MIN;
    var from = bucketStart(now - RATE_DAYS * DAY, RATE_BUCKET);
    var calls = chunkRange(from, to, RATE_BUCKET, RATE_CHUNKS).map(function (w) {
      return sb.rpc('pool_readings_series', {
        p_from: new Date(w[0]).toISOString(), p_to: new Date(w[1]).toISOString(), p_bucket_minutes: RATE_BUCKET,
      });
    });
    calls.push(sb.from('owner_settings').select('heat_rate_f_per_hr,cool_rate_f_per_hr').eq('id', 1).maybeSingle());
    return Promise.all(calls).then(function (res) {
      var settingsRes = res.pop();
      res.forEach(function (r) { if (r.error) throw r.error; });
      state.settings = settingsRes.error ? null : settingsRes.data;
      var series = mergeSeries(res.map(function (r) { return normalizeSeries(r.data); }));
      state.rates = estimateRates(series, RATE_BUCKET);
      renderRates();
    }).catch(function (err) {
      clearAfterHeader(state.el.rates);
      state.el.rates.appendChild(h('div', 'oc-err', 'Could not estimate rates: ' + errText(err)));
    });
  }

  function clearAfterHeader(sec) {
    while (sec.children.length > 1) sec.removeChild(sec.lastChild);
  }

  function renderRates() {
    var el = state.el.rates;
    var rates = state.rates, settings = state.settings || {};
    if (!rates) return;
    clearAfterHeader(el);
    var group = h('div', 'group');
    function rateRow(title, part, unitWord, current, needText) {
      var r = h('div', 'row');
      r.style.alignItems = 'flex-start';
      var txt = h('div', 'row-text');
      txt.appendChild(h('span', 't', title));
      var meta;
      if (part.enough && part.median !== null) {
        var range = part.count > 1 ? ' (range ' + part.min.toFixed(2) + '\u2013' + part.max.toFixed(2) + ')' : '';
        meta = 'Median of ' + part.count + ' ' + unitWord + (part.count === 1 ? '' : 's') + range + '.';
      } else {
        meta = 'Not enough data yet: ' + needText + ' (found ' + part.count + ').';
      }
      if (current !== null && current !== undefined) meta += ' Automation uses ' + Number(current).toFixed(2) + ' \u00b0F/hr.';
      txt.appendChild(h('span', 's', meta));
      r.appendChild(txt);
      var trail = h('div', 'row-trail');
      trail.appendChild(h('span', 't', part.enough && part.median !== null ? part.median.toFixed(2) : '\u2014'));
      trail.appendChild(h('span', 's', '\u00b0F/hr'));
      r.appendChild(trail);
      group.appendChild(r);
    }
    rateRow('Heat-up', rates.heat, 'heating run', settings.heat_rate_f_per_hr,
      'needs ' + rates.minSamples + ' runs of 1 h or more with the heater firing and the pump on');
    rateRow('Overnight cool-down', rates.cool, 'night', settings.cool_rate_f_per_hr,
      'needs ' + rates.minSamples + ' nights with the pump off for 4 h or more');
    el.appendChild(group);

    var save = ratesToSave(rates);
    var actions = h('div', 'oc-actions');
    var btn = h('button', 'btn-sm fill', 'Use in automation');
    btn.type = 'button';
    var msg = h('span', 'oc-msg');
    msg.setAttribute('role', 'status');
    if (!Object.keys(save).length) {
      btn.disabled = true;
      msg.textContent = 'Available once there is enough data.';
    }
    btn.addEventListener('click', function () { confirmSave(actions, save, settings); });
    actions.appendChild(btn);
    actions.appendChild(msg);
    el.appendChild(actions);
    el.appendChild(h('p', 'footnote', 'Estimated from the last ' + RATE_DAYS + ' days of readings. The automation uses the rates above to decide when to start heating.'));
  }

  function confirmSave(actions, save, settings) {
    actions.textContent = '';
    var parts = [];
    if (save.heat_rate_f_per_hr !== undefined) parts.push('heat-up ' + save.heat_rate_f_per_hr.toFixed(2) + ' \u00b0F/hr (now ' + fmtRate(settings.heat_rate_f_per_hr) + ')');
    if (save.cool_rate_f_per_hr !== undefined) parts.push('cool-down ' + save.cool_rate_f_per_hr.toFixed(2) + ' \u00b0F/hr (now ' + fmtRate(settings.cool_rate_f_per_hr) + ')');
    var q = h('span', 'oc-msg', 'Set ' + parts.join(' and ') + '?');
    q.style.flexBasis = '100%';
    var yes = h('button', 'btn-sm fill', 'Save');
    var no = h('button', 'btn-sm', 'Cancel');
    yes.type = no.type = 'button';
    actions.appendChild(q); actions.appendChild(yes); actions.appendChild(no);
    no.addEventListener('click', renderRates);
    yes.addEventListener('click', function () {
      yes.disabled = no.disabled = true;
      yes.textContent = 'Saving\u2026';
      var patch = {};
      for (var k in save) patch[k] = save[k];
      patch.updated_at = new Date().toISOString();
      client().from('owner_settings').update(patch).eq('id', 1).select('heat_rate_f_per_hr,cool_rate_f_per_hr').then(function (res) {
        if (res.error) throw res.error;
        if (!res.data || !res.data.length) throw new Error('nothing was updated (are you signed in as an admin?)');
        state.settings = res.data[0];
        renderRates();
        var m = state.el.rates.querySelector('.oc-actions .oc-msg');
        if (m) { m.textContent = 'Saved. The automation uses the new rates from its next run.'; m.className = 'oc-msg oc-ok'; }
        try { root.dispatchEvent(new CustomEvent('owner-settings-changed', { detail: patch })); } catch (e) { /* old browser */ }
      }).catch(function (err) {
        renderRates();
        var m = state.el.rates.querySelector('.oc-actions .oc-msg');
        if (m) { m.textContent = 'Not saved: ' + errText(err); m.className = 'oc-msg oc-err'; }
      });
    });
  }
  function fmtRate(v) { return v === null || v === undefined ? '\u2014' : Number(v).toFixed(2); }

  // ── Heating per stay ──────────────────────────────────────────────────────
  function loadStays() {
    var since = addDaysStr(nyDateStr(Date.now()), -365);
    return Promise.all([
      client().rpc('pool_heating_by_stay', { p_since: since }),
      client().from('guest_fees').select('stay_id, amount').eq('kind', 'pool_heat'),
    ]).then(function (all) {
      var res = all[0];
      if (res.error) throw res.error;
      var fees = {};
      // Fees are optional: if they can't be read, fall back to the per-night estimate.
      if (!all[1].error) (all[1].data || []).forEach(function (f) { fees[f.stay_id] = (fees[f.stay_id] || 0) + Number(f.amount || 0); });
      state.stayData = stayRows(res.data, Date.now(), fees);
      renderStays(state.stayData);
      renderStatus();   // the hero names the heated stay in progress
    }).catch(function (err) {
      clearAfterHeader(state.el.stays);
      state.el.stays.appendChild(h('div', 'oc-err', 'Could not load heating per stay: ' + errText(err)));
    });
  }

  var SOURCE_TEXT = { airbnb: 'Airbnb', vrbo: 'VRBO', manual: 'Direct' };
  function fmtMoney(v) { v = Number(v) || 0; return v % 1 ? v.toFixed(2) : String(v); }
  function renderStays(data) {
    var el = state.el.stays;
    clearAfterHeader(el);
    if (!data.rows.length) {
      var g = h('div', 'group');
      g.appendChild(h('div', 'empty', 'No stays with pool heating since logging started. Turn on \u201cPool heat\u201d for a stay and it shows up here.'));
      el.appendChild(g);
      return;
    }
    var group = h('div', 'group');
    var tot = { nights: 0, heater: 0, fee: 0, heatedNights: 0 };
    data.rows.forEach(function (r) {
      var row = h('div', 'row');
      var txt = h('div', 'row-text');
      txt.appendChild(h('span', 't m', r.label || '(no label)'));
      var sub = [fmtStayDates(r.checkIn, r.checkOut), SOURCE_TEXT[r.source] || r.source, r.nights + ' night' + (r.nights === 1 ? '' : 's')];
      if (r.status !== 'done') sub.push(r.status);
      if (r.perNight !== null) sub.push(r.perNight.toFixed(1) + ' h/night');
      if (r.coverage !== null && r.coverage < 0.9) sub.push('data for ' + Math.round(r.coverage * 100) + '% of window');
      txt.appendChild(h('span', 's', sub.join(' \u00b7 ')));
      row.appendChild(txt);
      var trail = h('div', 'row-trail');
      var ht = h('span', 't', r.heaterHours === null ? '\u2014' : r.heaterHours.toFixed(1) + ' h');
      if (r.pumpHours !== null) ht.title = 'Pump ran ' + r.pumpHours.toFixed(1) + ' h';
      trail.appendChild(ht);
      trail.appendChild(h('span', 's', '$' + fmtMoney(r.fee) + (r.feeEstimated ? ' fee (est.)' : ' paid')));
      row.appendChild(trail);
      group.appendChild(row);
      tot.nights += r.nights; tot.fee += r.fee; tot.heater += r.heaterHours || 0;
      if (r.heaterHours !== null) tot.heatedNights += r.nights;
    });
    if (data.rows.length > 1) {
      var fr = h('div', 'row oc-total');
      var ft = h('div', 'row-text');
      ft.appendChild(h('span', 't m', 'Total'));
      ft.appendChild(h('span', 's', tot.nights + ' nights' + (tot.heatedNights ? ' \u00b7 ' + (tot.heater / tot.heatedNights).toFixed(1) + ' h/night' : '')));
      fr.appendChild(ft);
      var trl = h('div', 'row-trail');
      trl.appendChild(h('span', 't', tot.heater.toFixed(1) + ' h'));
      trl.appendChild(h('span', 's', '$' + fmtMoney(tot.fee) + ' fees'));
      fr.appendChild(trl);
      group.appendChild(fr);
    }
    el.appendChild(group);
    var note = 'Stays with paid pool heating. Heater hours count from 2 days before check-in until 10 AM on check-out day. Fees are what the guest paid (stay \u2192 Fees paid); \u201cest.\u201d means none entered yet, counted at $' + FEE_PER_NIGHT + ' per night.';
    if (data.hidden) note += ' ' + data.hidden + ' earlier stay' + (data.hidden === 1 ? '' : 's') + ' from before logging started not shown.';
    el.appendChild(h('p', 'footnote', note));
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────
  function refreshLive() {
    if (document.visibilityState && document.visibilityState !== 'visible') return;
    loadStatus();
    if (state.hoverIdx < 0) loadChart();   // don't yank the chart from under an open tooltip
  }

  function load() {
    var container = document.getElementById('owner-charts');
    if (!container || !client()) return;
    injectCss();
    if (!state.built) {
      try {
        var saved = localStorage.getItem('ownerCharts.range');
        if (RANGES[saved] && RANGE_KEYS.indexOf(saved) >= 0) state.range = saved;
      } catch (e) { /* private mode */ }
      build(container, document.getElementById('owner-rates') || container, document.getElementById('owner-heat-stays') || container);
      // Re-draw at the new width (rotation, window resize, tab shown again) so text stays at its real size.
      var resizeT = null;
      var onResize = function () {
        clearTimeout(resizeT);
        resizeT = setTimeout(function () {
          var w = Math.round(state.el.chart.clientWidth || 0);
          if (w && Math.abs(w - state.lastWidth) > 4 && state.series.length) renderChart();
        }, 150);
      };
      if (root.ResizeObserver) new root.ResizeObserver(onResize).observe(state.el.chart);
      else root.addEventListener('resize', onResize);
      document.addEventListener('visibilitychange', function () {
        if (document.visibilityState === 'visible' && state.built) refreshLive();
      });
      // Tap outside the chart closes a pinned (touch) tooltip.
      document.addEventListener('pointerdown', function (e) {
        if (state.tipPinned && state.el.chart && !state.el.chart.contains(e.target)) { state.tipPinned = false; hideTip(); }
      });
      // Settings saved elsewhere (Settings tab) change the hero's target / ETA.
      root.addEventListener('owner-settings-changed', function (e) {
        var d = (e && e.detail) || {};
        state.heroSettings = state.heroSettings || {};
        state.settings = state.settings || {};
        ['pool_target_temp', 'heat_rate_f_per_hr', 'cool_rate_f_per_hr'].forEach(function (k) {
          if (d[k] !== undefined) {
            if (k !== 'cool_rate_f_per_hr') state.heroSettings[k] = d[k];
            if (k !== 'pool_target_temp') state.settings[k] = d[k];
          }
        });
        renderStatus();
      });
    }
    loadStatus();
    loadChart();
    loadRates();
    loadStays();
    if (state.timer) clearInterval(state.timer);
    state.timer = setInterval(refreshLive, 2 * MIN);
  }

  root.ownerCharts = { load: load, core: core };
})(typeof window !== 'undefined' ? window : globalThis);
