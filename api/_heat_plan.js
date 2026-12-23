// api/_heat_plan.js — pure pool-heat schedule for paid stays. No I/O.
//
// planAt({ stays, settings, now, estTemp, state }) answers "what should the pool
// equipment be doing right now?" plus a human-readable preview of upcoming actions.
//
// Model (all wall-clock times in settings.timezone, DST-correct via Intl):
//   • Deadlines per stay: arrival day @ checkin_ready_time (pool already at target when
//     guests arrive), then every following morning through checkout morning
//     @ morning_ready_time. Heating ends on checkout day @ checkout_time.
//   • Back-to-back (or overlapping) heated stays merge into one continuous period.
//   • lead(estTemp) = max(0, target − estTemp) / heat_rate + buffer, capped at
//     max_preheat_hours; unknown estTemp → the cap.
//   • A period's heating starts at first_deadline − lead(now) (re-evaluated every run;
//     once started it is latched in state.preheat and never un-starts).
//   • While a period is active: pool heater on, pool set point = target.
//   • Pump forced ON in [deadline − lead, deadline) for every deadline (latched in
//     state.pumpWindows once open). The pump is never forced OFF: the controller's own
//     filter schedule stays in charge of that.

const HOUR = 3600 * 1000;
const MIN = 60 * 1000;

// ── Time-zone helpers (Intl only) ────────────────────────────────────────────

const dtfCache = new Map();
function dtf(tz) {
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

// Wall-clock parts of an instant in tz.
export function zonedParts(ms, tz) {
  const out = {};
  for (const p of dtf(tz).formatToParts(new Date(ms))) {
    if (p.type !== 'literal') out[p.type] = parseInt(p.value, 10);
  }
  if (out.hour === 24) out.hour = 0;
  return out; // { year, month, day, hour, minute, second }
}

// Offset (ms) of tz from UTC at instant ms: local = utc + offset.
export function tzOffset(ms, tz) {
  const p = zonedParts(ms, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

// Local 'YYYY-MM-DD' + 'HH:MM[:SS]' in tz → UTC ms. Times that don't exist (spring-
// forward gap) resolve to the instant one hour later; ambiguous times (fall-back)
// resolve to the first occurrence.
export function zonedToUtc(dateStr, timeStr, tz) {
  const [y, mo, d] = dateStr.split('-').map(Number);
  const [hh, mi, ss = 0] = String(timeStr).split(':').map(Number);
  const guess = Date.UTC(y, mo - 1, d, hh, mi, ss);
  const o1 = tzOffset(guess, tz);
  let t = guess - o1;
  const o2 = tzOffset(t, tz);
  if (o2 !== o1) {
    const t2 = guess - o2;
    // Prefer the candidate whose wall clock matches; else (gap) the later one.
    t = tzOffset(t2, tz) === o2 ? Math.min(t, t2) : Math.max(t, t2);
  }
  return t;
}

export function localDate(ms, tz) {
  const p = zonedParts(ms, tz);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

export function addDays(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MO = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// "Fri Jan 8"
export function fmtDay(ms, tz) {
  const p = zonedParts(ms, tz);
  const wd = new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay();
  return `${WD[wd]} ${MO[p.month - 1]} ${p.day}`;
}

// "4:00 PM"
export function fmtTime(ms, tz) {
  const p = zonedParts(ms, tz);
  const h12 = p.hour % 12 === 0 ? 12 : p.hour % 12;
  return `${h12}:${String(p.minute).padStart(2, '0')} ${p.hour < 12 ? 'AM' : 'PM'}`;
}

// ── Settings ─────────────────────────────────────────────────────────────────

function num(v, dflt) {
  const n = typeof v === 'number' ? v : parseFloat(v);
  return Number.isFinite(n) ? n : dflt;
}
function hhmm(v, dflt) {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(v || ''));
  return m ? `${m[1].padStart(2, '0')}:${m[2]}` : dflt;
}

// owner_settings row (Postgres types come back as strings) → plain numbers/strings.
export function normalizeSettings(row = {}) {
  return {
    automation_enabled: row.automation_enabled === true,
    dry_run: row.dry_run !== false, // anything but an explicit false = dry run
    pool_target_temp: num(row.pool_target_temp, 90),
    checkin_ready_time: hhmm(row.checkin_ready_time, '16:00'),
    morning_ready_time: hhmm(row.morning_ready_time, '08:00'),
    checkout_time: hhmm(row.checkout_time, '10:00'),
    controller_pump_on: hhmm(row.controller_pump_on, '08:30'),
    controller_pump_off: hhmm(row.controller_pump_off, '20:00'),
    heat_rate_f_per_hr: num(row.heat_rate_f_per_hr, 2.5),
    cool_rate_f_per_hr: num(row.cool_rate_f_per_hr, 0.8),
    preheat_buffer_minutes: num(row.preheat_buffer_minutes, 120),
    max_preheat_hours: num(row.max_preheat_hours, 36),
    timezone: row.timezone || 'America/New_York',
    // The pool system's own Filter Pump schedule (equipment clock), see _equip_schedule.js.
    pump_schedule_enabled: row.pump_schedule_enabled !== false,
    heated_pump_start: hhmm(row.heated_pump_start, '04:00'),
    normal_pump_start: hhmm(row.normal_pump_start, '08:00'),
    normal_pump_stop: hhmm(row.normal_pump_stop, '20:00'),
    pump_schedule_device_id: num(row.pump_schedule_device_id, 1),
  };
}

// Lead time (ms) needed to bring the pool from estTemp to target.
export function leadMs(settings, estTemp) {
  const maxMs = Math.max(0, settings.max_preheat_hours) * HOUR;
  const rate = settings.heat_rate_f_per_hr;
  if (estTemp === null || estTemp === undefined || !Number.isFinite(estTemp) || !(rate > 0)) return maxMs;
  const hours = Math.max(0, settings.pool_target_temp - estTemp) / rate + settings.preheat_buffer_minutes / 60;
  return Math.min(maxMs, Math.max(0, hours * HOUR));
}

// Estimated current pool water temperature.
// lastPumpReading: latest pool_readings row with pool_pump = 1 ({ read_at, pool_temp }).
// The sensor is in the plumbing, so only pump-on readings are real; if the pump has been
// off since, subtract cool_rate × hours elapsed. Readings older than max_preheat_hours
// are not trusted (→ null → max lead).
export function estimateTemp({ lastPumpReading, pumpOnNow, now, settings }) {
  if (!lastPumpReading || lastPumpReading.pool_temp === null || lastPumpReading.pool_temp === undefined) return null;
  const temp = Number(lastPumpReading.pool_temp);
  const at = new Date(lastPumpReading.read_at).getTime();
  if (!Number.isFinite(temp) || !Number.isFinite(at)) return null;
  const age = Math.max(0, now - at);
  if (age > settings.max_preheat_hours * HOUR) return null;
  if (pumpOnNow && age <= 5 * MIN) return temp;
  return temp - Math.max(0, settings.cool_rate_f_per_hr) * (age / HOUR);
}

// ── Periods ──────────────────────────────────────────────────────────────────

// Heated, non-cancelled stays → merged heating periods (sorted).
// Each: { stays: [ids], deadlines: [{ at, kind: 'arrival'|'morning', stay_id }], end, endStayId }.
export function buildPeriods(stays, settings) {
  const tz = settings.timezone;
  const list = (stays || [])
    .filter((s) => s && s.pool_heat && !s.cancelled && s.check_in && s.check_out && s.check_out > s.check_in)
    .slice()
    .sort((a, b) => (a.check_in < b.check_in ? -1 : a.check_in > b.check_in ? 1 : a.id - b.id));

  const groups = [];
  for (const s of list) {
    const g = groups[groups.length - 1];
    if (g && s.check_in <= g.lastOut) {
      g.stays.push(s);
      if (s.check_out > g.lastOut) g.lastOut = s.check_out;
    } else {
      groups.push({ stays: [s], lastOut: s.check_out });
    }
  }

  return groups.map((g) => {
    let end = -Infinity;
    let endStayId = null;
    const deadlines = [];
    for (const s of g.stays) {
      const e = zonedToUtc(s.check_out, settings.checkout_time, tz);
      if (e > end) { end = e; endStayId = s.id; }
      deadlines.push({ at: zonedToUtc(s.check_in, settings.checkin_ready_time, tz), kind: 'arrival', stay_id: s.id });
      for (let d = addDays(s.check_in, 1); d <= s.check_out; d = addDays(d, 1)) {
        deadlines.push({ at: zonedToUtc(d, settings.morning_ready_time, tz), kind: 'morning', stay_id: s.id });
      }
    }
    // Drop deadlines at/after the end, and same-instant duplicates (merged stays).
    const seen = new Set();
    const dl = deadlines
      .filter((d) => d.at < end)
      .sort((a, b) => a.at - b.at)
      .filter((d) => (seen.has(d.at) ? false : (seen.add(d.at), true)));
    return { stays: g.stays.map((s) => s.id), deadlines: dl, end, endStayId };
  });
}

// ── Plan ─────────────────────────────────────────────────────────────────────

// state: { preheat: { [stayId]: startedAtMs }, pumpWindows: { [deadlineMs]: openedAtMs } }
// Returns {
//   heating: bool, pumpOn: bool, setPoint: number|null,
//   activeStayIds: [...], stayId (for logs), lead (ms, now),
//   state: { preheat, pumpWindows }  (pruned + newly latched),
//   preview: { generated_at, est_temp, lead_minutes, summary, items: [{ at, kind, stay_id, text }] }
// }
export function planAt({ stays, settings: rawSettings, now, estTemp = null, state = {}, horizonDays = 14 }) {
  const settings = normalizeSettings(rawSettings); // idempotent
  const tz = settings.timezone;
  const lead = leadMs(settings, estTemp);
  const periods = buildPeriods(stays, settings);

  const prevPreheat = (state && state.preheat) || {};
  const prevPump = (state && state.pumpWindows) || {};
  const preheat = {};
  const pumpWindows = {};

  let heating = false;
  let pumpOn = false;
  let activeStayIds = [];
  let stayId = null;
  let nextDeadline = null;

  for (const p of periods) {
    if (p.end <= now) continue;
    const first = p.deadlines.length ? p.deadlines[0].at : p.end;
    const latchedAt = p.stays.map((id) => prevPreheat[id]).find((v) => v);
    const started = !!latchedAt || now >= first - lead;
    if (started) {
      for (const id of p.stays) preheat[id] = latchedAt || now;
      if (!heating) {
        heating = true;
        activeStayIds = p.stays.slice();
        // Attribute to the stay whose deadline is next, else the one ending the period.
        const nd = p.deadlines.find((d) => d.at > now);
        stayId = nd ? nd.stay_id : p.endStayId;
      }
    }
    for (const d of p.deadlines) {
      if (d.at <= now) continue;
      if (!nextDeadline || d.at < nextDeadline.at) nextDeadline = d;
      const key = String(d.at);
      const open = !!prevPump[key] || (started && now >= d.at - lead);
      if (open) {
        pumpWindows[key] = prevPump[key] || now;
        pumpOn = true;
      }
    }
  }

  const preview = buildPreview({ periods, settings, now, lead, estTemp, heating, pumpOn, activeStayIds, nextDeadline, horizonDays });

  return {
    heating,
    pumpOn,
    setPoint: heating ? settings.pool_target_temp : null,
    activeStayIds,
    stayId,
    lead,
    state: { preheat, pumpWindows },
    preview,
  };
}

// Lead estimate for a future morning deadline during a stay: assume the pool reached
// target at the previous evening's filter-pump stop and cooled since.
function modeledMorningLead(settings, deadlineAt) {
  const tz = settings.timezone;
  const prevDay = addDays(localDate(deadlineAt, tz), -1);
  const pumpOff = zonedToUtc(prevDay, settings.controller_pump_off, tz);
  const hrs = Math.max(0, (deadlineAt - pumpOff) / HOUR);
  return leadMs(settings, settings.pool_target_temp - settings.cool_rate_f_per_hr * hrs);
}

function approx(ms) { return Math.round(ms / (5 * MIN)) * 5 * MIN; }

function buildPreview({ periods, settings, now, lead, estTemp, heating, pumpOn, activeStayIds, nextDeadline, horizonDays }) {
  const tz = settings.timezone;
  const horizon = now + horizonDays * 24 * HOUR;
  const items = [];
  for (const p of periods) {
    if (p.end <= now) continue;
    for (const d of p.deadlines) {
      if (d.at <= now || d.at > horizon) continue;
      const isNext = nextDeadline && d.at === nextDeadline.at;
      const l = isNext || d.kind === 'arrival' ? lead : modeledMorningLead(settings, d.at);
      const start = Math.max(now, d.at - l);
      const startTxt = start <= now ? 'now' : `~${fmtTime(approx(start), tz)}`;
      const startDay = start <= now ? '' : (localDate(start, tz) !== localDate(d.at, tz) ? ` ${fmtDay(start, tz)}` : '');
      let text;
      if (d.kind === 'arrival' && d.at === p.deadlines[0].at) {
        text = `${fmtDay(d.at, tz)}: pre-heat ${start <= now ? 'running' : 'starts ' + startTxt + startDay} for ${fmtTime(d.at, tz)} arrival`;
      } else if (d.kind === 'arrival') {
        text = `${fmtDay(d.at, tz)}: pump on ${startTxt}${startDay} for ${fmtTime(d.at, tz)} arrival (back-to-back, heater stays on)`;
      } else {
        text = `${fmtDay(d.at, tz)}: pump on ${startTxt}${startDay} for ${fmtTime(d.at, tz)}`;
      }
      items.push({ at: new Date(d.at).toISOString(), start: new Date(start).toISOString(), kind: d.kind, stay_id: d.stay_id, text });
    }
    if (p.end <= horizon) {
      items.push({
        at: new Date(p.end).toISOString(), start: new Date(p.end).toISOString(), kind: 'end', stay_id: p.endStayId,
        text: `${fmtDay(p.end, tz)}: heating ends ${fmtTime(p.end, tz)} (checkout) — heater off`,
      });
    }
  }
  items.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));

  const tgt = settings.pool_target_temp;
  const est = estTemp === null || estTemp === undefined ? 'unknown' : `~${Math.round(estTemp)}°F`;
  let summary;
  if (heating) {
    summary = `Heating active (stay ${activeStayIds.map((id) => '#' + id).join(', ')}): heater on, set point ${tgt}°F` +
      (pumpOn ? ', pump forced on' : ', pump on its own schedule') + `. Pool ${est}.`;
  } else if (items.length) {
    summary = `Idle. Pool ${est}. Next: ${items[0].text}`;
  } else {
    summary = `Idle. No heated stays in the next ${horizonDays} days. Pool ${est}.`;
  }

  return {
    generated_at: new Date(now).toISOString(),
    est_temp: estTemp === null || estTemp === undefined ? null : Math.round(estTemp * 10) / 10,
    lead_minutes: Math.round(lead / MIN),
    heating,
    pump_on: pumpOn,
    summary,
    items: items.slice(0, 60),
  };
}
