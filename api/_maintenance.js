// api/_maintenance.js — daily housekeeping (pool_readings rollup/retention, old log/alert rows).
// CONTRACT (called once per minute from pool-health; does its own once-a-day gating):
//   await runMaintenance({ sb, now });
//
// Runs on the first call at or after 03:00 local (owner_settings.timezone) each day.
// The day is claimed up front with a conditional update of
// owner_settings.last_maintenance_at, so overlapping cron runs can't both do it.
// If a step fails it is logged and retried the next day (all steps are idempotent).
// Never throws.

import { DEFAULT_SETTINGS, localParts, zonedTimeToUtc } from './_alerts.js';

export const MAINTENANCE_TIME = '03:00';
export const READINGS_KEEP_DAYS = 90;
export const LOG_KEEP_DAYS = 365;
const DAY = 24 * 60 * 60 * 1000;

// Instant of today's (local) 03:00 — the earliest a run may happen today.
export function maintenanceThreshold(now, tz = DEFAULT_SETTINGS.timezone) {
  return zonedTimeToUtc(localParts(now, tz).date, MAINTENANCE_TIME, tz);
}

// Pure gate: due once a day, on the first run at/after 03:00 local.
export function maintenanceDue({ now, timezone, lastMaintenanceAt }) {
  const threshold = maintenanceThreshold(now, timezone || DEFAULT_SETTINGS.timezone);
  if (now < threshold) return false;
  if (!lastMaintenanceAt) return true;
  const last = typeof lastMaintenanceAt === 'number' ? lastMaintenanceAt : Date.parse(lastMaintenanceAt);
  return !Number.isFinite(last) || last < threshold;
}

export async function runMaintenance({ sb, now = Date.now() } = {}) {
  try {
    const { data: settings, error: readErr } = await sb.from('owner_settings')
      .select('timezone,last_maintenance_at').eq('id', 1).maybeSingle();
    if (readErr) throw new Error('settings read failed: ' + readErr.message);
    if (!settings) return { ran: false, reason: 'no settings row' };

    const timezone = settings.timezone || DEFAULT_SETTINGS.timezone;
    if (!maintenanceDue({ now, timezone, lastMaintenanceAt: settings.last_maintenance_at })) {
      return { ran: false };
    }

    // Claim today's run: only succeeds if nobody else has since today's 03:00.
    const thresholdIso = new Date(maintenanceThreshold(now, timezone)).toISOString();
    const { data: claimed, error: claimErr } = await sb.from('owner_settings')
      .update({ last_maintenance_at: new Date(now).toISOString() })
      .eq('id', 1)
      .or(`last_maintenance_at.is.null,last_maintenance_at.lt.${thresholdIso}`)
      .select('id');
    if (claimErr) throw new Error('claim failed: ' + claimErr.message);
    if (!claimed || !claimed.length) return { ran: false, reason: 'already claimed' };

    const out = { ran: true, rolledUp: null, deletedLog: null, deletedAlerts: null, errors: [] };
    const cutoff = new Date(now - LOG_KEEP_DAYS * DAY).toISOString();

    try {
      const { data, error } = await sb.rpc('rollup_pool_readings', { keep_days: READINGS_KEEP_DAYS });
      if (error) throw new Error(error.message);
      out.rolledUp = data;
    } catch (e) {
      out.errors.push('rollup: ' + e.message);
    }

    try {
      const { count, error } = await sb.from('automation_log').delete({ count: 'exact' }).lt('created_at', cutoff);
      if (error) throw new Error(error.message);
      out.deletedLog = count ?? null;
    } catch (e) {
      out.errors.push('automation_log: ' + e.message);
    }

    try {
      const { count, error } = await sb.from('owner_alerts').delete({ count: 'exact' })
        .not('resolved_at', 'is', null).lt('created_at', cutoff);
      if (error) throw new Error(error.message);
      out.deletedAlerts = count ?? null;
    } catch (e) {
      out.errors.push('owner_alerts: ' + e.message);
    }

    if (out.errors.length) console.error('[maintenance]', out.errors.join('; '));
    else console.log('[maintenance] done', JSON.stringify(out));
    return out;
  } catch (e) {
    console.error('[maintenance]', e.message);
    return { ran: false, error: e.message };
  }
}
