// Mints a short-lived, single-use Gemini Live ephemeral token.
// The long-lived GEMINI_API_KEY never leaves the server.
import { GoogleGenAI } from '@google/genai';

const MODELS = (process.env.LIVE_MODELS ||
  'gemini-4-live,gemini-3.1-flash-live-preview,gemini-2.5-flash-native-audio-preview-12-2025')
  .split(',').map(s => s.trim()).filter(Boolean);

const hits = new Map(); // best-effort per-instance rate limit
function limited(ip) {
  const now = Date.now(), win = 10 * 60e3, max = 12;
  const arr = (hits.get(ip) || []).filter(t => now - t < win);
  arr.push(now); hits.set(ip, arr);
  return arr.length > max;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const origin = req.headers.origin || '';
  const host = req.headers.host || '';
  if (origin && !origin.endsWith(host) && !/localhost|127\.0\.0\.1/.test(origin)) {
    return res.status(403).json({ error: 'origin not allowed' });
  }
  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
  if (limited(ip)) return res.status(429).json({ error: 'Too many sessions from this network. Try again in 10 minutes.' });
  if (!process.env.GEMINI_API_KEY) return res.status(503).json({ error: 'Server key not configured. Use "Bring your own key" in Settings.' });

  let idx = Number((req.body && req.body.modelIndex) || 0);
  if (!(idx >= 0 && idx < MODELS.length)) idx = 0;
  try {
    const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY, httpOptions: { apiVersion: 'v1alpha' } });
    const now = Date.now();
    const token = await ai.authTokens.create({
      config: {
        uses: 1,
        expireTime: new Date(now + 15 * 60e3).toISOString(),
        newSessionExpireTime: new Date(now + 2 * 60e3).toISOString(),
        liveConnectConstraints: { model: MODELS[idx] },
        httpOptions: { apiVersion: 'v1alpha' },
      },
    });
    return res.status(200).json({ token: token.name, model: MODELS[idx], modelIndex: idx, models: MODELS });
  } catch (e) {
    return res.status(502).json({ error: 'Could not create a Live session token', detail: String(e.message || e).slice(0, 160) });
  }
}
