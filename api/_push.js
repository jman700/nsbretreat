// api/_push.js — web push to the owners' installed devices (not a route: `_` prefix).
//
//   await sendPush(sb, { title, body, url, tag })  → { total, sent, removed, failed }
//   await getOrCreateVapid(sb)                      → { publicKey, privateKey }
//   await authorizeAdmin(sb, authorizationHeader)   → { ok, status, email?, error? }
//
// `sb` is the service-role supabase client. The VAPID pair lives in push_vapid (id = 1,
// service role only); devices live in push_subscriptions. The `web-push` package is
// loaded lazily (and is injectable as deps.webpush for tests) so that a problem with it
// can never break module loading of the pool-health cron that imports the notifier.

export const VAPID_SUBJECT = 'https://nsbretreat.com';
const PUSH_TTL_SECONDS = 24 * 3600;   // an alert that cannot be delivered within a day is stale
const PUSH_TIMEOUT_MS = 10000;        // keep the cron bounded if a push service hangs
const MAX_BODY_CHARS = 1000;          // payload limit is ~4 KB after encryption

async function loadWebPush(deps) {
  if (deps && deps.webpush) return deps.webpush;
  return import('web-push');
}

async function readVapid(sb) {
  const { data, error } = await sb.from('push_vapid')
    .select('public_key, private_key').eq('id', 1).maybeSingle();
  if (error) throw new Error('push_vapid read failed: ' + error.message);
  return data ? { publicKey: data.public_key, privateKey: data.private_key } : null;
}

// Returns the stored VAPID pair, generating and storing one on first use.
// Race-safe: two concurrent first calls both insert with ON CONFLICT DO NOTHING and
// then re-read, so both end up with the single stored pair.
export async function getOrCreateVapid(sb, deps = {}) {
  const existing = await readVapid(sb);
  if (existing) return existing;
  const webpush = await loadWebPush(deps);
  const keys = webpush.generateVAPIDKeys();
  const { error } = await sb.from('push_vapid').upsert(
    { id: 1, public_key: keys.publicKey, private_key: keys.privateKey },
    { onConflict: 'id', ignoreDuplicates: true },
  );
  if (error) throw new Error('push_vapid insert failed: ' + error.message);
  const stored = await readVapid(sb);
  if (!stored) throw new Error('push_vapid: no key pair after insert');
  return stored;
}

function buildPayload({ title, body, url, tag }) {
  let text = body == null ? '' : String(body);
  if (text.length > MAX_BODY_CHARS) text = text.slice(0, MAX_BODY_CHARS - 1) + '…';
  return JSON.stringify({
    title: String(title || 'NSB Retreat'),
    body: text,
    url: url || '/admin',
    tag: tag || undefined,
  });
}

// Sends one notification to every stored device. Per-device failures are recorded,
// not thrown: 404/410 (subscription gone) deletes the row, anything else increments
// failure_count. Throws only if the subscriptions or the VAPID pair cannot be read.
export async function sendPush(sb, { title, body = '', url = '/admin', tag } = {}, deps = {}) {
  const now = deps.now || Date.now;
  const result = { total: 0, sent: 0, removed: 0, failed: 0 };

  const { data: subs, error } = await sb.from('push_subscriptions')
    .select('id, endpoint, p256dh, auth, failure_count');
  if (error) throw new Error('push_subscriptions read failed: ' + error.message);
  if (!subs || subs.length === 0) return result;
  result.total = subs.length;

  const vapid = await readVapid(sb);
  if (!vapid) {
    console.error('[push] no VAPID key pair stored; cannot send');
    result.failed = subs.length;
    return result;
  }
  const webpush = await loadWebPush(deps);
  const payload = buildPayload({ title, body, url, tag });
  const options = {
    vapidDetails: { subject: VAPID_SUBJECT, publicKey: vapid.publicKey, privateKey: vapid.privateKey },
    TTL: PUSH_TTL_SECONDS,
    urgency: 'high',
    timeout: PUSH_TIMEOUT_MS,
  };

  await Promise.all(subs.map(async (s) => {
    const subscription = { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } };
    try {
      await webpush.sendNotification(subscription, payload, options);
      result.sent++;
      const { error: e } = await sb.from('push_subscriptions')
        .update({ last_success_at: new Date(now()).toISOString(), failure_count: 0 })
        .eq('id', s.id);
      if (e) console.error('[push] update after success failed', e.message);
    } catch (err) {
      const code = err && err.statusCode;
      try {
        if (code === 404 || code === 410) {
          result.removed++;
          const { error: e } = await sb.from('push_subscriptions').delete().eq('id', s.id);
          if (e) console.error('[push] delete expired subscription failed', e.message);
        } else {
          result.failed++;
          console.error('[push] send failed', code || '', err && err.message);
          const { error: e } = await sb.from('push_subscriptions')
            .update({ failure_count: (s.failure_count || 0) + 1 })
            .eq('id', s.id);
          if (e) console.error('[push] failure_count update failed', e.message);
        }
      } catch (dbErr) {
        console.error('[push] bookkeeping error', dbErr && dbErr.message);
      }
    }
  }));
  return result;
}

// For owner-only API routes: verifies `Authorization: Bearer <supabase access token>`
// with the service client and checks the user's email is in public.admins (the same
// exact-match rule as the is_admin() SQL function).
export async function authorizeAdmin(sb, authorization) {
  const m = /^Bearer\s+(.+)$/i.exec(String(authorization || '').trim());
  if (!m) return { ok: false, status: 401, error: 'missing bearer token' };
  let user = null;
  try {
    const { data, error } = await sb.auth.getUser(m[1].trim());
    if (!error && data) user = data.user;
  } catch (e) {
    user = null;
  }
  if (!user || !user.email) return { ok: false, status: 401, error: 'invalid session' };
  const { data: admin, error } = await sb.from('admins')
    .select('email').eq('email', user.email).maybeSingle();
  if (error) return { ok: false, status: 500, error: 'admin check failed' };
  if (!admin) return { ok: false, status: 403, error: 'not an admin' };
  return { ok: true, status: 200, email: user.email };
}
