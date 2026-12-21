// api/_alerts.js — owner alert rules (pool not ready, offline, freeze, heater not heating).
// CONTRACT (called once per minute from pool-health, after the reading is logged):
//   await runAlerts({ sb, status, reading, now, notifier });
//
// Each alert is one owner_alerts row keyed by a dedup `key`. A notification goes
// out only when a NEW row is created (insert … on conflict (key) do nothing);
// `resolved_at` is set when the condition clears.
//
// The rules are pure functions over plain data (readings, settings, stays,
// recent alerts, now) — see evaluateAlerts(). runAlerts() is the thin DB glue.
// Per run it does three small reads (settings, ~2 h of readings, open/recent
// alerts) plus a stays read only in the 10 minutes after a ready deadline.
//
// spa_left_on is deliberately absent: the spa safety system in _pool.js owns it.

import { buildReading } from './_readings.js';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;

export const READINGS_WINDOW_MS = 120 * MIN;   // readings fetched per run
export const READINGS_LIMIT = 150;             // ~1 row a minute
export const ALERTS_LOOKBACK_MS = 48 * HOUR;   // resolved alerts kept in view (episode dedup)
export const NOT_READY_WINDOW_MS = 10 * MIN;   // check during [deadline, deadline + 10 min]
export const NOT_READY_READING_MS = 15 * MIN;  // pump-on reading must be this fresh
export const NOT_READY_TOLERANCE_F = 1;        // "ready" = at least target − 1 °F
export const NOT_READY_STALE_MS = 24 * HOUR;   // unresolved not_ready alerts auto-resolve after this
export const OFFLINE_AFTER_MS = 15 * MIN;
export const HEATER_SPAN_MS = 90 * MIN;
export const HEATER_MIN_RISE_F = 1;
export const FRESH_MS = 5 * MIN;               // newest reading must be this recent to judge anything
export const MAX_GAP_MS = 5 * MIN;             // a longer gap between readings breaks a "continuous" run
const JITTER_MS = 30 * 1000;                   // cron timing slack

export const DEFAULT_SETTINGS = {
  timezone: 'America/New_York',
  pool_target_temp: 90,
  checkin_ready_time: '16:00',
  morning_ready_time: '08:00',
  automation_enabled: false,
};

// ── Time-zone helpers (Intl only, DST-correct) ───────────────────────────────

const dtfCache = new Map();
function partsFormatter(tz) {
  let f = dtfCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    dtfCache.set(tz, f);
  }
  return f;
}

// Wall-clock parts of instant `ms` in `tz`: { year, month, day, hour, minute, second, date: 'YYYY-MM-DD' }.
export function localParts(ms, tz) {
  const p = {};
  for (const { type, value } of partsFormatter(tz).formatToParts(new Date(ms))) p[type] = value;
  const out = {
    year: +p.year, month: +p.month, day: +p.day,
    hour: (+p.hour) % 24, minute: +p.minute, second: +p.second,
  };
  out.date = `${p.year}-${p.month}-${p.day}`;
  return out;
}

function offsetMs(ms, tz) {
  const p = localParts(ms, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

// Instant (epoch ms) of local wall time `timeStr` ('HH:MM' or 'HH:MM:SS') on `dateStr` ('YYYY-MM-DD') in `tz`.
export function zonedTimeToUtc(dateStr, timeStr, tz) {
  const [y, mo, d] = String(dateStr).slice(0, 10).split('-').map(Number);
  const [hh, mm, ss = 0] = String(timeStr).split(':').map((x) => parseInt(x, 10));
  const wall = Date.UTC(y, mo - 1, d, hh, mm, ss);
  let t = wall - offsetMs(wall, tz);
  t = wall - offsetMs(t, tz); // second pass lands on the right side of a DST change
  return t;
}

export function addDays(dateStr, n) {
  const [y, mo, d] = String(dateStr).slice(0, 10).split('-').map(Number);
  return new Date(Date.UTC(y, mo - 1, d + n)).toISOString().slice(0, 10);
}

export function fmtTime(ms, tz) {
  return new Date(ms).toLocaleTimeString('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' });
}

function fmtDate(dateStr) {
  const [y, mo, d] = String(dateStr).slice(0, 10).split('-').map(Number);
  return new Date(Date.UTC(y, mo - 1, d)).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' });
}

export function fmtDuration(ms) {
  const m = Math.max(0, Math.round(ms / MIN));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
}

const iso = (ms) => new Date(ms).toISOString();
const toMs = (v) => (typeof v === 'number' ? v : Date.parse(v));

// ── Data shaping ─────────────────────────────────────────────────────────────

export function normalizeSettings(s) {
  const out = { ...DEFAULT_SETTINGS };
  for (const k of Object.keys(DEFAULT_SETTINGS)) {
    if (s && s[k] !== null && s[k] !== undefined && s[k] !== '') out[k] = s[k];
  }
  out.pool_target_temp = Number(out.pool_target_temp);
  return out;
}

// Readings sorted ascending by time, each with `t` (epoch ms).
export function normalizeReadings(rows) {
  return (rows || [])
    .map((r) => ({ ...r, t: toMs(r.read_at) }))
    .filter((r) => Number.isFinite(r.t))
    .sort((a, b) => a.t - b.t);
}

// Trailing run of readings matching `pred`, ending at the newest reading.
// A gap longer than maxGap between consecutive readings ends the run.
// → { start, rows, atWindowStart } or null when the newest reading doesn't match.
export function trailingRun(readings, pred, maxGap = MAX_GAP_MS) {
  let i = readings.length - 1;
  if (i < 0 || !pred(readings[i])) return null;
  while (i > 0 && pred(readings[i - 1]) && readings[i].t - readings[i - 1].t <= maxGap) i--;
  return { start: readings[i].t, rows: readings.slice(i), atWindowStart: i === 0 };
}

function freshLatest(readings, now) {
  const last = readings[readings.length - 1];
  return last && last.t >= now - FRESH_MS && last.t <= now + JITTER_MS ? last : null;
}

const keyTime = (key) => Date.parse(String(key).slice(String(key).indexOf(':') + 1));
const openOf = (alerts, kind) => alerts.filter((a) => a.kind === kind && !a.resolved_at);
const latestOf = (alerts, kind) =>
  alerts.filter((a) => a.kind === kind).sort((a, b) => toMs(b.created_at) - toMs(a.created_at))[0] || null;

// ── Rule: pool not ready at a deadline ───────────────────────────────────────

// Ready deadlines of a stay: arrival day at checkin_ready_time, then every morning
// through checkout morning at morning_ready_time (local time in settings.timezone).
export function deadlinesForStay(stay, settings) {
  const s = normalizeSettings(settings);
  const out = [];
  if (!stay || !stay.check_in || !stay.check_out) return out;
  out.push({ t: zonedTimeToUtc(stay.check_in, s.checkin_ready_time, s.timezone), kind: 'checkin', date: String(stay.check_in).slice(0, 10) });
  let d = addDays(stay.check_in, 1);
  const last = String(stay.check_out).slice(0, 10);
  for (let n = 0; d <= last && n < 120; n++, d = addDays(d, 1)) {
    out.push({ t: zonedTimeToUtc(d, s.morning_ready_time, s.timezone), kind: 'morning', date: d });
  }
  return out;
}

// Is `now` inside any deadline window today/yesterday (local)? Lets runAlerts skip
// the stays read for the other ~1420 minutes of the day.
export function inAnyDeadlineWindow(settings, now) {
  const s = normalizeSettings(settings);
  const today = localParts(now, s.timezone).date;
  for (const date of [addDays(today, -1), today]) {
    for (const time of [s.checkin_ready_time, s.morning_ready_time]) {
      const t = zonedTimeToUtc(date, time, s.timezone);
      if (now >= t && now <= t + NOT_READY_WINDOW_MS) return true;
    }
  }
  return false;
}

export function stayLabel(stay) {
  const name = stay.label || `${stay.source || 'manual'} stay`;
  return `${name} (${fmtDate(stay.check_in)} – ${fmtDate(stay.check_out)})`;
}

// Latest reading with the pool pump running and a pool temp, from the last 15 min.
function latestPoolTemp(readings, now) {
  for (let i = readings.length - 1; i >= 0; i--) {
    const r = readings[i];
    if (r.t < now - NOT_READY_READING_MS) break;
    if (r.t > now + JITTER_MS) continue;
    if (r.pool_pump === 1 && r.pool_temp !== null && r.pool_temp !== undefined) return r;
  }
  return null;
}

export function notReadyRule({ now, settings, stays, readings, alerts }) {
  const s = normalizeSettings(settings);
  const target = s.pool_target_temp;
  const ready = latestPoolTemp(readings, now);
  const isReady = !!ready && ready.pool_temp >= target - NOT_READY_TOLERANCE_F;
  const known = new Set(alerts.map((a) => a.key));
  const raise = [];
  const resolve = [];

  for (const stay of stays || []) {
    if (!stay.pool_heat || stay.cancelled) continue;
    for (const dl of deadlinesForStay(stay, s)) {
      if (now < dl.t || now > dl.t + NOT_READY_WINDOW_MS) continue;
      const key = `not_ready:${stay.id}:${iso(dl.t)}`;
      if (known.has(key) || isReady) continue;
      const at = fmtTime(dl.t, s.timezone) + (dl.kind === 'checkin' ? ' check-in' : '');
      const label = stayLabel(stay);
      const body = (ready
        ? `Pool is ${ready.pool_temp}°F, not ${target}°F, at ${at} for ${label}.`
        : `No pool temperature at ${at} for ${label}: the pool pump hasn't run in the last 15 min, so the water temperature is unknown (target ${target}°F).`)
        + (s.automation_enabled ? '' : ' Pool-heat automation is off.');
      raise.push({
        kind: 'not_ready', key, severity: 'warning', email: false,
        title: ready ? `Pool not ready: ${ready.pool_temp}°F at ${fmtTime(dl.t, s.timezone)}` : `Pool not ready at ${fmtTime(dl.t, s.timezone)}`,
        body,
      });
    }
  }

  for (const a of openOf(alerts, 'not_ready')) {
    if (isReady || now - toMs(a.created_at) > NOT_READY_STALE_MS) resolve.push({ id: a.id, key: a.key, kind: a.kind });
  }
  return { raise, resolve };
}

// ── Rule: controller offline ≥ 15 min ────────────────────────────────────────

export function offlineRule({ now, settings, readings, alerts }) {
  const tz = normalizeSettings(settings).timezone;
  const last = freshLatest(readings, now);
  const open = openOf(alerts, 'offline');
  if (!last) return { raise: [], resolve: [] };

  if (last.online !== false) {
    return {
      raise: [],
      resolve: open.map((a) => {
        const since = Number.isFinite(keyTime(a.key)) ? keyTime(a.key) : toMs(a.created_at);
        return {
          id: a.id, key: a.key, kind: a.kind,
          notify: { title: 'Pool controller back online', body: `Reconnected after ${fmtDuration(now - since)} offline.`, email: false },
        };
      }),
    };
  }

  // Offline rows: no gap limit — a failed cron run while offline doesn't reset the clock.
  const run = trailingRun(readings, (r) => r.online === false, Infinity);
  if (open.length || now - run.start < OFFLINE_AFTER_MS - JITTER_MS) return { raise: [], resolve: [] };
  return {
    raise: [{
      kind: 'offline', key: `offline:${iso(run.start)}`, severity: 'critical', email: true,
      title: 'Pool controller offline',
      body: `The pool controller (iAqualink) has been offline since ${fmtTime(run.start, tz)} (${fmtDuration(now - run.start)}). ` +
        'Pool heating and the spa safety shut-off cannot run until it reconnects. Check power and the home internet.',
    }],
    resolve: [],
  };
}

// ── Rule: freeze protection active ───────────────────────────────────────────

export function freezeRule({ now, settings, readings, alerts }) {
  const tz = normalizeSettings(settings).timezone;
  const last = freshLatest(readings, now);
  const open = openOf(alerts, 'freeze');
  if (!last || last.online === false || last.freeze_protection === null || last.freeze_protection === undefined) {
    return { raise: [], resolve: [] };
  }
  if (!(last.freeze_protection > 0)) {
    return { raise: [], resolve: open.map((a) => ({ id: a.id, key: a.key, kind: a.kind })) };
  }
  if (open.length) return { raise: [], resolve: [] };
  const run = trailingRun(readings, (r) => r.online !== false && r.freeze_protection > 0);
  const air = last.air_temp !== null && last.air_temp !== undefined ? ` (air ${last.air_temp}°F)` : '';
  return {
    raise: [{
      kind: 'freeze', key: `freeze:${iso(run.start)}`, severity: 'warning', email: false,
      title: 'Freeze protection is on',
      body: `The controller switched on freeze protection at ${fmtTime(run.start, tz)}${air} and is running the pumps to keep water moving. Make sure nothing turns them off.`,
    }],
    resolve: [],
  };
}

// ── Rule: heater firing but the pool isn't warming ───────────────────────────

const firing = (r) => r.online !== false && r.pool_heater === 1 && r.pool_pump === 1;

export function heaterRule({ now, readings, alerts }) {
  const last = freshLatest(readings, now);
  if (!last) return { raise: [], resolve: [] };
  const run = trailingRun(readings, firing);

  // Same heating episode as alert `a`? The key carries the episode start. When the run
  // reaches back to the start of the fetched window its true start is earlier than we
  // can see, so an alert keyed at or before the visible start matches — unless it was
  // already resolved before that (then it belonged to an earlier, finished episode).
  const sameEpisode = (a) => {
    if (!run) return false;
    const k = keyTime(a.key);
    if (k === run.start) return true;
    return run.atWindowStart && k <= run.start && (!a.resolved_at || toMs(a.resolved_at) >= run.start);
  };

  let rise = null;
  let first = null;
  let latest = null;
  if (run && now - run.start >= HEATER_SPAN_MS - JITTER_MS) {
    const temps = run.rows.filter((r) => r.t >= now - HEATER_SPAN_MS - JITTER_MS && r.pool_temp !== null && r.pool_temp !== undefined);
    if (temps.length >= 2) {
      first = temps[0];
      latest = temps[temps.length - 1];
      rise = latest.pool_temp - first.pool_temp;
    }
  }
  const stuck = rise !== null && rise < HEATER_MIN_RISE_F;

  const resolve = openOf(alerts, 'heater_not_heating')
    .filter((a) => !sameEpisode(a) || (rise !== null && !stuck))
    .map((a) => ({ id: a.id, key: a.key, kind: a.kind }));

  const raise = [];
  const prev = latestOf(alerts, 'heater_not_heating');
  if (stuck && !(prev && sameEpisode(prev))) {
    raise.push({
      kind: 'heater_not_heating', key: `heater_not_heating:${iso(run.start)}`, severity: 'warning', email: true,
      title: "Pool heater isn't heating",
      body: `The pool heater has been firing with the pump on for ${fmtDuration(now - run.start)}, ` +
        `but the pool is ${latest.pool_temp}°F (${first.pool_temp}°F ${fmtDuration(now - first.t)} ago). ` +
        'Check the heater: gas supply, error codes, or a tripped pressure switch.',
    });
  }
  return { raise, resolve };
}

// ── All rules ────────────────────────────────────────────────────────────────

// Pure: plain data in, { raise, resolve } out.
//   readings: pool_readings rows (any order; read_at ISO or ms)
//   alerts:   owner_alerts rows { id, kind, key, created_at, resolved_at } — open ones plus recent resolved ones
//   stays:    stays rows (only needed near a ready deadline)
export function evaluateAlerts({ now, settings, readings, stays = [], alerts = [] }) {
  const input = { now, settings: normalizeSettings(settings), readings: normalizeReadings(readings), stays, alerts };
  const raise = [];
  const resolve = [];
  for (const rule of [offlineRule, freezeRule, heaterRule, notReadyRule]) {
    const r = rule(input);
    raise.push(...r.raise);
    resolve.push(...r.resolve);
  }
  return { raise, resolve };
}

// ── DB glue ──────────────────────────────────────────────────────────────────

const READING_COLS = 'read_at,online,air_temp,pool_temp,pool_pump,pool_heater,freeze_protection';
const SETTINGS_COLS = 'timezone,pool_target_temp,checkin_ready_time,morning_ready_time,automation_enabled';

export function makeAlertStore(sb) {
  return {
    async getSettings() {
      const { data, error } = await sb.from('owner_settings').select(SETTINGS_COLS).eq('id', 1).maybeSingle();
      if (error) console.error('[alerts] settings read failed:', error.message);
      return data || null;
    },
    async getReadings(sinceIso) {
      const { data, error } = await sb.from('pool_readings').select(READING_COLS)
        .gte('read_at', sinceIso).order('read_at', { ascending: false }).limit(READINGS_LIMIT);
      if (error) throw new Error('readings read failed: ' + error.message);
      return data || [];
    },
    // Every unresolved alert, plus resolved ones from the lookback (episode dedup).
    async getAlerts(sinceIso) {
      const { data, error } = await sb.from('owner_alerts').select('id,kind,key,created_at,resolved_at')
        .or(`resolved_at.is.null,created_at.gte.${sinceIso}`)
        .order('created_at', { ascending: false }).limit(100);
      if (error) throw new Error('alerts read failed: ' + error.message);
      return data || [];
    },
    async getStays(fromDate, toDate) {
      const { data, error } = await sb.from('stays').select('id,source,label,check_in,check_out,pool_heat,cancelled')
        .eq('pool_heat', true).eq('cancelled', false)
        .lte('check_in', toDate).gte('check_out', fromDate)
        .order('check_in', { ascending: true }).limit(10);
      if (error) console.error('[alerts] stays read failed:', error.message);
      return data || [];
    },
    // Insert unless the key exists. Returns the new row, or null if it already existed.
    async insertAlert(row) {
      const { data, error } = await sb.from('owner_alerts')
        .upsert(row, { onConflict: 'key', ignoreDuplicates: true }).select('id,key');
      if (error) throw new Error('alert insert failed: ' + error.message);
      return (data && data[0]) || null;
    },
    async markNotified(id, { pushed, emailed }) {
      const { error } = await sb.from('owner_alerts').update({ pushed, emailed }).eq('id', id);
      if (error) console.error('[alerts] mark notified failed:', error.message);
    },
    // Returns true when this call resolved it (it was still open).
    async resolveAlert(id, atIso) {
      const { data, error } = await sb.from('owner_alerts').update({ resolved_at: atIso })
        .eq('id', id).is('resolved_at', null).select('id');
      if (error) throw new Error('alert resolve failed: ' + error.message);
      return !!(data && data.length);
    },
  };
}

// The reading this run just built (or one built from `status`), merged into the fetched rows.
function withCurrent(rows, { status, reading, now }) {
  let current = reading || null;
  if (!current && status) {
    try { current = buildReading({ status, now }); } catch { current = null; }
  }
  if (!current) return rows;
  const t = toMs(current.read_at);
  if (rows.some((r) => Math.abs(toMs(r.read_at) - t) < 1000)) return rows;
  return [...rows, current];
}

export async function runAlerts({ sb, status, reading, now = Date.now(), notifier, store } = {}) {
  const db = store || makeAlertStore(sb);
  const settings = normalizeSettings(await db.getSettings());
  const rows = await db.getReadings(iso(now - READINGS_WINDOW_MS));
  const readings = withCurrent(rows, { status, reading, now });
  const alerts = await db.getAlerts(iso(now - ALERTS_LOOKBACK_MS));

  let stays = [];
  if (inAnyDeadlineWindow(settings, now)) {
    const today = localParts(now, settings.timezone).date;
    stays = await db.getStays(addDays(today, -1), today);
  }

  const { raise, resolve } = evaluateAlerts({ now, settings, readings, stays, alerts });
  const out = { raised: [], resolved: [] };

  for (const a of raise) {
    try {
      const row = await db.insertAlert({ kind: a.kind, key: a.key, severity: a.severity, title: a.title, body: a.body });
      if (!row) continue; // already existed — never notify twice
      out.raised.push(a.key);
      if (notifier) await notifier.alert({ title: a.title, body: a.body, url: '/admin', tag: a.kind, email: !!a.email });
      await db.markNotified(row.id, { pushed: true, emailed: !!a.email });
    } catch (e) {
      console.error('[alerts] raise', a.key, e.message);
    }
  }

  for (const r of resolve) {
    try {
      if (!(await db.resolveAlert(r.id, iso(now)))) continue;
      out.resolved.push(r.key);
      if (r.notify && notifier) {
        await notifier.alert({ title: r.notify.title, body: r.notify.body, url: '/admin', tag: r.kind, email: !!r.notify.email });
      }
    } catch (e) {
      console.error('[alerts] resolve', r.key, e.message);
    }
  }
  return out;
}
