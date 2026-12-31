// api/_automation.js — pool-heat automation for paid stays + iCal stay sync.
// CONTRACT (called once per minute from pool-health, after reconcile):
//   await runAutomation({ sb, iaqua, status, now, notifier });
// (env / fetchFn are optional injection points for tests.)
//
// Each run:
//   1. iCal sync (at most every 30 min, gated by owner_settings.last_ical_sync_at).
//   2. Plan (api/_heat_plan.js): heated stays → desired pool heater / set point / pump.
//   3. Executor: edge-triggered, retried, logged. Safety rules:
//      • automation_enabled = false → compute + store the preview only, send nothing.
//      • owner pause (owner_settings.automation_hold_until in the future) → same; when it
//        ends every equipment state is re-checked from scratch (hand changes forgotten).
//      • dry_run = true            → log intended commands once per desired-state change, send nothing.
//      • spa in use (spa pump on, spa heater on, spa_timer active / shutting_off, or the
//        spa_timer row changed < 3 min ago) → send nothing this tick (the RS-4 Combo
//        shares heater and valves).
//      • only send when actual ≠ desired; ≤ 3 attempts per desired value, ≥ 2 min apart;
//        then alert the owner once and stop until the desired state changes.
//        Exception: pool pump ON and the pool heater (on for a stay, off at checkout).
//        The cloud link can drop for hours and often answers 502 to a command that
//        then works, so every tick re-reads the real state first; after 3 tries
//        that still don't show the change it alerts once (push + email) and keeps
//        retrying every 3 min for as long as it is wanted, then says when it took.
//      • a hand change after the automation achieved a state → log 'manual_override'
//        and don't fight it until the desired state changes.
//      • the pump is never forced OFF; the heater is turned off at the end of a period
//        at checkout (always, once — see observeHeaterOwnership).
//      • the attempt is persisted BEFORE the (toggle) command is sent; if that save
//        fails nothing is sent, so a lost write can never cause a double toggle.
//
// iAqualink commands used — UNVERIFIED on this controller (RS-4 Combo):
//   set_pool_heater (toggle), set_pool_pump (toggle),
//   set_temps { temp1: <current spa set point>, temp2: <pool target> }.
// A set_temps that changes the spa set point is treated as a swapped mapping: it is
// blocked and the owner is alerted.

import { syncStays } from './_stays_sync.js';
import { planAt, normalizeSettings, estimateTemp, localDate, addDays, zonedToUtc } from './_heat_plan.js';
import { runPumpSchedule } from './_equip_schedule.js';

const MIN = 60 * 1000;
export const SYNC_INTERVAL_MS = 30 * MIN;
export const MAX_ATTEMPTS = 3;
export const RETRY_GAP_MS = 2 * MIN;
export const PUMP_RETRY_GAP_MS = 3 * MIN;
const keepsRetrying = (key, d) => (key === 'pool_pump' && d === 'on') || key === 'pool_heater';
const KEYS = ['pool_set_point', 'pool_pump', 'pool_heater'];
const POOL_TARGET_MIN = 60;
const POOL_TARGET_MAX = 95;

const LABEL = { pool_heater: 'Pool heater', pool_pump: 'Pool pump', pool_set_point: 'Pool set point' };

// ── Helpers ──────────────────────────────────────────────────────────────────

export function spaInUse(status, timerState) {
  return !!status && (status.spa_pump === 'on' || status.spa_heater === 'on' ||
    timerState === 'active' || timerState === 'shutting_off' || timerState === 'settling' || timerState === 'unknown');
}

function actualOf(status, key) {
  if (key === 'pool_set_point') {
    const n = Number(status.pool_set_point);
    return status.pool_set_point === null || status.pool_set_point === undefined || !Number.isFinite(n) ? null : n;
  }
  const v = status[key];
  return v === 'on' || v === 'off' ? v : null;
}

function spaSetPoint(status) {
  const raw = status && status._raw && status._raw.spa_set_point;
  const n = parseInt(raw !== undefined && raw !== null && raw !== '' ? raw : NaN, 10);
  return Number.isFinite(n) && n >= 70 && n <= 104 ? n : null;
}

function actionName(key, desired) {
  if (key === 'pool_set_point') return 'set_pool_temp';
  return `${key}_${desired}`;
}

// Command for a key → { cmd, params } or { error }.
function commandFor(key, desired, status) {
  if (key === 'pool_heater') return { cmd: 'set_pool_heater', params: {} };
  if (key === 'pool_pump') return { cmd: 'set_pool_pump', params: {} };
  const spa = spaSetPoint(status);
  if (spa === null) return { error: 'spa set point unknown — not sending set_temps' };
  if (!(desired >= POOL_TARGET_MIN && desired <= POOL_TARGET_MAX)) return { error: `pool target ${desired}°F outside ${POOL_TARGET_MIN}–${POOL_TARGET_MAX}` };
  return { cmd: 'set_temps', params: { temp1: spa, temp2: desired } };
}

function describe(c) {
  const p = Object.keys(c.params || {}).length ? ' ' + JSON.stringify(c.params) : '';
  return `${c.cmd}${p}`;
}

// Is `now` within ±5 min of the controller's own scheduled pump-off?
function nearScheduledPumpOff(now, settings) {
  const tz = settings.timezone;
  const t = zonedToUtc(localDate(now, tz), settings.controller_pump_off, tz);
  return Math.abs(now - t) <= 5 * MIN;
}

export function emptyState() {
  return { preheat: {}, pumpWindows: {}, heaterOwned: false, exec: {}, spaPaused: false, setTempsBlocked: false, preview: null };
}

function cleanState(s) {
  const base = emptyState();
  if (!s || typeof s !== 'object') return base;
  return {
    ...base,
    ...s,
    preheat: { ...(s.preheat || {}) },
    pumpWindows: { ...(s.pumpWindows || {}) },
    exec: JSON.parse(JSON.stringify(s.exec || {})),
  };
}

// Heater ownership for the end-of-stay shutoff. The automation takes charge of the
// heater for the whole heated period, however it was switched on (by hand or by us),
// so it is always turned off once at checkout. A heater seen OFF is released, so after
// that one shutoff the owner can switch it on by hand between stays and it is left alone.
export function observeHeaterOwnership({ plan, status, state, spaBusy }) {
  if (!spaBusy && status.pool_heater === 'off') state.heaterOwned = false;
  if (plan.heating) state.heaterOwned = true;
}

// Desired equipment state from the plan + ownership. null = "don't care".
export function computeDesired(plan, state) {
  return {
    pool_heater: plan.heating ? 'on' : (state.heaterOwned ? 'off' : null),
    pool_set_point: plan.heating ? plan.setPoint : null,
    pool_pump: plan.pumpOn ? 'on' : null,
  };
}

// ── Executor ─────────────────────────────────────────────────────────────────
// Mutates `state`. Injected: iaqua.command, log(entry), alert(msg), saveState(state) → bool.
export async function runExecutor({ desired, status, state, settings, now, spaBusy, iaqua, log, alert, saveState, stayId = null }) {
  const enabled = settings.automation_enabled === true;
  const dryRun = settings.dry_run !== false;

  if (spaBusy) {
    state.spaPaused = true;
    return { action: 'spa_in_use', sent: [] };
  }
  if (state.spaPaused) {
    // Spa session just ended: re-check everything from scratch (the shared heater /
    // valves may have moved), but keep give-ups and dry-run bookkeeping.
    for (const e of Object.values(state.exec || {})) { e.achieved = false; e.overridden = false; e.attempts = 0; e.lastAttemptAt = null; }
    state.spaPaused = false;
  }

  // Ownership: a heater seen OFF is nobody's; if it is turned on again by hand it is
  // the owner's, and we leave it alone at the end of the period.
  if (status.pool_heater === 'off') state.heaterOwned = false;

  if (!enabled) {
    state.exec = {};
    return { action: 'disabled', sent: [] };
  }

  const toSend = [];
  const logs = [];
  const alerts = [];

  for (const key of KEYS) {
    const d = desired[key];
    if (d === null || d === undefined) { delete state.exec[key]; continue; }
    let e = state.exec[key];
    if (!e || e.desired !== d) {
      e = state.exec[key] = { desired: d, attempts: 0, lastAttemptAt: null, achieved: false, overridden: false, gaveUp: false, dryLogged: false };
    }
    const actual = actualOf(status, key);
    if (actual === null) continue; // unknown → never act on a guess

    // set_temps sanity: if the spa set point moved after our command, the temp1/temp2
    // mapping is probably swapped on this controller. Stop and alert.
    if (key === 'pool_set_point' && e.sentSpa !== undefined && e.sentSpa !== null && !e.verified) {
      const spaNow = spaSetPoint(status);
      if (spaNow !== null && spaNow !== e.sentSpa) {
        state.setTempsBlocked = true;
        e.gaveUp = true;
        e.verified = true;
        logs.push({ action: 'set_pool_temp', success: false, detail: `spa set point changed ${e.sentSpa}→${spaNow} after set_temps — temp1/temp2 mapping may be swapped; set_temps blocked` });
        alerts.push({ title: 'Pool automation: set point command looks wrong', body: `After setting the pool to ${d}°F the spa set point changed from ${e.sentSpa}°F to ${spaNow}°F. The automation has stopped changing set points. Check both set points in the iAqualink app, then turn automation off and on again to re-enable.` });
        continue;
      }
    }

    if (actual === d) {
      if (!e.achieved) {
        e.achieved = true;
        if (e.slowAlerted) {
          logs.push({ action: actionName(key, d), success: true, detail: `${LABEL[key]} is now ${d} (after ${e.attempts} attempts)` });
          alerts.push({ title: `Pool automation: ${LABEL[key].toLowerCase()} responded`, body: `The ${LABEL[key].toLowerCase()} is now ${d}.` });
        }
        if (e.sentSpa !== undefined) e.verified = true;
        if (key === 'pool_heater' && d === 'on' && e.attempts > 0) state.heaterOwned = true;
      }
      continue;
    }

    // Mismatch.
    if (e.achieved) {
      if (key === 'pool_pump' && d === 'on' && nearScheduledPumpOff(now, settings)) {
        // The controller's own filter schedule switched the pump off inside a forced
        // window — not a hand change. Re-assert.
        e.achieved = false; e.attempts = 0; e.lastAttemptAt = null;
      } else {
        if (!e.overridden) {
          e.overridden = true;
          logs.push({ action: 'manual_override', success: true, detail: `${LABEL[key]} changed by hand to ${actual} (automation wanted ${d}); not overriding until the plan changes` });
        }
        continue;
      }
    }
    if (e.overridden || e.gaveUp) continue;
    if (key === 'pool_set_point' && state.setTempsBlocked) continue;

    if (e.attempts >= MAX_ATTEMPTS && keepsRetrying(key, d)) {
      if (now - (e.lastAttemptAt || 0) < PUMP_RETRY_GAP_MS) continue;
      if (!e.slowAlerted) {
        e.slowAlerted = true;
        logs.push({ action: actionName(key, d), success: false, detail: `still ${actual} after ${e.attempts} attempts (wanted ${d}); retrying every ${PUMP_RETRY_GAP_MS / MIN} min` });
        alerts.push({ title: `Pool automation: ${LABEL[key].toLowerCase()} not responding yet`, body: `Tried ${e.attempts} times to turn the ${LABEL[key].toLowerCase()} ${d}, but the controller still reports ${actual} (the pool system's internet link may be dropping). The automation keeps retrying every ${PUMP_RETRY_GAP_MS / MIN} minutes.` });
      }
      // fall through: send another attempt
    } else if (e.attempts >= MAX_ATTEMPTS) {
      if (now - (e.lastAttemptAt || 0) >= RETRY_GAP_MS) {
        e.gaveUp = true;
        logs.push({ action: actionName(key, d), success: false, detail: `gave up: still ${actual} after ${e.attempts} attempts (wanted ${d})` });
        alerts.push({ title: `Pool automation: ${LABEL[key].toLowerCase()} not responding`, body: `Tried ${e.attempts} times to set the ${LABEL[key].toLowerCase()} to ${d}, but the controller still reports ${actual}. The automation stopped retrying until the plan changes. Please check the iAqualink app.` });
      }
      continue;
    }
    if (e.attempts > 0 && now - (e.lastAttemptAt || 0) < RETRY_GAP_MS) continue;

    const c = commandFor(key, d, status);
    if (c.error) {
      // Not sendable right now (e.g. spa set point not reported). Log once, re-check
      // every tick; no attempt is counted.
      if (!e.blockedLogged) {
        e.blockedLogged = true;
        logs.push({ action: actionName(key, d), success: false, dry_run: dryRun, detail: c.error });
      }
      continue;
    }

    if (dryRun) {
      if (!e.dryLogged) {
        e.dryLogged = true;
        logs.push({ action: actionName(key, d), dry_run: true, success: true, detail: `DRY RUN — would send ${describe(c)} (${LABEL[key]} ${actual} → ${d})` });
      }
      continue;
    }

    e.attempts += 1;
    e.lastAttemptAt = now;
    if (key === 'pool_set_point') e.sentSpa = c.params.temp1;
    toSend.push({ key, desired: d, actual, attempt: e.attempts, ...c });
  }

  // Persist attempts BEFORE sending toggles: a failed save means no command.
  if (toSend.length) {
    const saved = await saveState(state);
    if (!saved) {
      for (const s of toSend) logs.push({ action: actionName(s.key, s.desired), success: false, detail: `not sent: could not save automation state` });
      for (const s of toSend) { const e = state.exec[s.key]; e.attempts -= 1; }
      toSend.length = 0;
    }
  }

  const sent = [];
  for (const s of toSend) {
    try {
      await iaqua.command(s.cmd, s.params);
      sent.push(s);
      logs.push({ action: actionName(s.key, s.desired), success: true, detail: `sent ${describe(s)} (${LABEL[s.key]} ${s.actual} → ${s.desired}, attempt ${s.attempt}${keepsRetrying(s.key, s.desired) ? '' : '/' + MAX_ATTEMPTS})` });
    } catch (err) {
      logs.push({ action: actionName(s.key, s.desired), success: false, detail: `${describe(s)} failed (attempt ${s.attempt}${keepsRetrying(s.key, s.desired) ? '' : '/' + MAX_ATTEMPTS}): ${String(err && err.message || err).slice(0, 300)}` });
    }
  }

  for (const l of logs) await log({ stay_id: stayId, dry_run: false, ...l });
  for (const a of alerts) await alert(a);

  const action = sent.length ? 'commands' : (logs.some((l) => l.dry_run) ? 'dry_run' : 'none');
  return { action, sent, logs };
}

// ── Orchestration ────────────────────────────────────────────────────────────

async function latestPumpReading(sb) {
  const { data, error } = await sb.from('pool_readings')
    .select('read_at, pool_temp')
    .eq('pool_pump', 1)
    .not('pool_temp', 'is', null)
    .order('read_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) { console.error('[automation] readings query failed:', error.message); return null; }
  return data || null;
}

export const SPA_SETTLE_MS = 3 * MIN;

// spa_timer.state, or 'settling' when the spa row changed in the last few minutes (e.g.
// reconcile shut the spa down earlier in this very run and the valves are still moving),
// or 'unknown' when it can't be read. All but 'idle' count as "spa in use".
async function spaTimerState(sb, now) {
  const { data, error } = await sb.from('spa_timer').select('state, updated_at').eq('id', 1).maybeSingle();
  if (error) return 'unknown'; // can't tell → treat the spa as busy
  const state = (data && data.state) || 'idle';
  const u = data && data.updated_at;
  const at = typeof u === 'number' ? u : (u ? Date.parse(u) : NaN);
  if (state === 'idle' && Number.isFinite(at) && now - at >= 0 && now - at < SPA_SETTLE_MS) return 'settling';
  return state;
}

export async function runAutomation({ sb, iaqua, status, now = Date.now(), notifier, env = process.env, fetchFn = globalThis.fetch, callVia = null, endpointIds = [] }) {
  const { data: row, error: rowErr } = await sb.from('owner_settings').select('*').eq('id', 1).maybeSingle();
  if (rowErr || !row) {
    console.error('[automation] owner_settings unavailable:', rowErr ? rowErr.message : 'no row');
    return { action: 'no_settings' };
  }
  const settings = normalizeSettings(row);
  const tz = settings.timezone;
  const state = cleanState(row.automation_state);
  const extra = {};

  const writeLog = async (entry) => {
    const { error } = await sb.from('automation_log').insert(entry);
    if (error) console.error('[automation] log insert failed:', error.message);
  };
  const saveState = async (st) => {
    const { error } = await sb.from('owner_settings').update({ automation_state: st, ...extra }).eq('id', 1);
    if (error) { console.error('[automation] state save failed:', error.message); return false; }
    return true;
  };

  // 1. iCal sync.
  const lastSync = row.last_ical_sync_at ? Date.parse(row.last_ical_sync_at) : 0;
  if (!lastSync || now - lastSync >= SYNC_INTERVAL_MS) {
    extra.last_ical_sync_at = new Date(now).toISOString();
    try {
      await syncStays({
        sb, now, tz, fetchFn,
        feeds: [{ source: 'airbnb', url: env.AIRBNB_ICAL_URL }, { source: 'vrbo', url: env.VRBO_ICAL_URL }],
      });
    } catch (e) {
      console.error('[automation] ical sync error:', e.message);
    }
  }

  // 2. Heated stays.
  const today = localDate(now, tz);
  const { data: stays, error: staysErr } = await sb.from('stays')
    .select('id, source, label, check_in, check_out, pool_heat, cancelled')
    .eq('pool_heat', true)
    .eq('cancelled', false)
    .gte('check_out', addDays(today, -1))
    .order('check_in', { ascending: true });
  if (staysErr) {
    // Without the stay list we can't know what is wanted: change nothing.
    console.error('[automation] stays query failed:', staysErr.message);
    if (extra.last_ical_sync_at) await saveState(state);
    return { action: 'no_stays' };
  }

  // 3. Estimated pool temperature.
  const pumpOnNow = status.pool_pump === 'on';
  const liveTemp = Number(status.pool_temp);
  const lastPumpReading = pumpOnNow && status.pool_temp !== null && status.pool_temp !== undefined && Number.isFinite(liveTemp)
    ? { read_at: new Date(now).toISOString(), pool_temp: liveTemp }
    : await latestPumpReading(sb);
  const estTemp = estimateTemp({ lastPumpReading, pumpOnNow, now, settings });

  // 4. Plan.
  const plan = planAt({ stays: stays || [], settings, now, estTemp, state });
  state.preheat = plan.state.preheat;
  state.pumpWindows = plan.state.pumpWindows;
  state.preview = plan.preview;
  if (!settings.automation_enabled) state.setTempsBlocked = false; // off/on re-arms set_temps

  // 5. Execute.
  const timer = await spaTimerState(sb, now);
  const spaBusy = spaInUse(status, timer);
  // Ownership is observed before desired is computed.
  observeHeaterOwnership({ plan, status, state, spaBusy });
  const desired = computeDesired(plan, state);
  state.desired = desired;
  state.last_run_at = new Date(now).toISOString();

  const alert = async (a) => {
    try { await notifier.alert({ title: a.title, body: a.body, email: true, tag: 'automation' }); }
    catch (e) { console.error('[automation] alert failed:', e.message); }
  };

  // Owner pause (owner app → Controls): send nothing until automation_hold_until.
  const holdUntil = row.automation_hold_until ? Date.parse(row.automation_hold_until) : 0;
  const held = settings.automation_enabled === true && holdUntil > now;

  let result;
  try {
    if (held) {
      state.held = true;
      return { action: 'held', sent: [], desired, heating: plan.heating, pumpOn: plan.pumpOn, estTemp };
    }
    if (state.held) {
      // Pause over: re-check everything from scratch (the owner may have switched things).
      for (const e of Object.values(state.exec || {})) { e.achieved = false; e.overridden = false; e.attempts = 0; e.lastAttemptAt = null; e.gaveUp = false; }
      state.held = false;
      await writeLog({ stay_id: plan.stayId, dry_run: false, action: 'owner_hold', success: true, detail: 'Owner pause ended — automation resumed' });
    }
    result = await runExecutor({ desired, status, state, settings, now, spaBusy, iaqua, log: writeLog, alert, saveState, stayId: plan.stayId });
    // 6. The equipment's own Filter Pump schedule (isolated: never blocks the above).
    if (callVia && endpointIds.length) {
      try {
        result.pumpSchedule = await runPumpSchedule({ stays: stays || [], settings, state, now, callVia, endpointIds, log: writeLog, alert });
      } catch (e) {
        console.error('[automation] pump schedule error:', e.message);
      }
    }
  } finally {
    await saveState(state);
  }
  return { ...result, desired, heating: plan.heating, pumpOn: plan.pumpOn, estTemp };
}
