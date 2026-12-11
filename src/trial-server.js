// Server-side logic for the 5-use free trial (used by api/trial-chat.js; unit-tested in tests/trial.test.js).
// Base URL, model(s), optional extra request params and key all come from environment variables, never from this file:
// FREE_TRIAL_BASE_URL, FREE_TRIAL_MODEL (comma-separated fallbacks), FREE_TRIAL_PARAMS (JSON, optional), FREE_TRIAL_API_KEY.
import crypto from 'node:crypto';
import { DECLARATIONS } from './declarations.js';
import { buildSystemInstruction } from './prompt.js';
import { SAMPLE_SELLER } from './core.js';

export const FREE_USES = 5;               // free turns per visitor
export const CALLS_PER_TURN = 6;          // tool round-trips allowed inside one paid-for turn
export const TURN_WINDOW_MS = 3 * 60e3;   // follow-up window for those round-trips
export const COOKIE = 'eb_trial';
export const GET_KEY_URL = 'https://aistudio.google.com/apikey';
export const EXHAUSTED_MSG = 'Your 5 free tries are used up. Add your own Gemini API key in Settings to keep going with full Gemini Live voice.';

// ---------- Signed, HttpOnly state cookie ----------
const b64u = b => Buffer.from(b).toString('base64url');
export function secretFrom(env) {
  if (env.FREE_TRIAL_COOKIE_SECRET) return env.FREE_TRIAL_COOKIE_SECRET;
  return crypto.createHash('sha256').update('edgebots-trial-cookie|' + String(env.FREE_TRIAL_API_KEY || 'unset')).digest('hex');
}
export function sign(state, secret) {
  const body = b64u(JSON.stringify(state));
  const mac = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return body + '.' + mac;
}
// Returns the state, null when absent, or {tampered:true} when the signature is wrong.
export function verify(token, secret) {
  if (!token) return null;
  const [body, mac] = String(token).split('.');
  if (!body || !mac) return { tampered: true };
  const want = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  const a = Buffer.from(mac), b = Buffer.from(want);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { tampered: true };
  try { return JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return { tampered: true }; }
}
export function readCookie(header, name = COOKIE) {
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('='); if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return '';
}
export function cookieHeader(value, secure = true) {
  return `${COOKIE}=${encodeURIComponent(value)}; Path=/api; HttpOnly; SameSite=Lax; Max-Age=31536000${secure ? '; Secure' : ''}`;
}

// ---------- Usage policy ----------
// kind = 'new' (a fresh user turn: costs 1 free use) | 'followup' (tool results inside the same turn: free).
export function decide(prev, kind, now = Date.now()) {
  const s = prev && !prev.tampered ? { used: Number(prev.used) || 0, turnExp: Number(prev.turnExp) || 0, turnCalls: Number(prev.turnCalls) || 0 }
    : { used: prev && prev.tampered ? FREE_USES : 0, turnExp: 0, turnCalls: 0 };
  if (kind === 'new') {
    if (s.used >= FREE_USES) return { ok: false, status: 402, code: 'TRIAL_EXHAUSTED', state: s, remaining: 0 };
    const next = { used: s.used + 1, turnExp: now + TURN_WINDOW_MS, turnCalls: 1 };
    return { ok: true, state: next, remaining: FREE_USES - next.used };
  }
  if (!(s.turnExp > now) || s.turnCalls >= CALLS_PER_TURN) {
    if (s.used >= FREE_USES) return { ok: false, status: 402, code: 'TRIAL_EXHAUSTED', state: s, remaining: 0 };
    return { ok: false, status: 409, code: 'TURN_EXPIRED', state: s, remaining: FREE_USES - s.used };
  }
  const next = { ...s, turnCalls: s.turnCalls + 1 };
  return { ok: true, state: next, remaining: FREE_USES - next.used };
}
export function refund(state) { return { ...state, used: Math.max(0, state.used - 1), turnExp: 0, turnCalls: 0 }; }

// ---------- Request shaping ----------
const LOWER = { STRING: 'string', NUMBER: 'number', OBJECT: 'object', ARRAY: 'array', BOOLEAN: 'boolean', INTEGER: 'integer' };
function schema(s) {
  if (!s || typeof s !== 'object') return s;
  const o = {};
  for (const [k, v] of Object.entries(s)) {
    if (k === 'type') o.type = LOWER[v] || String(v).toLowerCase();
    else if (k === 'properties') o.properties = Object.fromEntries(Object.entries(v).map(([pk, pv]) => [pk, schema(pv)]));
    else if (k === 'items') o.items = schema(v);
    else o[k] = v;
  }
  return o;
}
export const CHAT_TOOLS = DECLARATIONS.map(d => ({ type: 'function', function: { name: d.name, description: d.description, parameters: schema(d.parameters) } }));
const TOOL_NAMES = new Set(DECLARATIONS.map(d => d.name));

const clip = (s, n) => String(s ?? '').slice(0, n);
export function sanitizeSeller(x) {
  const s = x && typeof x === 'object' ? x : {};
  return { name: clip(s.name || SAMPLE_SELLER.name, 80), state: clip(s.state || SAMPLE_SELLER.state, 40), gstin: clip(s.gstin, 20), upi: clip(s.upi || SAMPLE_SELLER.upi, 80) };
}
export function sanitizeMessages(list) {
  if (!Array.isArray(list) || !list.length) throw new Error('messages required');
  const out = [];
  for (const m of list.slice(-30)) {
    if (m.role === 'user') out.push({ role: 'user', content: clip(m.content, 1500) });
    else if (m.role === 'assistant') {
      const calls = Array.isArray(m.tool_calls) ? m.tool_calls.filter(c => c && c.function && TOOL_NAMES.has(c.function.name)).slice(0, 4)
        .map(c => ({ id: clip(c.id, 64), type: 'function', function: { name: c.function.name, arguments: clip(c.function.arguments || '{}', 4000) } })) : [];
      out.push(calls.length ? { role: 'assistant', content: clip(m.content, 2000), tool_calls: calls } : { role: 'assistant', content: clip(m.content, 2000) });
    } else if (m.role === 'tool') out.push({ role: 'tool', tool_call_id: clip(m.tool_call_id, 64), content: clip(m.content, 4000) });
  }
  // History must start at a user message so tool results never lose their call.
  while (out.length && out[0].role !== 'user') out.shift();
  if (!out.length) throw new Error('messages required');
  return out;
}
export const turnKind = msgs => (msgs[msgs.length - 1].role === 'user' ? 'new' : 'followup');

function cleanReply(msg) {
  const content = String(msg.content || '').replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/[*#`_]+/g, '').trim();
  const tool_calls = (msg.tool_calls || []).filter(c => c.function && TOOL_NAMES.has(c.function.name))
    .map((c, i) => ({ id: c.id || 'call_' + Date.now().toString(36) + i, type: 'function', function: { name: c.function.name, arguments: typeof c.function.arguments === 'string' ? c.function.arguments : JSON.stringify(c.function.arguments || {}) } }));
  return tool_calls.length ? { role: 'assistant', content, tool_calls } : { role: 'assistant', content };
}

async function callModel({ env, messages, seller, fetchImpl }) {
  const base = String(env.FREE_TRIAL_BASE_URL || '').replace(/\/+$/, '');
  const key = String(env.FREE_TRIAL_API_KEY || '').trim();
  const models = String(env.FREE_TRIAL_MODEL || '').split(',').map(s => s.trim()).filter(Boolean);
  let extra = {}; try { extra = JSON.parse(env.FREE_TRIAL_PARAMS || '{}') || {}; } catch {}
  let lastStatus = 0;
  for (const [i, model] of models.entries()) {
    const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), i === 0 && models.length > 1 ? 12e3 : 25e3);
    try {
      const r = await fetchImpl(base + '/chat/completions', {
        method: 'POST', signal: ctl.signal,
        headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ ...extra, model, temperature: 0.3, max_tokens: 600, tools: CHAT_TOOLS, tool_choice: 'auto',
          messages: [{ role: 'system', content: buildSystemInstruction(seller, 'trial') }, ...messages] }),
      });
      lastStatus = r.status;
      if (!r.ok) continue;
      const j = await r.json();
      const msg = j && j.choices && j.choices[0] && j.choices[0].message;
      if (msg) return cleanReply(msg);
    } catch { lastStatus = 504; } finally { clearTimeout(timer); }
  }
  const e = new Error('upstream'); e.status = lastStatus; throw e;
}

// ---------- Whole request, framework-free (so tests can drive it) ----------
const ipHits = new Map(); // best-effort per-instance backstop against cookie clearing
export function _resetIpHits() { ipHits.clear(); }
function ipNewTurns(ip, now) { const a = (ipHits.get(ip) || []).filter(t => now - t < 24 * 3600e3); ipHits.set(ip, a); return a; }
export const IP_DAILY_TURNS = 15;

export async function handleTrialChat({ method, body, cookieHeader: ch, ip = 'unknown', env, fetchImpl = fetch, now = Date.now(), secure = true }) {
  const json = (status, b, cookie) => ({ status, body: b, cookie });
  if (method !== 'POST') return json(405, { error: 'POST only' });
  if (!env.FREE_TRIAL_API_KEY || !env.FREE_TRIAL_BASE_URL || !env.FREE_TRIAL_MODEL) {
    return json(503, { error: 'The free trial is not available right now. Add your own Gemini API key in Settings.', code: 'TRIAL_UNAVAILABLE', get_key: GET_KEY_URL });
  }
  let messages; try { messages = sanitizeMessages(body && body.messages); } catch { return json(400, { error: 'Send a message to start.' }); }
  const secret = secretFrom(env);
  const kind = turnKind(messages);
  const d = decide(verify(readCookie(ch), secret), kind, now);
  if (!d.ok) return json(d.status, d.code === 'TRIAL_EXHAUSTED'
    ? { error: EXHAUSTED_MSG, code: d.code, remaining: 0, limit: FREE_USES, get_key: GET_KEY_URL }
    : { error: 'That turn timed out. Please say it again.', code: d.code, remaining: d.remaining, limit: FREE_USES }, sign(d.state, secret));
  if (kind === 'new') {
    const hits = ipNewTurns(ip, now);
    if (hits.length >= IP_DAILY_TURNS) return json(402, { error: EXHAUSTED_MSG, code: 'TRIAL_EXHAUSTED', remaining: 0, limit: FREE_USES, get_key: GET_KEY_URL }, sign({ ...d.state, used: FREE_USES }, secret));
    hits.push(now);
  }
  try {
    const message = await callModel({ env, messages, seller: sanitizeSeller(body.seller), fetchImpl });
    return json(200, { message, remaining: d.remaining, used: FREE_USES - d.remaining, limit: FREE_USES }, sign(d.state, secret));
  } catch {
    const st = kind === 'new' ? refund(d.state) : d.state;
    if (kind === 'new') { const a = ipHits.get(ip) || []; a.pop(); }
    return json(503, { error: 'The free trial is busy right now. Please try again in a moment; this try was not counted.', code: 'TRIAL_BUSY', remaining: FREE_USES - st.used, limit: FREE_USES }, sign(st, secret));
  }
}
