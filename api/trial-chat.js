// 5-use free trial: text/voice turns answered by a hosted model configured only through env vars
// (FREE_TRIAL_BASE_URL, FREE_TRIAL_API_KEY, FREE_TRIAL_MODEL). Usage is enforced with a signed HttpOnly cookie.
import { handleTrialChat } from '../src/trial-server.js';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const origin = req.headers.origin || '', host = req.headers.host || '';
  if (origin && !origin.endsWith(host) && !/localhost|127\.0\.0\.1/.test(origin)) return res.status(403).json({ error: 'origin not allowed' });
  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
  const r = await handleTrialChat({ method: req.method, body: req.body || {}, cookieHeader: req.headers.cookie, ip, env: process.env,
    secure: !/localhost|127\.0\.0\.1/.test(host) });
  if (r.cookie) res.setHeader('Set-Cookie', `eb_trial=${encodeURIComponent(r.cookie)}; Path=/api; HttpOnly; SameSite=Lax; Max-Age=31536000${/localhost|127\.0\.0\.1/.test(host) ? '' : '; Secure'}`);
  return res.status(r.status).json(r.body);
}
