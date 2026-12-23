// api/_schedules.js — the pool system's own equipment schedules (the iAqualink app's
// gear icon → Schedules: "Filter Pump 08:00 AM – 08:00 PM, Every Day", …).
//
// These schedules are stored and run by the equipment at the house, so a schedule
// keeps working when the internet is down. Changing one needs the cloud, but only
// once, and it can be retried and checked.
//
// Commands (from the vendor apps; documented by iaqualink-py, not by Jandy):
// Pages are numbered from 0 (as the vendor's iOS app does; pageNum=1 of a 2-item
// list comes back empty with totalCount 2).
//   get_schedule_list      pageNum=0 → { scheduleList: [{ id, deviceId, startHrs, startMins,
//                                         stopHrs, stopMins, scheduleDays, vspId }], … }
//   get_master_device_list listType=1, pageNum=0 → { deviceList: [{ id, name, isVSP }] }
//   do_schedule_operation  operation=Edit, scheduleId, deviceId, startHrs, startMins,
//                          stopHrs, stopMins, scheduleDays → same shape as the list
// Which session endpoint serves them is not documented: the first one that answers
// with a scheduleList is used (see SESSION_ENDPOINTS in _iaqualink.js).
//
// Requests are queued in public.pool_schedule_requests (owner / operator inserts a
// row; the per-minute cron runs it and writes the result back):
//   op 'list' → reads schedules, device names and the controller's get_home header.
//   op 'edit' → params { scheduleId, start: 'HH:MM', stop?: 'HH:MM', days? }. Only an
//               EXISTING schedule can be edited; device and days are copied from it
//               unless given. The list is read before and after; the result says
//               whether the change was confirmed. No add / delete here.

const HHMM = /^([01]?\d|2[0-3]):([0-5]\d)$/;

export function parseHHMM(s) {
  const m = HHMM.exec(String(s || '').trim());
  return m ? { h: Number(m[1]), m: Number(m[2]) } : null;
}

export const hhmm = (h, m) => `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;

const int = (v) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : null; };

/** Normalize a get_schedule_list / do_schedule_operation body; null when it has no list. */
export function normalizeScheduleList(body) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.scheduleList)) return null;
  return {
    schedules: body.scheduleList.map((s) => ({
      id: s.id,
      deviceId: s.deviceId,
      start: hhmm(int(s.startHrs) ?? 0, int(s.startMins) ?? 0),
      stop: hhmm(int(s.stopHrs) ?? 0, int(s.stopMins) ?? 0),
      days: s.scheduleDays,
      vspId: s.vspId ?? null,
    })),
    count: body.count ?? null,
    totalCount: body.totalCount ?? null,
    isNewScheduleAllowed: body.isNewScheduleAllowed ?? null,
    isError: body.is_error === true || body.is_error === 'true',
    response: body.response ?? null,
  };
}

/** The cloud answers for the device, but the device itself is unreachable right now. */
export const isOfflineBody = (b) => !!b && typeof b === 'object' &&
  (String(b.device_status || '').toLowerCase() === 'offline' || String(b.response || '').toLowerCase() === 'offline');

export const OFFLINE_REREADS = 4;
export const OFFLINE_WAIT_MS = 2500;
export const MAX_TRIES = 20; // ≈ 20 min of cron ticks while the controller keeps dropping

const scrub = (s) => String(s).replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '<token>').slice(0, 300);

/**
 * Try each endpoint once, in order (the last one that worked first), until one
 * answers get_schedule_list with a list. callVia(endpointId, command, params).
 */
export async function readSchedules(callVia, endpointIds, preferred = null, { sleep = (ms) => new Promise((r) => setTimeout(r, ms)), waitMs = OFFLINE_WAIT_MS } = {}) {
  const order = preferred && endpointIds.includes(preferred)
    ? [preferred, ...endpointIds.filter((e) => e !== preferred)]
    : endpointIds;
  const attempts = [];
  for (const id of order) {
    try {
      let body = await callVia(id, 'get_schedule_list', { pageNum: 0 });
      // "Offline" = this endpoint works but the controller's link dropped for a
      // moment. Re-read here; other endpoints would only say the same.
      for (let i = 0; isOfflineBody(body) && i < OFFLINE_REREADS; i++) {
        await sleep(waitMs);
        body = await callVia(id, 'get_schedule_list', { pageNum: 0 });
      }
      if (isOfflineBody(body)) {
        attempts.push({ endpoint: id, ok: false, offline: true, detail: scrub(JSON.stringify(body)) });
        return { endpoint: id, list: null, offline: true, attempts };
      }
      const list = normalizeScheduleList(body);
      if (list) {
        // Further pages, if any (count per page is whatever the cloud returns).
        for (let page = 1; page < 10 && list.schedules.length < (Number(list.totalCount) || 0); page++) {
          const more = normalizeScheduleList(await callVia(id, 'get_schedule_list', { pageNum: page }));
          if (!more || !more.schedules.length) break;
          list.schedules.push(...more.schedules);
        }
        attempts.push({ endpoint: id, ok: true });
        return { endpoint: id, list, attempts };
      }
      attempts.push({ endpoint: id, ok: false, detail: scrub(JSON.stringify(body)) });
    } catch (e) {
      attempts.push({ endpoint: id, ok: false, detail: scrub(e && e.message || e) });
      if (/\b429\b/.test(String(e && e.message))) break; // rate-limited: stop probing
    }
  }
  return { endpoint: null, list: null, attempts };
}

/** Build the do_schedule_operation params for editing `current` per `params`. */
export function buildEdit(current, params) {
  const start = parseHHMM(params.start ?? current.start);
  const stop = parseHHMM(params.stop ?? current.stop);
  if (!start) return { error: `bad start time "${params.start}" (want HH:MM, 24-hour)` };
  if (!stop) return { error: `bad stop time "${params.stop}" (want HH:MM, 24-hour)` };
  const days = params.days ?? current.days;
  if (!days) return { error: 'no schedule days' };
  return {
    want: { start: hhmm(start.h, start.m), stop: hhmm(stop.h, stop.m), days },
    params: {
      operation: 'Edit',
      scheduleId: String(current.id),
      deviceId: current.deviceId,
      startHrs: start.h, startMins: start.m,
      stopHrs: stop.h, stopMins: stop.m,
      scheduleDays: days,
    },
  };
}

const matches = (s, want) => !!s && s.start === want.start && s.stop === want.stop && s.days === want.days;

/** Run one request. Returns { status: 'done' | 'error', result, error }. */
// status 'retry' = nothing went wrong that a later try can't fix (controller offline);
// the queue puts the request back for the next cron tick.
export async function runOne(req, { callVia, endpointIds, preferred, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), verifyWaitMs = 3000, waitMs = OFFLINE_WAIT_MS }) {
  const read = await readSchedules(callVia, endpointIds, preferred, { sleep, waitMs });
  if (read.offline) return { status: 'retry', error: 'controller offline (nothing sent)', result: { attempts: read.attempts } };
  if (!read.list) return { status: 'error', error: 'no endpoint answered get_schedule_list', result: { attempts: read.attempts } };
  const ep = read.endpoint;

  if (req.op === 'list') {
    const result = { endpoint: ep, schedules: read.list.schedules, list: read.list, attempts: read.attempts };
    try {
      const dev = await callVia(ep, 'get_master_device_list', { listType: 1, pageNum: 0 });
      result.devices = Array.isArray(dev && dev.deviceList) ? dev.deviceList : scrub(JSON.stringify(dev));
    } catch (e) { result.devices_error = scrub(e.message); }
    try {
      const home = await callVia(endpointIds[0], 'get_home', {});
      const meta = {};
      for (const [k, v] of Object.entries(home || {})) if (k !== 'home_screen') meta[k] = v;
      result.home_meta = meta;
    } catch (e) { result.home_meta_error = scrub(e.message); }
    return { status: 'done', result };
  }

  if (req.op === 'edit') {
    const p = req.params || {};
    const current = read.list.schedules.find((s) => String(s.id) === String(p.scheduleId));
    if (!current) return { status: 'error', error: `no schedule with id ${p.scheduleId}`, result: { endpoint: ep, before: read.list.schedules } };
    const edit = buildEdit(current, p);
    if (edit.error) return { status: 'error', error: edit.error, result: { endpoint: ep, before: read.list.schedules } };
    const result = { endpoint: ep, before: read.list.schedules, sent: edit.params, want: edit.want };
    if (matches(current, edit.want)) return { status: 'done', result: { ...result, verified: true, unchanged: true, after: read.list.schedules } };
    let resp = null;
    try {
      resp = await callVia(ep, 'do_schedule_operation', edit.params);
    } catch (e) {
      // Jandy's cloud often answers 502 to a command the equipment then carries
      // out. An error here is "uncertain", not "failed": the re-read decides.
      result.sendError = scrub(e.message);
    }
    if (isOfflineBody(resp)) return { status: 'retry', error: 'controller offline when sending (not applied)', result };
    const respList = normalizeScheduleList(resp);
    if (resp) result.response = respList ? { isError: respList.isError, response: respList.response } : scrub(JSON.stringify(resp));
    await sleep(verifyWaitMs);
    const again = await readSchedules(callVia, endpointIds, ep, { sleep, waitMs });
    // Sent, but can't check yet: retry — the edit is idempotent and a re-run that
    // finds it in place just confirms it.
    if (again.offline) return { status: 'retry', error: 'sent; controller offline when checking', result };
    const after = again.list ? again.list.schedules : (respList ? respList.schedules : null);
    result.after = after;
    result.verified = !!after && matches(after.find((s) => String(s.id) === String(p.scheduleId)), edit.want);
    return result.verified
      ? { status: 'done', result }
      : { status: 'error', error: result.sendError ? `send failed (${result.sendError}) and the re-read does not show the change` : 'sent, but the re-read does not show the change', result };
  }

  return { status: 'error', error: `unknown op "${req.op}"`, result: null };
}

const STALE_MS = 5 * 60 * 1000;

/** Cron step: run the oldest pending request (one per tick). Isolated by the caller. */
export async function runScheduleRequests({ sb, callVia, endpointIds, now = Date.now(), runOneFn = runOne, opts = {} }) {
  // A request stuck in 'running' (function killed mid-way) is closed as an error.
  await sb.from('pool_schedule_requests')
    .update({ status: 'error', error: 'timed out while running', done_at: new Date(now).toISOString() })
    .eq('status', 'running')
    .lte('started_at', new Date(now - STALE_MS).toISOString());

  const { data: req, error } = await sb.from('pool_schedule_requests')
    .select('id, op, params, status, tries')
    .eq('status', 'pending')
    .order('id', { ascending: true })
    .limit(1)
    .maybeSingle();
  if (error || !req) return { ran: false };

  const { data: claimed } = await sb.from('pool_schedule_requests')
    .update({ status: 'running', started_at: new Date(now).toISOString() })
    .eq('id', req.id).eq('status', 'pending')
    .select('id');
  if (!claimed || !claimed.length) return { ran: false };

  const { data: last } = await sb.from('pool_schedule_requests')
    .select('result').eq('status', 'done').order('id', { ascending: false }).limit(1).maybeSingle();
  const preferred = last && last.result && last.result.endpoint || null;

  let out;
  try {
    out = await runOneFn(req, { callVia, endpointIds, preferred, ...opts });
  } catch (e) {
    out = { status: 'error', error: scrub(e && e.message || e), result: null };
  }
  const tries = (Number(req.tries) || 0) + 1;
  if (out.status === 'retry' && tries < MAX_TRIES) {
    await sb.from('pool_schedule_requests')
      .update({ status: 'pending', tries, result: out.result, error: out.error || null })
      .eq('id', req.id);
    return { ran: true, id: req.id, status: 'retry' };
  }
  if (out.status === 'retry') out = { ...out, status: 'error', error: `${out.error}; gave up after ${tries} tries` };
  await sb.from('pool_schedule_requests')
    .update({ status: out.status, tries, result: out.result, error: out.error || null, done_at: new Date().toISOString() })
    .eq('id', req.id);
  await sb.from('automation_log').insert({
    action: `schedule_${req.op}`, dry_run: false, success: out.status === 'done',
    detail: req.op === 'edit'
      ? `schedule ${req.params && req.params.scheduleId} → ${out.result && out.result.want ? `${out.result.want.start}–${out.result.want.stop} ${out.result.want.days}` : '?'}: ${out.status === 'done' ? 'confirmed' : out.error}`
      : `read ${out.result && out.result.schedules ? out.result.schedules.length : 0} schedules${out.error ? ': ' + out.error : ''}`,
  });
  return { ran: true, id: req.id, status: out.status };
}
