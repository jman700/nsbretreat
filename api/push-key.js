// api/push-key.js
// GET /api/push-key → { publicKey }  — the VAPID application server key the owner app
// subscribes with. Public by design (a VAPID public key is not a secret); the key pair
// is generated and stored in push_vapid on the first call.
import { getSupabase } from './_supabase.js';
import { getOrCreateVapid } from './_push.js';

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  try {
    const { publicKey } = await getOrCreateVapid(getSupabase());
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({ publicKey });
  } catch (e) {
    console.error('[push-key]', e.message);
    return res.status(500).json({ error: 'push key unavailable' });
  }
}
