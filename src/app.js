import { GoogleGenAI, Modality } from '@google/genai';
import { SafetyGate, SAMPLE_SELLER, inr } from './core.js';
import { MicCapture, Player } from './audio.js';
import { buildSystemInstruction } from './prompt.js';
import { makeTrialCounter } from './trial-client.js';
import { DECLARATIONS, ledger, invoiceReadback, paymentReadback, buildInvoiceDraft, buildPaymentDraft, finalisePayment, invoicePdf } from './tools.js';

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const gate = new SafetyGate();
let seller = { ...SAMPLE_SELLER, ...JSON.parse(localStorage.getItem('edgebots.seller') || '{}') };
let session = null, mic = null, player = null, connected = false, micOn = false;
let state = 'idle', interruptedTimer = null;
let userBubble = null, userBuf = '', botBubble = null, segText = '';

const systemInstruction = () => buildSystemInstruction(seller);

// ---------------- UI helpers ----------------
const LABELS = { idle: 'Idle', connecting: 'Connecting…', listening: 'Listening', speaking: 'Speaking', interrupted: 'Interrupted', confirming: 'Awaiting spoken confirmation', thinking: 'Running tool…' };
function setState(s, label) {
  if (interruptedTimer && s !== 'interrupted') return; // let the red flash show
  state = s; const p = $('statePill'); p.dataset.s = s; p.textContent = label || LABELS[s];
}
function flashInterrupted() {
  clearTimeout(interruptedTimer); interruptedTimer = null; setState('interrupted', 'Interrupted · barge-in');
  interruptedTimer = setTimeout(() => { interruptedTimer = null; setState(baseState()); }, 1400);
}
function baseState() { const g = gate.snapshot(); if (g && g.status === 'AWAITING_SPOKEN_CONFIRMATION') return 'confirming'; return connected ? 'listening' : 'idle'; }
function toast(t) { const d = document.createElement('div'); d.className = 'toast'; d.textContent = t; document.body.appendChild(d); setTimeout(() => d.remove(), 3500); }
function tscroll() { const t = $('transcript'); t.scrollTop = t.scrollHeight; }
function bubble(kind, label) {
  const t = $('transcript'); t.querySelector('.empty')?.remove();
  const d = document.createElement('div'); d.className = 'msg ' + kind; d.innerHTML = `<small>${esc(label)}</small><span></span>`; t.appendChild(d); tscroll(); return d;
}
function sys(text, alert) { const d = bubble('sys' + (alert ? ' alert' : ''), ''); d.querySelector('small').remove(); d.querySelector('span').textContent = text; }
function log(title, text) { sys(title + ' · ' + text); }

function logEv(name, args, result, status) {
  const box = $('toolLog'); box.querySelector('.muted')?.remove();
  const d = document.createElement('div'); d.className = 'ev';
  const cls = status === 'ok' ? 'ok' : status === 'pending' ? 'pending' : 'err';
  const label = status === 'ok' ? 'SUCCESS' : status === 'pending' ? 'PENDING_CONFIRMATION' : (result.status || 'REJECTED');
  d.innerHTML = `<div class="ev-h"><b>${esc(name)}()</b><span><span class="st ${cls}">${esc(label)}</span> <time>${new Date().toLocaleTimeString('en-IN')}</time></span></div>
  <pre>args → ${esc(JSON.stringify(args, null, 1))}</pre><pre>result → ${esc(JSON.stringify(result, null, 1))}</pre>`;
  box.prepend(d);
}

// ---------------- Gate rendering ----------------
gate.on(g => {
  const card = $('gateCard'); const steps = ['g1', 'g2', 'g3', 'g4'].map($);
  steps.forEach(s => (s.className = ''));
  if (!g) { $('g2').querySelector('small').textContent = 'model finished speaking'; card.dataset.s = 'none'; $('gateLock').textContent = '🔓'; $('gateStatus').textContent = 'No financial action pending.'; $('gateReadback').textContent = ''; $('gateHeard').textContent = ''; if (connected && !trialBusy) setState(baseState()); return; }
  card.dataset.s = g.status; steps[0].className = 'on';
  const amt = inr(g.kind === 'invoice' ? g.data.total : g.data.amount);
  steps[1].querySelector('small').textContent = g.readbackDone ? (trial ? `${amt} read aloud by EdgeBots` : `${amt} heard in Gemini's voice`) : `must speak ${amt}`;
  const kind = g.kind === 'invoice' ? 'GST invoice' : 'UPI payment request';
  if (g.status === 'AWAITING_READBACK') { $('gateLock').textContent = '🔒'; steps[1].className = 'wait'; $('gateStatus').textContent = `Locked · ${kind} ${g.id} is being read back to you.`; }
  if (g.status === 'AWAITING_SPOKEN_CONFIRMATION') { $('gateLock').textContent = '🔒'; steps[1].className = 'on'; steps[2].className = 'wait'; $('gateStatus').textContent = `Locked · Awaiting spoken confirmation for ${g.id}. Say “haan” to proceed or “nahi” to change.`; setState('confirming'); }
  if (g.status === 'CONFIRMED_BY_USER') { $('gateLock').textContent = '🔓'; steps[1].className = 'on'; steps[2].className = 'on'; $('gateStatus').textContent = `Unlocked by your spoken “yes”. Executing ${kind}…`; }
  if (g.status === 'DECLINED_BY_USER') { $('gateLock').textContent = '🔒'; steps[1].className = 'on'; steps[2].className = 'bad'; $('gateStatus').textContent = 'You said no / asked for a change. Nothing will execute.'; }
  $('gateReadback').textContent = g.readback ? '🔊 ' + g.readback : '';
  $('gateHeard').textContent = g.userUtterance ? `👂 Heard (${g.via === 'typed' ? 'typed, no-mic mode' : 'your voice'}): “${g.userUtterance}”` : '';
});
function gateExecuted(kind, id) {
  ['g1', 'g2', 'g3', 'g4'].map($).forEach(s => (s.className = 'on'));
  $('gateCard').dataset.s = 'CONFIRMED_BY_USER'; $('gateLock').textContent = '✅';
  $('gateStatus').textContent = `${kind} executed after spoken confirmation · ${id}`;
}

// ---------------- Invoice / payment cards ----------------
function renderInvoice(inv, { draft, invoiceNo, pdfUrl, draftId }) {
  const rows = inv.lines.map((l, i) => `<tr><td>${i + 1}</td><td>${esc(l.description)}<br><small>HSN ${esc(l.hsn || '—')}</small></td><td class="n">${l.quantity}</td><td class="n">${inr(l.unit_price)}</td><td class="n">${l.gst_rate}%</td><td class="n">${inr(l.taxable + l.cgst + l.sgst + l.igst)}</td></tr>`).join('');
  const tax = inv.igst ? `<span>IGST</span><span>${inr(inv.igst)}</span>` : `<span>CGST</span><span>${inr(inv.cgst)}</span><span>SGST</span><span>${inr(inv.sgst)}</span>`;
  $('invoiceBody').className = '';
  $('invoiceBody').innerHTML = `<div class="inv ${draft ? 'draft' : ''}"><div class="inv-h"><div><b>${esc(inv.seller.name)}</b><br><small>GSTIN ${esc(inv.seller.gstin || 'Unregistered')} · ${esc(inv.seller.state)}</small></div>
    <div style="text-align:right"><b>${draft ? esc(draftId) : esc(invoiceNo)}</b><br><small>Bill to: ${esc(inv.buyer.name)}<br>${esc(inv.supply_type)}</small></div></div>
    <table><thead><tr><th>#</th><th>Item</th><th class="n">Qty</th><th class="n">Rate</th><th class="n">GST</th><th class="n">Amount</th></tr></thead><tbody>${rows}</tbody></table>
    <div class="inv-t"><span>Taxable value</span><span>${inr(inv.taxable)}</span>${tax}${inv.round_off ? `<span>Round off</span><span>${inr(inv.round_off)}</span>` : ''}<span class="tot">Total</span><span class="tot">${inr(inv.total)}</span></div>
    <div class="inv-w">${esc(inv.total_in_words)}</div></div>
    ${pdfUrl ? `<div class="act"><a class="go" href="${pdfUrl}" download="${esc(invoiceNo.replace(/\//g, '-'))}.pdf">⬇ Download GST invoice PDF</a><a href="${pdfUrl}" target="_blank" rel="noopener">Open PDF</a></div>` : ''}`;
  const b = $('invBadge'); b.className = 'badge ' + (draft ? 'pending' : 'ok'); b.textContent = draft ? '🔒 Pending confirmation' : '✓ Issued';
}
function renderPaymentDraft(p, id) {
  $('payBody').className = '';
  $('payBody').innerHTML = `<div class="pay"><div class="qr locked"><img alt="" src="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 10 10'><rect width='10' height='10' fill='%23ddd'/></svg>"></div>
   <div><div class="amt">${inr(p.amount)}</div><div class="to">to <b>${esc(p.customer)}</b> · UPI ${esc(p.vpa)}</div><div class="tiny">${esc(p.purpose)} · ${esc(id)}</div><div class="tiny">QR unlocks only after you say “haan”.</div></div></div>`;
  const b = $('payBadge'); b.className = 'badge pending'; b.textContent = '🔒 Pending confirmation';
}
function renderPaymentDone(p, f) {
  $('payBody').innerHTML = `<div class="pay"><div class="qr"><img alt="UPI QR code for ${esc(inr(p.amount))}" src="${f.qr}"></div>
   <div><div class="amt">${inr(p.amount)}</div><div class="to">from <b>${esc(p.customer)}</b> → ${esc(p.vpa)}</div><div class="tiny">${esc(p.purpose)} · Ref ${esc(f.ref)} · scan with any UPI app</div><code>${esc(f.link)}</code>
   <div class="act"><a class="go" href="${esc(f.wa)}" target="_blank" rel="noopener">WhatsApp message</a><a href="${esc(f.sms)}">SMS</a><a href="${esc(f.link)}">Open in UPI app</a></div></div></div>`;
  const b = $('payBadge'); b.className = 'badge ok'; b.textContent = '✓ Request ready';
}
function renderLedger() {
  const rows = ledger.all().slice(-8).reverse();
  if (!rows.length) { $('ledgerBody').innerHTML = '<div class="muted">Nothing yet. Issued invoices and payment requests are logged here.</div>'; return; }
  $('ledgerBody').innerHTML = `<table class="ledger"><thead><tr><th>Ref</th><th>Customer</th><th>Type</th><th class="n">Amount</th><th>Status</th><th></th></tr></thead><tbody>${rows.map(r => `<tr><td><small>${esc(r.id)}</small></td><td>${esc(r.customer)}</td><td>${r.type === 'invoice' ? 'Invoice' : 'UPI request'}</td><td class="n">${inr(r.amount)}</td><td><span class="pill ${esc(r.status)}">${esc(r.status)}</span></td><td>${r.type === 'payment_request' && r.status !== 'paid' ? `<button class="ghost sm" data-paid="${esc(r.id)}">Mark paid</button>` : ''}</td></tr>`).join('')}</tbody></table>`;
}
$('ledgerBody').addEventListener('click', e => { const id = e.target.dataset.paid; if (id) { ledger.update(id, { status: 'paid' }); renderLedger(); toast('Marked as paid (you confirmed it manually).'); } });

// ---------------- Tool execution (with code-enforced gate) ----------------
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitForVerdict(kind, id) {
  finalizeUser();
  for (let i = 0; i < 8; i++) { const c = gate.check(kind, id); if (c.ok || /declined|does not match|No pending|not a /.test(c.reason)) return c; await sleep(250); finalizeUser(); }
  return gate.check(kind, id);
}
async function runTool(name, args) {
  try {
    if (name === 'draft_gst_invoice') {
      const inv = buildInvoiceDraft(args, seller); const readback = invoiceReadback(inv);
      const d = gate.openDraft('invoice', inv, readback); segText = '';
      renderInvoice(inv, { draft: true, draftId: d.id });
      return ['pending', { status: 'PENDING_CONFIRMATION', draft_id: d.id, total: inv.total, supply_type: inv.supply_type, read_back_script: readback,
        instruction: 'Speak read_back_script to the user now, then stop and wait for a clear yes or no. Do not call confirm_and_issue_invoice in this turn.' }];
    }
    if (name === 'confirm_and_issue_invoice') {
      const c = await waitForVerdict('invoice', args.draft_id); if (!c.ok) { sys('Safety gate blocked confirm_and_issue_invoice: ' + c.reason, true); return ['err', { status: 'REJECTED', reason: c.reason, nothing_was_issued: true, tell_user: 'Say clearly that the invoice is NOT issued yet, then follow the reason.' }]; }
      const inv = gate.snapshot().data; const invoiceNo = ledger.nextInvoiceNo();
      const url = URL.createObjectURL(invoicePdf(inv, invoiceNo));
      ledger.add({ id: invoiceNo, type: 'invoice', customer: inv.buyer.name, amount: inv.total, status: 'issued' });
      gate.close('EXECUTED'); gateExecuted('GST invoice', invoiceNo); renderInvoice(inv, { draft: false, invoiceNo, pdfUrl: url }); renderLedger();
      return ['ok', { status: 'ISSUED', invoice_id: invoiceNo, total: inv.total, customer: inv.buyer.name, pdf: 'Generated and shown on screen for download' }];
    }
    if (name === 'draft_payment_request') {
      const p = buildPaymentDraft(args, seller); const readback = paymentReadback(p);
      const d = gate.openDraft('payment', p, readback); segText = '';
      renderPaymentDraft(p, d.id);
      return ['pending', { status: 'PENDING_CONFIRMATION', draft_id: d.id, amount: p.amount, upi_id: p.vpa, read_back_script: readback,
        instruction: 'Speak read_back_script now, then stop and wait for a clear yes or no. Do not call confirm_and_send_payment_request in this turn.' }];
    }
    if (name === 'confirm_and_send_payment_request') {
      const c = await waitForVerdict('payment', args.draft_id); if (!c.ok) { sys('Safety gate blocked confirm_and_send_payment_request: ' + c.reason, true); return ['err', { status: 'REJECTED', reason: c.reason, nothing_was_sent: true, tell_user: 'Say clearly that the payment request is NOT sent yet, then follow the reason.' }]; }
      const p = gate.snapshot().data; const f = await finalisePayment(p);
      gate.close('EXECUTED'); gateExecuted('UPI payment request', f.ref); renderPaymentDone(p, f); renderLedger();
      return ['ok', { status: 'REQUEST_READY', reference: f.ref, amount: p.amount, upi_deep_link: f.link, whatsapp_message_ready: true, note: 'Seller taps WhatsApp or SMS to share. Logged in ledger as requested.' }];
    }
    if (name === 'cancel_pending_draft') {
      const p = gate.close('CANCELLED');
      if (p) { const b = $(p.kind === 'invoice' ? 'invBadge' : 'payBadge'); b.className = 'badge no'; b.textContent = 'Cancelled'; }
      return ['ok', { status: p ? 'CANCELLED' : 'NOTHING_PENDING' }];
    }
    if (name === 'get_ledger') return ['ok', ledger.summary()];
    return ['err', { status: 'ERROR', reason: 'Unknown tool' }];
  } catch (e) { return ['err', { status: 'ERROR', reason: String(e.message || e) }]; }
}

// ---------------- Read-back verification ----------------
// The gate only opens step 2 when the model's own spoken words (output transcription) contained the exact total.
function amountSpokenIn(text) { return amountSpoken(text); }
function amountSpoken(text) {
  const g = gate.snapshot(); if (!g) return false;
  const total = g.kind === 'invoice' ? g.data.total : g.data.amount;
  const digits = String(text).replace(/[०-९]/g, d => String('०१२३४५६७८९'.indexOf(d))).replace(/(\d)[,\s](?=\d)/g, '$1');
  const want = [String(Math.round(total)), Number(total).toFixed(2)];
  return want.some(w => new RegExp('(^|\\D)' + w.replace('.', '\\.') + '(\\D|$)').test(digits));
}
function maybeMarkReadback(endedCleanly) {
  const g = gate.snapshot(); if (!g || g.readbackDone) return;
  const asked = /haan ya nahi|confirm|\?|हाँ या नहीं/i.test(segText.slice(-80));
  if (amountSpoken(segText) && (endedCleanly || asked)) gate.markReadbackSpoken();
}

// ---------------- Transcript buffering ----------------
// Echo guard: if the "user" transcript is just the tail of what EdgeBots itself said (speaker bleed), ignore it.
let lastBotSaid = '';
const norm = x => String(x).toLowerCase().replace(/[^a-z0-9\u0900-\u097f ]/g, ' ').replace(/\s+/g, ' ').trim();
function isEcho(u) { const n = norm(u), b = norm(lastBotSaid); return n.length > 0 && /[a-z]/.test(n) && b.endsWith(n); }
function finalizeUser() {
  const u = userBuf.trim();
  if (u && isEcho(u)) { userBubble?.remove(); log('Echo guard', 'Ignored "' + u + '" (EdgeBots hearing its own voice)'); }
  else if (u) gate.hearUser(u, 'voice');
  userBuf = ''; userBubble = null;
}
function onUserText(t) { if (!userBubble) userBubble = bubble('user', 'You · voice'); userBuf += t; userBubble.querySelector('span').textContent = userBuf; tscroll(); }
function onBotText(t, label = 'EdgeBots · Gemini Live') {
  finalizeUser();
  if (!botBubble) { botBubble = bubble('bot', label); lastBotSaid = ''; }
  lastBotSaid += t;
  botBubble.querySelector('span').textContent += t; segText += t; tscroll();
}

// ---------------- Live session ----------------
async function getAuth(modelIndex) {
  const byok = sessionStorage.getItem('edgebots.byok');
  if (byok) { const ms = ['gemini-4-live', 'gemini-3.1-flash-live-preview', 'gemini-2.5-flash-native-audio-preview-12-2025']; return { key: byok, model: ms[modelIndex] || ms[0], byok: true }; }
  const r = await fetch('/api/token', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ modelIndex }) });
  const j = await r.json(); if (!r.ok) throw new Error(j.error || 'Token request failed');
  return { key: j.token, model: j.model };
}

async function connect(withMic) {
  setState('connecting'); $('startBtn').disabled = $('nomicBtn').disabled = true;
  player = new Player(); await player.resume();
  let lastErr;
  for (let i = 0; i < 3; i++) {
    try {
      const auth = await getAuth(i);
      const ai = new GoogleGenAI({ apiKey: auth.key, httpOptions: { apiVersion: 'v1alpha' } });
      session = await openSession(ai, auth.model);
      $('modelChip').textContent = 'Live model: ' + auth.model;
      break;
    } catch (e) { lastErr = e; session = null; if (/Too many|not configured/.test(e.message)) break; }
  }
  if (!session) {
    player.close(); player = null; setState('idle'); $('startBtn').disabled = $('nomicBtn').disabled = false;
    if (/not configured/.test(lastErr?.message || '')) showKeyGate();
    else toast('Could not start Gemini Live: ' + (lastErr?.message || 'unknown error'));
    return;
  }
  connected = true;
  if (withMic) {
    try { mic = new MicCapture(b64 => session && connected && session.sendRealtimeInput({ audio: { data: b64, mimeType: 'audio/pcm;rate=16000' } })); await mic.start(); micOn = true; }
    catch (e) { micOn = false; mic = null; toast('Microphone unavailable, switched to typed mode. Gemini still speaks back.'); }
  }
  $('typedInput').disabled = $('typedSend').disabled = false;
  $('startBtn').classList.add('hidden'); $('nomicBtn').classList.add('hidden'); $('trialBtn').classList.add('hidden'); $('stopBtn').classList.remove('hidden');
  $('hint').textContent = micOn ? 'Live. Speak naturally in Hindi, English or both. Talk over EdgeBots any time to interrupt.' : 'Live (no mic). Type or tap a scenario; EdgeBots replies by voice.';
  sys(micOn ? 'Live session started · mic on · barge-in enabled' : 'Live session started · typed mode');
  setState('listening');
}

function openSession(ai, model) {
  return new Promise((resolve, reject) => {
    let ready = false, s = null;
    const done = () => { if (!ready) { ready = true; resolve(s); } };
    ai.live.connect({
      model,
      config: {
        responseModalities: [Modality.AUDIO],
        systemInstruction: systemInstruction(),
        tools: [{ functionDeclarations: DECLARATIONS }],
        inputAudioTranscription: {}, outputAudioTranscription: {},
        realtimeInputConfig: { automaticActivityDetection: { disabled: false }, activityHandling: 'START_OF_ACTIVITY_INTERRUPTS' },
      },
      callbacks: {
        onmessage: m => { if (m.setupComplete) { if (s) done(); else setTimeout(done, 0); } handle(m); },
        onerror: e => { if (!ready) reject(new Error(e.message || 'connection error')); else sys('Connection error: ' + (e.message || ''), true); },
        onclose: e => { if (!ready) reject(new Error(e.reason || 'closed during setup')); else teardown(e.reason ? 'Session closed: ' + e.reason : 'Session ended'); },
      },
    }).then(x => { s = x; setTimeout(() => { if (!ready) reject(new Error('setup timeout')); }, 8000); }, reject);
  });
}

async function handle(m) {
  const sc = m.serverContent;
  if (sc) {
    if (sc.interrupted) {
      maybeMarkReadback(false); segText = '';
      player?.interrupt();
      if (botBubble) botBubble.classList.add('cut'); botBubble = null;
      flashInterrupted(); sys('✋ Barge-in detected · EdgeBots stopped speaking mid-sentence', true);
    }
    if (sc.inputTranscription?.text) onUserText(sc.inputTranscription.text);
    if (sc.outputTranscription?.text) onBotText(sc.outputTranscription.text);
    for (const p of sc.modelTurn?.parts || []) {
      if (p.inlineData?.data && p.inlineData.mimeType?.startsWith('audio/')) { player?.play(p.inlineData.data); setState('speaking'); }
    }
    if (sc.turnComplete) {
      finalizeUser(); botBubble = null;
      maybeMarkReadback(true); segText = '';
      const wait = () => { if (player?.playing) return setTimeout(wait, 120); setState(baseState()); };
      wait();
    }
  }
  if (m.toolCall?.functionCalls?.length) {
    finalizeUser(); setState('thinking');
    const responses = [];
    for (const fc of m.toolCall.functionCalls) {
      const [st, result] = await runTool(fc.name, fc.args || {});
      logEv(fc.name, fc.args || {}, result, st);
      responses.push({ id: fc.id, name: fc.name, response: result });
    }
    session?.sendToolResponse({ functionResponses: responses });
  }
  if (m.toolCallCancellation) sys('Gemini cancelled a pending tool call because you interrupted.');
  if (m.goAway) sys('Session will end soon (server time limit).');
}

function teardown(msg) {
  if (!connected && !session) return;
  if (trial) stopTrial();
  $('trialBtn').classList.remove('hidden');
  connected = false; micOn = false; mic?.stop(); mic = null; const s = session; session = null; try { s?.close(); } catch {} player?.close(); player = null;
  $('startBtn').classList.remove('hidden'); $('nomicBtn').classList.remove('hidden'); $('stopBtn').classList.add('hidden');
  $('startBtn').disabled = $('nomicBtn').disabled = false; $('typedInput').disabled = $('typedSend').disabled = true;
  $('modelChip').textContent = 'Model: not connected'; interruptedTimer = null; setState('idle'); if (msg) sys(msg);
}

function sendTyped(text) {
  if (trial) return trialSend(text, 'typed');
  if (!session || !connected || !text.trim()) return;
  finalizeUser();
  if (player?.playing) { maybeMarkReadback(false); segText = ''; player.interrupt(); if (botBubble) botBubble.classList.add('cut'); flashInterrupted(); sys('✋ Barge-in (typed) · EdgeBots stopped speaking', true); }
  botBubble = null;
  const b = bubble('user', 'You · typed'); b.querySelector('span').textContent = text;
  gate.hearUser(text, 'typed');
  session.sendClientContent({ turns: [{ role: 'user', parts: [{ text }] }], turnComplete: true });
}

// ---------------- Free trial (5 uses): browser speech in/out + hosted model + the same tools and gate ----------------
const trialCounter = makeTrialCounter(localStorage);
let trial = false, trialBusy = false, trialMsgs = [], rec = null, recWanted = false, ttsActive = false, ttsCut = false, ttsEndedAt = 0;
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
function renderTrialBtn() {
  const n = trialCounter.left(); $('trialBtn').textContent = trialCounter.label(); $('trialBtn').classList.toggle('used', n === 0);
  if (trial) $('modelChip').textContent = `Free trial · ${n} left`;
}
function showKeyGate(reason) {
  const n = trialCounter.left();
  $('keyGateTitle').textContent = n > 0 ? 'Add a Gemini API key for live voice' : 'You have used your 5 free tries';
  $('keyGateText').textContent = reason || (n > 0 ? `Full Gemini Live voice needs a Gemini API key. You can also keep going on the free trial (${n} left).` : 'Thanks for trying EdgeBots! To keep going, add your own Gemini API key in Settings. It is free to create in Google AI Studio and unlocks full real-time Gemini Live voice with barge-in.');
  $('keyGateTrial').classList.toggle('hidden', n === 0 || trial); $('keyGateTrial').textContent = trialCounter.label();
  if (!$('keyGate').open) $('keyGate').showModal();
}
function trimHistory() {
  if (trialMsgs.length <= 24) return;
  let i = trialMsgs.length - 24; while (i < trialMsgs.length && trialMsgs[i].role !== 'user') i++;
  trialMsgs = trialMsgs.slice(i);
}
const ttsText = t => String(t).replace(/₹\s?/g, '').replace(/[*#_`]/g, '');
function pickVoice(text) {
  const vs = speechSynthesis.getVoices(); const hi = /[\u0900-\u097F]/.test(text);
  return vs.find(v => v.lang === (hi ? 'hi-IN' : 'en-IN')) || vs.find(v => v.lang === 'hi-IN') || vs.find(v => /^en/.test(v.lang)) || null;
}
function speak(text) {
  return new Promise(resolve => {
    if (!('speechSynthesis' in window)) return resolve('silent');
    speechSynthesis.cancel(); ttsCut = false;
    const parts = ttsText(text).match(/[^.?!।]+[.?!।]*/g) || [ttsText(text)];
    let left = parts.length; ttsActive = true; setState('speaking');
    const finish = r => { if (!ttsActive) return; clearTimeout(guard); ttsActive = false; ttsEndedAt = Date.now(); resolve(r); };
    // Some browsers never fire onend (no voices installed); don't leave the gate stuck.
    const guard = setTimeout(() => finish('done'), 6000 + ttsText(text).length * 110);
    for (const p of parts) {
      const u = new SpeechSynthesisUtterance(p.trim()); const v = pickVoice(p); if (v) { u.voice = v; u.lang = v.lang; } else u.lang = 'en-IN';
      u.rate = 1.03;
      u.onend = () => { if (ttsCut) return finish('cut'); if (--left <= 0) finish('done'); };
      u.onerror = () => finish(ttsCut ? 'cut' : 'done');
      speechSynthesis.speak(u);
    }
  });
}
function bargeIn(via) {
  if (!ttsActive) return;
  ttsCut = true; speechSynthesis.cancel(); ttsActive = false; ttsEndedAt = Date.now();
  maybeMarkReadback(false); segText = '';
  if (botBubble) botBubble.classList.add('cut'); botBubble = null;
  flashInterrupted(); sys(via === 'typed' ? '✋ Barge-in (typed) · EdgeBots stopped speaking' : '✋ Barge-in detected · EdgeBots stopped speaking mid-sentence', true);
}
const trialEcho = t => { const n = norm(t), b = norm(lastBotSaid); return n.length > 0 && (ttsActive || Date.now() - ttsEndedAt < 1500) && b.includes(n); };
function startRecognition() {
  if (!SR) return false;
  rec = new SR(); rec.lang = $('trialLang').value || 'en-IN'; rec.continuous = true; rec.interimResults = true;
  rec.onresult = e => {
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const t = e.results[i][0].transcript.trim(); if (!t) continue;
      if (!e.results[i].isFinal) { if (ttsActive && t.length >= 3 && !trialEcho(t)) bargeIn('voice'); continue; }
      if (trialEcho(t)) { log('Echo guard', 'Ignored "' + t + '" (EdgeBots hearing its own voice)'); continue; }
      trialSend(t, 'voice');
    }
  };
  rec.onerror = e => { if (e.error === 'not-allowed' || e.error === 'service-not-allowed') { recWanted = false; micOn = false; toast('Microphone blocked, switched to typed mode. Type or tap a scenario.'); $('hint').textContent = 'Free trial (typed). Type or tap a scenario; EdgeBots replies by voice.'; } };
  rec.onend = () => { if (recWanted && trial) { try { rec.start(); } catch {} } };
  try { rec.start(); recWanted = true; return true; } catch { return false; }
}
function startTrial(withMic = true) {
  if (connected) return;
  if (!trialCounter.canUse()) return showKeyGate();
  trial = true; connected = true; trialMsgs = []; micOn = withMic && startRecognition();
  $('typedInput').disabled = $('typedSend').disabled = false;
  ['startBtn', 'nomicBtn', 'trialBtn'].forEach(id => $(id).classList.add('hidden')); $('stopBtn').classList.remove('hidden');
  renderTrialBtn();
  $('hint').textContent = micOn ? 'Free trial live. Speak Hindi, English or both; talk over EdgeBots any time to interrupt. Each thing you say uses 1 free try.' : 'Free trial (typed). Type or tap a scenario; EdgeBots replies by voice. Each message uses 1 free try.';
  sys(`Free trial started · ${trialCounter.left()} free tries left · ${micOn ? 'mic on · barge-in enabled' : 'typed mode'}`);
  setState('listening');
}
function stopTrial() {
  recWanted = false; try { rec?.stop(); } catch {} rec = null; if ('speechSynthesis' in window) speechSynthesis.cancel(); ttsActive = false; trial = false; trialBusy = false;
}
async function trialPost() {
  const r = await fetch('/api/trial-chat', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages: trialMsgs, seller: { name: seller.name, state: seller.state, gstin: seller.gstin, upi: seller.upi } }) });
  const j = await r.json().catch(() => ({})); return { r, j };
}
// Turns are queued, so nothing the user says is dropped; speaking over EdgeBots cuts its voice at once.
let trialChain = Promise.resolve();
function trialSend(text, via) {
  text = String(text || '').trim(); if (!trial || !text) return;
  if (ttsActive) bargeIn(via);
  trialChain = trialChain.then(() => trialTurn(text, via)).catch(e => sys('Free trial error: ' + (e.message || e), true));
  return trialChain;
}
async function trialTurn(text, via) {
  if (!trial) return;
  if (ttsActive) bargeIn(via);
  if (!trialCounter.canUse()) { renderTrialBtn(); return showKeyGate(); } // 6th attempt: stop before any network call
  botBubble = null;
  const b = bubble('user', via === 'typed' ? 'You · typed' : 'You · voice'); b.querySelector('span').textContent = text;
  gate.hearUser(text, via);
  trialMsgs.push({ role: 'user', content: text }); trimHistory();
  trialBusy = true; setState('thinking', 'Thinking…');
  let draftScript = '', reply = '';
  try {
    for (let step = 0; step < 5; step++) {
      const { r, j } = await trialPost();
      if (Number.isFinite(j.remaining)) trialCounter.sync(j.remaining); renderTrialBtn();
      if (r.status === 402) { trialCounter.exhaust(); renderTrialBtn(); if (step === 0) { trialMsgs.pop(); b.classList.add('cut'); } showKeyGate(); return; }
      if (!r.ok) { if (step === 0) trialMsgs.pop(); sys(j.error || 'The free trial could not answer. Please try again.', true); return; }
      const m = j.message || { role: 'assistant', content: '' }; trialMsgs.push(m);
      if (!m.tool_calls?.length) { reply = m.content || ''; break; }
      for (const tc of m.tool_calls) {
        let args = {}; try { args = JSON.parse(tc.function.arguments || '{}'); } catch {}
        const [st, result] = await runTool(tc.function.name, args);
        if (result.read_back_script) draftScript = result.read_back_script;
        logEv(tc.function.name, args, result, st);
        trialMsgs.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(result) });
      }
    }
  } catch (e) { sys('Network problem: ' + (e.message || e), true); return; }
  finally { trialBusy = false; if (!ttsActive) setState(baseState()); }
  // Code-enforced read-back: if a draft was made, the spoken reply must contain its exact amount.
  if (draftScript && !amountSpokenIn(reply)) reply = draftScript;
  if (!reply) reply = 'Ji, bataiye aur kya karna hai?';
  segText = ''; onBotText(reply, 'EdgeBots · Free trial');
  const how = await speak(reply);
  if (how === 'cut') return;
  botBubble = null; maybeMarkReadback(true); segText = ''; setState(baseState());
  if (trialCounter.left() === 0) sys('That was your last free try. Add your own Gemini API key in Settings to keep going.', true);
}

// ---------------- Waveform ----------------
const cv = $('wave'), cx = cv.getContext('2d'); let ph = 0, micS = 0, botS = 0;
const COLORS = { listening: [34, 197, 139], speaking: [255, 122, 26], interrupted: [255, 77, 109], confirming: [255, 181, 71], thinking: [79, 140, 255], connecting: [79, 140, 255], idle: [148, 160, 189] };
function draw() {
  const dpr = devicePixelRatio || 1, w = cv.clientWidth, h = cv.clientHeight;
  if (cv.width !== Math.round(w * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
  cx.setTransform(dpr, 0, 0, dpr, 0, 0); cx.clearRect(0, 0, w, h);
  micS += ((mic ? Math.min(1, mic.level() * 6) : 0) - micS) * 0.25; botS += ((player ? Math.min(1, player.level() * 5) : ttsActive ? 0.35 + 0.25 * Math.sin(ph * 9) : 0) - botS) * 0.25;
  $('micLvl').style.setProperty('--v', (micS * 100).toFixed(0) + '%'); $('botLvl').style.setProperty('--v', (botS * 100).toFixed(0) + '%');
  ph += 0.035;
  const col = COLORS[state] || COLORS.idle;
  const live = Math.max(state === 'speaking' ? botS : micS, state === 'idle' ? 0 : 0.05);
  const amp = 5 + live * (h * 0.38) + (state === 'confirming' ? 10 * Math.sin(ph * 3) ** 2 : 0) + (state === 'thinking' ? 6 : 0);
  for (let k = 0; k < 4; k++) {
    cx.beginPath(); const a = 0.9 - k * 0.2;
    for (let x = 0; x <= w; x += 3) {
      const t = x / w, env = Math.sin(Math.PI * t) ** 1.6;
      const y = h / 2 + Math.sin(t * (8 + k * 3) + ph * (1.6 + k * 0.4)) * amp * env * (1 - k * 0.2) + Math.sin(t * 23 - ph * 2) * amp * 0.12 * env;
      x ? cx.lineTo(x, y) : cx.moveTo(x, y);
    }
    cx.strokeStyle = `rgba(${col},${a})`; cx.lineWidth = k ? 1.4 : 2.8; cx.shadowColor = `rgba(${col},.85)`; cx.shadowBlur = k ? 0 : 20; cx.stroke();
  }
  cx.shadowBlur = 0; requestAnimationFrame(draw);
}
requestAnimationFrame(draw);

// ---------------- Wiring ----------------
$('startBtn').onclick = () => connect(true);
$('nomicBtn').onclick = () => connect(false);
$('stopBtn').onclick = () => teardown('Session ended by you');
$('trialBtn').onclick = () => startTrial(true);
$('keyGateTrial').onclick = () => { $('keyGate').close(); startTrial(true); };
$('keyGateSettings').onclick = () => { $('keyGate').close(); $('settingsBtn').click(); setTimeout(() => $('sKey').focus(), 50); };
$('trialLang').onchange = () => { if (rec) { try { rec.lang = $('trialLang').value; rec.stop(); } catch {} } };
$('typedForm').onsubmit = e => { e.preventDefault(); sendTyped($('typedInput').value); $('typedInput').value = ''; };
$('scenarioList').onclick = e => { const li = e.target.closest('li'); if (!li) return; if (connected) sendTyped(li.dataset.say); else toast('Start a live session first, then say this line (or tap it in no-mic mode).'); };
$('clearLog').onclick = () => { $('toolLog').innerHTML = '<div class="muted">Log cleared.</div>'; };
$('settingsBtn').onclick = () => { $('sName').value = seller.name; $('sGstin').value = seller.gstin; $('sState').value = seller.state; $('sAddr').value = seller.address; $('sUpi').value = seller.upi; $('sKey').value = sessionStorage.getItem('edgebots.byok') || ''; $('settings').showModal(); };
$('settings').addEventListener('close', () => {
  if ($('settings').returnValue !== 'save') return;
  seller = { ...seller, name: $('sName').value.trim() || SAMPLE_SELLER.name, gstin: $('sGstin').value.trim(), state: $('sState').value.trim() || 'Maharashtra', address: $('sAddr').value.trim(), upi: $('sUpi').value.trim() || SAMPLE_SELLER.upi };
  localStorage.setItem('edgebots.seller', JSON.stringify(seller));
  const k = $('sKey').value.trim(); k ? sessionStorage.setItem('edgebots.byok', k) : sessionStorage.removeItem('edgebots.byok');
  toast(connected ? 'Saved. Restart the session to apply seller changes.' : k ? 'Saved. Tap “Start live voice” for full Gemini Live with your key.' : 'Settings saved.');
});
renderLedger();
renderTrialBtn();
window.__edgebots = { gate, ledger, state: () => state, trialLeft: () => trialCounter.left(), trialIdle: () => !trialBusy && !ttsActive };
