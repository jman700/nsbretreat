// api/push-test.js
// POST /api/push-test  (Authorization: Bearer <supabase access token>)
// Sends a test notification to every registered owner device. Admins only: the token
// is verified with the service client and the email must be in public.admins.
import { getSupabase } from './_supabase.js';
import { authorizeAdmin, sendPush } from './_push.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  try {
    const sb = getSupabase();
    const who = await authorizeAdmin(sb, req.headers['authorization']);
    if (!who.ok) return res.status(who.status).json({ error: who.error });
    const result = await sendPush(sb, {
      title: 'NSB Retreat test notification',
      body: 'Notifications are working on this device.',
      url: '/admin',
      tag: 'push-test',
    });
    return res.status(200).json({ ok: true, ...result });
  } catch (e) {
    console.error('[push-test]', e.message);
    return res.status(500).json({ error: 'test push failed' });
  }
}
