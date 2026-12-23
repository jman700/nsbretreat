// api/_equip_schedule.js — keeps the pool system's OWN Filter Pump schedule (iAqualink
// app → gear → Schedules) in step with paid pool-heat stays.
//
// Why: the equipment runs its schedule by itself, with or without internet. Starting
// the pump early on the equipment (heater enabled at the target) means the morning
// heat-up no longer depends on a 4 AM cloud command getting through.
//
//   heated stay  : from noon the day before check-in until checkout →
//                  Filter Pump  heated_pump_start – normal_pump_stop   (default 04:00–20:00)
//   otherwise    : Filter Pump  normal_pump_start – normal_pump_stop   (default 08:00–20:00)
// Times are the equipment clock's, as the app shows them.
//
// Redundancy (Jandy's cloud often answers 502 to a change it then makes, and the
// controller's link drops for minutes at a time):
//   • a send is never trusted, success or error: the schedule list is re-read;
//   • while unconfirmed: re-check every 3 min; re-send only after 2 checks that still
//     show the old times; after 3 sends + 2 checks → push + email alert, then keep
//     re-checking and re-send every 30 min until it takes (and say so when it does);
//   • not readable at all for 45 min (offline) → the same alert;
//   • once confirmed, re-verified every 6 h. A change made by hand in the app is
//     logged + alerted once and left alone until the wanted schedule changes.
// Only an EXISTING schedule for the pump device is edited; none is added or deleted.

import { zonedToUtc, addDays } from './_heat_plan.js';
import { readSchedules, buildEdit, isOfflineBody } from './_schedules.js';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
export const CHECK_GAP_MS = 3 * MIN;
export const CHECKS_PER_SEND = 2;
export const MAX_SENDS = 3;
export const RESEND_GAP_MS = 30 * MIN;
export const VERIFY_GAP_MS = 6 * HOUR;
export const UNREADABLE_ALERT_MS = 45 * MIN;

const fmt12 = (t) => {
  const [h, m] = t.split(':').map(Number);
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
};
const range = (a, b) => `${fmt12(a)} – ${fmt12(b)}`;

/** Which Filter Pump schedule is wanted right now. */
export function wantedPumpSchedule({ stays, settings, now }) {
  const tz = settings.timezone;
  for (const s of stays || []) {
    if (!s.pool_heat || s.cancelled) continue;
    const from = zonedToUtc(addDays(s.check_in, -1), '12:00', tz);
    const until = zonedToUtc(s.check_out, settings.checkout_time, tz);
    if (now >= from && now < until) {
      return { mode: 'heated', start: settings.heated_pump_start, stop: settings.normal_pump_stop, stayId: s.id ?? null, until };
    }
  }
  return { mode: 'normal', start: settings.normal_pump_start, stop: settings.normal_pump_stop, stayId: null };
}

function fresh(want, now) {
  return {
    key: `${want.start}-${want.stop}`, mode: want.mode, start: want.start, stop: want.stop, stayId: want.stayId,
    since: now, confirmed: false, confirmedAt: null, overridden: false,
    lastCheckAt: 0, sends: 0, lastSendAt: null, checksSinceSend: 0,
    alerted: false, dryLogged: false, missingAlerted: false, lastSeen: null, note: null,
  };
}

/**
 * One tick. Mutates state.pumpSchedule. Injected:
 *   callVia(endpointId, command, params), endpointIds, log(entry), alert({title, body}).
 */
export async function runPumpSchedule({ stays, settings, state, now, callVia, endpointIds, log, alert, sleep }) {
  if (!settings.automation_enabled || !settings.pump_schedule_enabled) return { action: 'disabled' };
  const want = wantedPumpSchedule({ stays, settings, now });
  let st = state.pumpSchedule;
  if (!st || st.key !== `${want.start}-${want.stop}`) {
    st = state.pumpSchedule = fresh(want, now);
    await log({ action: 'pump_schedule', success: true, dry_run: false, stay_id: want.stayId,
      detail: `wanted: Filter Pump ${range(want.start, want.stop)} (${want.mode === 'heated' ? `heated stay #${want.stayId}` : 'normal'})` });
  }
  st.mode = want.mode; st.stayId = want.stayId;

  const settled = st.confirmed || st.overridden;
  if (now - (st.lastCheckAt || 0) < (settled ? VERIFY_GAP_MS : CHECK_GAP_MS)) return { action: 'wait' };
  st.lastCheckAt = now;

  const read = await readSchedules(callVia, endpointIds, st.endpoint || null, sleep ? { sleep } : undefined);
  if (!read.list) {
    st.note = read.offline ? 'controller offline' : 'schedules not readable';
    if (!st.confirmed && !st.alerted && now - st.since >= UNREADABLE_ALERT_MS) {
      st.alerted = true;
      await alert({ title: 'Pool pump schedule not confirmed',
        body: `For ${Math.round((now - st.since) / MIN)} min the pool system could not be reached to set the Filter Pump schedule to ${range(st.start, st.stop)} (${st.note}). The automation keeps trying. Check the iAqualink app → gear → Schedules.` });
    }
    return { action: 'unreadable' };
  }
  st.endpoint = read.endpoint;
  const devId = Number(settings.pump_schedule_device_id);
  const sched = read.list.schedules.filter((s) => Number(s.deviceId) === devId);
  if (sched.length !== 1) {
    st.note = sched.length ? 'more than one pump schedule' : 'no pump schedule';
    if (!st.missingAlerted) {
      st.missingAlerted = true;
      await log({ action: 'pump_schedule', success: false, dry_run: false, detail: `${st.note} for device ${devId}; not changing anything` });
      await alert({ title: 'Pool pump schedule: check the app',
        body: `Expected exactly one Filter Pump schedule in the iAqualink app (gear → Schedules), found ${sched.length}. The automation does not add or delete schedules, so it changed nothing.` });
    }
    return { action: 'no_schedule' };
  }
  const cur = sched[0];
  st.lastSeen = { start: cur.start, stop: cur.stop, days: cur.days };
  st.note = null;

  if (cur.start === st.start && cur.stop === st.stop) {
    if (!st.confirmed) {
      st.confirmed = true; st.confirmedAt = now; st.overridden = false;
      await log({ action: 'pump_schedule', success: true, dry_run: false, stay_id: st.stayId,
        detail: `confirmed on the equipment: Filter Pump ${range(st.start, st.stop)}${st.sends ? ` (after ${st.sends} send${st.sends > 1 ? 's' : ''})` : ' (already set)'}` });
      if (st.alerted) {
        await alert({ title: 'Pool pump schedule confirmed', body: `The Filter Pump schedule is now ${range(st.start, st.stop)}.` });
        st.alerted = false;
      }
    }
    return { action: 'confirmed' };
  }

  // Mismatch.
  if (st.confirmed) {
    st.confirmed = false; st.overridden = true;
    await log({ action: 'pump_schedule', success: true, dry_run: false, stay_id: st.stayId,
      detail: `Filter Pump schedule changed outside the automation to ${range(cur.start, cur.stop)} (wanted ${range(st.start, st.stop)}); leaving it until the wanted schedule changes` });
    await alert({ title: 'Pool pump schedule changed by hand',
      body: `The Filter Pump schedule is now ${range(cur.start, cur.stop)}, not ${range(st.start, st.stop)} as the automation set it. It will be left as it is until the next stay change.` });
    return { action: 'overridden' };
  }
  if (st.overridden) return { action: 'overridden' };

  if (settings.dry_run) {
    if (!st.dryLogged) {
      st.dryLogged = true;
      await log({ action: 'pump_schedule', success: true, dry_run: true, stay_id: st.stayId,
        detail: `DRY RUN — would set Filter Pump ${range(cur.start, cur.stop)} → ${range(st.start, st.stop)}` });
    }
    return { action: 'dry_run' };
  }

  if (st.sends > 0) st.checksSinceSend += 1;
  if (st.sends >= MAX_SENDS && st.checksSinceSend >= CHECKS_PER_SEND && !st.alerted) {
    st.alerted = true;
    await log({ action: 'pump_schedule', success: false, dry_run: false, stay_id: st.stayId,
      detail: `not confirmed after ${st.sends} sends: equipment still shows ${range(cur.start, cur.stop)}` });
    await alert({ title: 'Pool pump schedule NOT changed',
      body: `Tried ${st.sends} times to set the Filter Pump schedule to ${range(st.start, st.stop)}, but the pool system still shows ${range(cur.start, cur.stop)}. The automation keeps re-checking and retries every ${RESEND_GAP_MS / MIN} min. You can also change it in the iAqualink app → gear → Schedules.` });
  }
  const due = st.sends === 0 ||
    (st.checksSinceSend >= CHECKS_PER_SEND && (st.sends < MAX_SENDS || now - (st.lastSendAt || 0) >= RESEND_GAP_MS));
  if (!due) return { action: 'checking' };

  const edit = buildEdit(cur, { start: st.start, stop: st.stop });
  if (edit.error) {
    await log({ action: 'pump_schedule', success: false, dry_run: false, detail: edit.error });
    return { action: 'bad_edit' };
  }
  st.sends += 1; st.lastSendAt = now; st.checksSinceSend = 0;
  let detail;
  try {
    const resp = await callVia(read.endpoint, 'do_schedule_operation', edit.params);
    detail = isOfflineBody(resp) ? 'controller offline when sending; will re-check' : 'sent; will re-check';
  } catch (e) {
    detail = `server answered ${String(e && e.message || e).slice(0, 120)}; the change may still apply — will re-check`;
  }
  await log({ action: 'pump_schedule', success: true, dry_run: false, stay_id: st.stayId,
    detail: `send ${st.sends}: Filter Pump ${range(cur.start, cur.stop)} → ${range(st.start, st.stop)} — ${detail}` });
  return { action: 'sent' };
}
