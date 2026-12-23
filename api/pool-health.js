// api/pool-health.js
// POST /api/pool-health — cron-triggered reconciliation heartbeat (Vercel CRON_SECRET-gated).
// Also records pool/spa heater usage and a per-minute telemetry snapshot from the
// same status read (observation-only).

import { authenticate, deviceRequest, deviceRequestVia, SESSION_ENDPOINTS } from './_iaqualink.js';
import { getSupabase } from './_supabase.js';
import { makePoolStore, makeHeaterStore, makeReadingsStore } from './_store.js';
import { runHealthCheck } from './_pool.js';
import { recordHeaterSample } from './_heater_log.js';
import { recordReading } from './_readings.js';
import { makeMailer } from './_email.js';
import { makeNotifier } from './_notify.js';
import { runAutomation } from './_automation.js';
import { runAlerts } from './_alerts.js';
import { runMaintenance } from './_maintenance.js';
import { runScheduleRequests } from './_schedules.js';

export default async function handler(req, res) {
  if (req.method !== 'POST' && req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const cronSecret = process.env.CRON_SECRET || '';
  const authHeader = req.headers['authorization'] || '';
  if (!cronSecret || authHeader !== `Bearer ${cronSecret}`) {
    return res.status(401).json({ error: 'unauthorized' });
  }

  try {
    const auth = await authenticate();
    const iaqua = { command: (cmd, params = {}) => deviceRequest(auth, cmd, params) };
    const sb = getSupabase();
    const store = makePoolStore(sb);
    const mailer = makeMailer();
    const notifier = makeNotifier({ sb, mailer });
    // Spa safety alerts keep their email and also go out as a push notification.
    const sendAlert = (subject, text, to) =>
      notifier.alert({ title: subject, body: text, tag: 'spa-safety', email: true, emailTo: to });
    const now = Date.now();
    const out = await runHealthCheck({ store, iaqua, now, sendAlert, source: 'cron' });

    // Log heater usage from the status runHealthCheck already fetched.
    // Observation-only and fully isolated: a failure here must never affect pool control.
    if (out.status && out.status.online !== false) {
      try {
        const heaterStore = makeHeaterStore(sb);
        const prior = out.prior || {};
        const spaSource = (prior.state === 'active' && prior.source === 'pad') ? 'pad' : 'external';
        await recordHeaterSample({ status: out.status, now, heaterStore, spaSource });
      } catch (logErr) {
        console.error('[pool-health] heater log error:', logErr.message);
      }
    }

    // Per-minute telemetry (temps, set points, equipment codes, chlorinator…).
    // Logged even when the controller is offline, so gaps are visible. Isolated
    // like the heater log: a failure here must never affect pool control.
    let reading = null;
    if (out.status) {
      try {
        const readings = makeReadingsStore(sb);
        reading = await recordReading({ status: out.status, now, timerState: (out.prior || {}).state, insert: readings.insert });
      } catch (readErr) {
        console.error('[pool-health] reading log error:', readErr.message);
      }
    }

    const byId = Object.fromEntries(SESSION_ENDPOINTS.map((e) => [e.id, e]));
    const callVia = (id, cmd, params = {}) => deviceRequestVia(auth, byId[id], cmd, params);
    const endpointIds = SESSION_ENDPOINTS.map((e) => e.id);

    // Owner automation, alerts and housekeeping. Each is isolated: a failure in
    // one never affects pool control, the others, or the response.
    if (out.status && out.status.online !== false) {
      try {
        await runAutomation({ sb, iaqua, status: out.status, now, notifier, callVia, endpointIds });
      } catch (autoErr) {
        console.error('[pool-health] automation error:', autoErr.message);
      }
    }
    try {
      await runAlerts({ sb, status: out.status, reading, now, notifier });
    } catch (alertErr) {
      console.error('[pool-health] alerts error:', alertErr.message);
    }
    // Queued equipment-schedule reads / edits (public.pool_schedule_requests).
    try {
      await runScheduleRequests({ sb, callVia, endpointIds, now });
    } catch (schedErr) {
      console.error('[pool-health] schedule requests error:', schedErr.message);
    }
    try {
      await runMaintenance({ sb, now });
    } catch (maintErr) {
      console.error('[pool-health] maintenance error:', maintErr.message);
    }

    return res.status(200).json({ ok: true, action: out.action, anomaly: out.anomaly });
  } catch (err) {
    console.error('[pool-health]', err.message);
    try { await makeMailer().sendAlert('NSB Retreat — pool health check error', err.message); } catch {}
    // iAqualink cloud unreachable or login failing: record an offline reading and run
    // the alert rules, so the owner's "controller offline" alert also covers this case.
    try {
      const sb = getSupabase();
      const now = Date.now();
      const status = { online: false, error: err.message, _raw: {} };
      const reading = await recordReading({ status, now, insert: makeReadingsStore(sb).insert });
      await runAlerts({ sb, status, reading, now, notifier: makeNotifier({ sb, mailer: makeMailer() }) });
    } catch (offErr) {
      console.error('[pool-health] offline logging error:', offErr.message);
    }
    return res.status(500).json({ ok: false, error: err.message });
  }
}
