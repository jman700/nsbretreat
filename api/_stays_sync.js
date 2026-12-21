// api/_stays_sync.js — sync the `stays` table from the Airbnb / VRBO iCal feeds.
//
// syncStays({ sb, now, tz, feeds, fetchFn }) → { changed, failed, results }
//   feeds: [{ source: 'airbnb'|'vrbo', url }]  (a feed without a url is skipped)
//
// Rules:
//   • Upsert by ical_uid: new → insert; existing → update dates / label / cancelled
//     only when they changed. pool_heat and notes are never written here.
//   • last_seen_at is bumped for every stay present in a successful fetch.
//   • A stay with check_in ≥ today (property tz) that is missing from a SUCCESSFUL
//     fetch of its own feed → cancelled = true; when it reappears → cancelled = false.
//   • A failed fetch (network, HTTP error, not a calendar) never cancels anything.
//     A calendar with no VEVENT at all is treated as suspicious and cancels nothing.
//   • automation_log ('ical_sync') only when something changed or a fetch failed.

import { parseReservations, parseEvents, isCalendar } from './_ical_parse.js';
import { localDate } from './_heat_plan.js';

const FETCH_TIMEOUT_MS = 10000;

async function fetchFeed(fetchFn, url) {
  const opts = {};
  if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) opts.signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const res = await fetchFn(url, opts);
  if (!res || !res.ok) throw new Error(`HTTP ${res ? res.status : '?'}`);
  const text = await res.text();
  if (!isCalendar(text)) throw new Error('response is not an iCalendar');
  return text;
}

function errMsg(e) { return (e && e.message ? e.message : String(e)).slice(0, 200); }

// One feed. Returns { source, ok, error?, inserted, updated, cancelled, restored, skippedCancel? }.
export async function syncFeed({ sb, source, text, now, tz }) {
  const nowIso = new Date(now).toISOString();
  const today = localDate(now, tz);
  const reservations = parseReservations(text, source, tz);
  const eventCount = parseEvents(text, tz).length;
  const out = { source, ok: true, inserted: 0, updated: 0, cancelled: 0, restored: 0, details: [] };

  // Existing rows for this feed that can matter: everything the feed mentions plus all
  // stays that haven't checked out yet.
  let minDate = today;
  for (const r of reservations) if (r.check_out < minDate) minDate = r.check_out;
  const { data: existing, error: selErr } = await sb.from('stays')
    .select('id, ical_uid, source, label, check_in, check_out, cancelled')
    .eq('source', source)
    .gte('check_out', minDate);
  if (selErr) throw new Error(`select stays: ${selErr.message}`);

  const byUid = new Map();
  for (const row of existing || []) if (row.ical_uid) byUid.set(row.ical_uid, row);

  const seenIds = [];
  const feedUids = new Set();
  for (const r of reservations) {
    if (feedUids.has(r.ical_uid)) continue;
    feedUids.add(r.ical_uid);
    const row = byUid.get(r.ical_uid);
    if (!row) {
      const { error } = await sb.from('stays').insert({
        source, ical_uid: r.ical_uid, label: r.label, check_in: r.check_in, check_out: r.check_out,
        last_seen_at: nowIso, updated_at: nowIso,
      });
      if (error) {
        // Most likely the uid exists outside the date window we selected (old stay):
        // never fatal, just reported.
        out.details.push(`insert ${r.check_in} failed: ${error.message}`);
        out.ok = false;
      } else {
        out.inserted++;
        out.details.push(`new ${r.check_in}→${r.check_out}${r.label ? ' ' + r.label : ''}`);
      }
      continue;
    }
    const patch = {};
    if (row.check_in !== r.check_in) patch.check_in = r.check_in;
    if (row.check_out !== r.check_out) patch.check_out = r.check_out;
    if ((row.label || null) !== (r.label || null) && r.label) patch.label = r.label;
    if (row.cancelled) patch.cancelled = false;
    if (Object.keys(patch).length) {
      patch.last_seen_at = nowIso;
      patch.updated_at = nowIso;
      const { error } = await sb.from('stays').update(patch).eq('id', row.id);
      if (error) { out.ok = false; out.details.push(`update #${row.id} failed: ${error.message}`); continue; }
      if (patch.cancelled === false) { out.restored++; out.details.push(`restored #${row.id}`); }
      if (patch.check_in || patch.check_out || patch.label) {
        out.updated++;
        out.details.push(`updated #${row.id} ${r.check_in}→${r.check_out}`);
      }
    } else {
      seenIds.push(row.id);
    }
  }

  if (seenIds.length) {
    const { error } = await sb.from('stays').update({ last_seen_at: nowIso }).in('id', seenIds);
    if (error) console.error('[stays-sync] last_seen_at update failed:', error.message);
  }

  // Cancellations: future stays of this feed that the (successful) feed no longer lists.
  const missing = (existing || []).filter((row) =>
    row.ical_uid && !feedUids.has(row.ical_uid) && !row.cancelled && row.check_in >= today);
  if (missing.length && eventCount === 0) {
    out.skippedCancel = missing.length;
    out.details.push(`feed had no events at all — not cancelling ${missing.length} stay(s)`);
    out.ok = false;
  } else if (missing.length) {
    const ids = missing.map((m) => m.id);
    const { error } = await sb.from('stays').update({ cancelled: true, updated_at: nowIso }).in('id', ids);
    if (error) { out.ok = false; out.details.push(`cancel failed: ${error.message}`); }
    else {
      out.cancelled += ids.length;
      for (const m of missing) out.details.push(`cancelled #${m.id} ${m.check_in}`);
    }
  }
  return out;
}

export async function syncStays({ sb, now, tz = 'America/New_York', feeds, fetchFn = globalThis.fetch }) {
  const active = (feeds || []).filter((f) => f && f.url);
  const texts = await Promise.all(active.map((f) =>
    fetchFeed(fetchFn, f.url).then((text) => ({ text }), (e) => ({ error: errMsg(e) }))));

  const results = [];
  for (let i = 0; i < active.length; i++) {
    const { source } = active[i];
    const t = texts[i];
    if (t.error) { results.push({ source, ok: false, error: `fetch failed: ${t.error}` }); continue; }
    try {
      results.push(await syncFeed({ sb, source, text: t.text, now, tz }));
    } catch (e) {
      results.push({ source, ok: false, error: errMsg(e) });
    }
  }

  const changed = results.some((r) => r.inserted || r.updated || r.cancelled || r.restored);
  const failed = results.some((r) => !r.ok);
  if (changed || failed) {
    const detail = results.map((r) => {
      if (r.error) return `${r.source}: ${r.error}`;
      return `${r.source}: ${r.inserted} new, ${r.updated} updated, ${r.cancelled} cancelled, ${r.restored} restored` +
        (r.details.length ? ` (${r.details.join('; ')})` : '');
    }).join(' | ').slice(0, 2000);
    const { error } = await sb.from('automation_log').insert({ action: 'ical_sync', dry_run: false, success: !failed, detail });
    if (error) console.error('[stays-sync] log failed:', error.message);
  }
  return { changed, failed, results };
}
