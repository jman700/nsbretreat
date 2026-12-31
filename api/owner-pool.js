// api/owner-pool.js — owner remote control of the pool system.
//   GET  /api/owner-pool                      → live status, spa session, automation pause
//   POST /api/owner-pool { action, value }    → switch something, then re-read to confirm
// Authorization: Bearer <supabase access token>; the email must be in public.admins.
//
// Actions: pool_pump | pool_heater | pool_light | air_blower | aux_3  (value 'on'/'off'),
//          light_color (value = color key), pool_set_point | spa_set_point (°F),
//          spa_start (value = hours), spa_stop, hold (value = hours; 0 = resume automation).
// See api/_controls.js for the rules (toggles only from a fresh reading, never re-sent).

import { authenticate, deviceRequest } from './_iaqualink.js';
import { getSupabase } from './_supabase.js';
import { authorizeAdmin } from './_push.js';
import { fetchStatus, isUncertainCommandError } from './_pool.js';
import { planControl, publicStatus } from './_controls.js';

export const CONFIRM_WAIT_MS = 4000;
export const CONFIRM_READS = 2;
export const HOLD_MAX_HOURS = 24;
const SPA_ROW = 1;

async function readExtras(sb) {
  const [timer, settings] = await Promise.all([
    sb.from('spa_timer').select('state, end_time, source').eq('id', SPA_ROW).maybeSingle(),
    sb.from('owner_settings').select('automation_enabled, dry_run, automation_hold_until').eq('id', 1).maybeSingle(),
  ]);
  const t = timer.data || {};
  const s = settings.data || {};
  return {
    spa: { state: t.state || 'idle', end_time: t.state === 'active' && t.end_time ? Number(t.end_time) : null, source: t.source || null },
    automation: { enabled: s.automation_enabled === true, dry_run: s.dry_run === true, hold_until: s.automation_hold_until || null },
  };
}

async function log(sb, detail, success = true) {
  const { error } = await sb.from('automation_log').insert({ action: 'owner_control', success, dry_run: false, detail });
  if (error) console.error('[owner-pool] log failed:', error.message);
}

// Testable core. iaqua: { command(cmd, params) }.
export async function ownerPool({ method, body, authorization, sb, iaqua, now = Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const who = await authorizeAdmin(sb, authorization);
  if (!who.ok) return { code: who.status, json: { error: who.error } };

  if (method === 'GET') {
    const [status, extras] = await Promise.all([fetchStatus(iaqua), readExtras(sb)]);
    return { code: 200, json: { status: publicStatus(status), ...extras, at: now } };
  }
  if (method !== 'POST') return { code: 405, json: { error: 'Method not allowed' } };

  const { action, value } = body || {};

  if (action === 'hold') {
    const h = Number(value);
    if (!Number.isFinite(h) || h < 0 || h > HOLD_MAX_HOURS) return { code: 400, json: { error: `hours must be 0–${HOLD_MAX_HOURS}` } };
    const until = h > 0 ? new Date(now + h * 3600 * 1000).toISOString() : null;
    const { error } = await sb.from('owner_settings').update({ automation_hold_until: until }).eq('id', 1);
    if (error) return { code: 500, json: { error: error.message } };
    await log(sb, until ? `Owner paused the automation for ${h} h` : 'Owner resumed the automation');
    return { code: 200, json: { ok: true, ...(await readExtras(sb)) } };
  }

  if (action === 'spa_stop') {
    // Same as the guest pad's Stop: the reconcile loop (api/_pool.js) turns the heater,
    // spa mode and blower off within a minute and confirms it.
    const { error } = await sb.from('spa_timer').upsert(
      { id: SPA_ROW, end_time: 0, started_at: 0, source: 'stop', state: 'shutting_off', shutting_off_since: now, early_end_count: 0 },
      { onConflict: 'id' });
    if (error) return { code: 500, json: { error: error.message } };
    await log(sb, 'Owner stopped the spa');
    return { code: 200, json: { ok: true, note: 'The spa turns off and the system returns to the pool within a minute.', ...(await readExtras(sb)) } };
  }

  const status = await fetchStatus(iaqua);
  const plan = planControl(action, value, status);
  if (plan.error) return { code: status.online === false ? 503 : 400, json: { error: plan.error, status: publicStatus(status) } };
  if (plan.already && !plan.hours) {
    return { code: 200, json: { ok: true, already: true, confirmed: true, label: plan.label, status: publicStatus(status), ...(await readExtras(sb)) } };
  }

  if (plan.hours) {
    // Timer first, so the safety loop sees a timed session and not a stray turn-on.
    const { error } = await sb.from('spa_timer').upsert(
      { id: SPA_ROW, end_time: now + plan.hours * 3600 * 1000, started_at: now, source: 'owner', state: 'active',
        shutoff_attempts: 0, spa_mode_since: 0, shutting_off_since: 0, early_end_count: 0, alerted: false },
      { onConflict: 'id' });
    if (error) return { code: 500, json: { error: error.message } };
  }

  let uncertain = false;
  for (const c of plan.commands) {
    try {
      await iaqua.command(c.cmd, c.params);
    } catch (e) {
      if (!isUncertainCommandError(e)) {
        await log(sb, `${plan.label} — failed: ${String(e.message || e).slice(0, 200)}`, false);
        return { code: 502, json: { error: `The pool system didn’t take the command: ${e.message || e}`, status: publicStatus(status) } };
      }
      uncertain = true; // Jandy often answers 502 to a command that works: check, don't resend
    }
  }

  let after = status;
  let confirmed = plan.commands.length === 0;
  for (let i = 0; i < CONFIRM_READS && !confirmed; i++) {
    await sleep(CONFIRM_WAIT_MS);
    after = await fetchStatus(iaqua);
    confirmed = after.online !== false && plan.check(after);
  }
  await log(sb, `${plan.label} — ${confirmed ? 'confirmed' : 'sent, not confirmed yet'}${uncertain ? ' (cloud answered with an error)' : ''}`, true);
  return {
    code: 200,
    json: {
      ok: true, confirmed, label: plan.label,
      note: confirmed ? null : 'Sent. The pool system hasn’t shown the change yet — it can take a minute.',
      status: publicStatus(after), ...(await readExtras(sb)),
    },
  };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const sb = getSupabase();
    let iaqua = null;
    const lazy = { command: async (cmd, params = {}) => { iaqua = iaqua || await authenticate(); return deviceRequest(iaqua, cmd, params); } };
    const out = await ownerPool({ method: req.method, body: req.body, authorization: req.headers['authorization'], sb, iaqua: lazy });
    return res.status(out.code).json(out.json);
  } catch (e) {
    console.error('[owner-pool]', e.message);
    return res.status(500).json({ error: e.message });
  }
}
