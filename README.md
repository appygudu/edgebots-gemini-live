# EdgeBots Live: a voice-first billing agent for Indian solo sellers

**Bolo. EdgeBots karega, after you say "haan".**

EdgeBots Live is a real-time voice agent built on the **Gemini Live API**. A solo seller speaks in Hindi, English or Hinglish. EdgeBots drafts a GST invoice and reads it back out loud. Only after the seller says "haan" does it issue a real PDF invoice and a UPI payment request (QR code, `upi://` link and a WhatsApp/SMS message).

- **Live prototype:** https://edgebots-gemini-live.vercel.app
- **Source:** https://github.com/appygudu/edgebots-gemini-live
- **Hackathon:** Build with Google Gemini (Hack2Skill), PS 04: Open Innovation, Real-World Voice AI

---

## Judges' feedback, point by point

| Feedback | What we built | Where in the code |
|---|---|---|
| "a text planner rather than a real-time, voice-driven agentic workflow" | Full-duplex **Gemini Live** session: 16 kHz PCM mic streaming in, 24 kHz native audio streaming out, live input and output transcripts. Typing is only a fallback. | `src/app.js` (`connect`), `src/audio.js` |
| "live Gemini Live audio with **code-switching**" | The system instruction makes the agent mirror the user's language and Hindi/English mix. Read-back scripts are built in code in natural Hinglish (amounts in Indian format). Devanagari and Latin transcripts are both handled. | `src/app.js` (system instruction), `src/tools.js` (`invoiceReadback`, `paymentReadback`) |
| "**barge-in**" | `START_OF_ACTIVITY_INTERRUPTS` plus `serverContent.interrupted`: playback stops instantly (all queued audio sources are cancelled), the state pill flashes **Interrupted**, and the half-spoken turn is marked as cut. A correction such as "ruko, quantity teen kar do" creates a fresh draft, and the old one is discarded. | `src/audio.js` (`Player.interrupt`), `src/app.js` |
| "wire **actual tool execution** for invoices and payments" | Six function-calling tools run in the browser: `draft_gst_invoice`, `confirm_and_issue_invoice` (real GST maths and a real **PDF** with an invoice number in the EB/2026-27/0001 series), `draft_payment_request`, `confirm_and_send_payment_request` (real UPI deep link, scannable QR, WhatsApp/SMS share links, ledger entry), `cancel_pending_draft`, `get_ledger`. | `src/tools.js`, `src/core.js` |
| "enforce **spoken read-back before any financial action**" | A **SafetyGate state machine in code**, not just in the prompt. See below. | `src/core.js` (`SafetyGate`), `src/app.js` (`maybeMarkReadback`) |

## The spoken read-back gate (enforced in code)

```
 draft_* tool ──► AWAITING_READBACK ──(Gemini's own audio transcript contains the exact ₹ total
                                       and the turn ends or asks "haan ya nahi?")──►
 AWAITING_SPOKEN_CONFIRMATION ──(a NEW user utterance after the read-back is classified as "yes")──►
 confirm_* tool allowed ──► invoice PDF issued / payment request created ──► gate closes
```

- A `confirm_*` call is **rejected** unless every one of these holds:
  1. a draft exists, and its draft id and kind match;
  2. the model's **output transcription** actually contained the total;
  3. the user then said something that the classifier reads as yes (`haan`, `ha ji`, `theek hai`, `bhej do`, `yes`, `हाँ` …).
- "No" always wins. `nahi`, `ruko`, `cancel` and `change` block the action.
- An interruption during the read-back does not count as consent.
- **Echo guard:** if the "user" transcript is just EdgeBots hearing the tail of its own voice (for example "Haan ya nahi?"), it is ignored.
- Rejections return `nothing_was_issued` / `nothing_was_sent` with a `tell_user` line, so the model cannot claim success.
- The UI shows an **Awaiting Spoken Confirmation** lock badge, and the QR code stays blurred until confirmation.

## Architecture

```
┌──────────────── Browser (mobile friendly) ─────────────────┐
│ Mic ─► AudioWorklet (16 kHz PCM16, 40 ms) ─┐               │
│                                            ▼               │
│                          @google/genai  ai.live.connect    │◄──── WebSocket ────► Gemini Live API
│ Speaker ◄─ 24 kHz player (instant stop) ◄──┘  (v1alpha)    │      gemini-4-live → 3.1-flash-live →
│                                                            │      2.5-flash-native-audio (fallback)
│ Tool calls ─► SafetyGate ─► tools.js                       │
│                  │           ├─ GST engine (CGST/SGST/IGST)│
│                  │           ├─ jsPDF invoice + ID series  │
│                  │           ├─ UPI link + QR + WhatsApp   │
│                  │           └─ ledger (localStorage)      │
│ UI: waveform · state pill · gate steps · cards · tool log  │
└───────────────┬────────────────────────────────────────────┘
                │ POST /api/token (origin check + rate limit)
                ▼
     Vercel function api/token.js ─► authTokens.create (single-use, short-lived
                                     ephemeral token; the API key never reaches the browser)
```

## What is real and what is not (honesty)

- **Real:** Gemini Live voice, barge-in, tool calls, GST arithmetic, the PDF invoice, a valid `upi://pay` link and a scannable QR code, the ledger.
- **Sample data:** the seller "Meera Handlooms (sample seller)" and its GSTIN are placeholders. You can edit them in Settings.
- **Not done:** no GST portal filing or e-invoice IRN, and **no money moves**. The QR and the link ask the customer to pay the seller's UPI ID. WhatsApp is a tap-to-share link. Razorpay is not wired in because no sandbox keys were configured, so we do not claim it.

## Run it

```bash
npm install
npm run build        # bundles src/ → public/app.bundle.js
npm test             # GST maths, amount-in-words, classifier, gate sequence, UPI link
npx vercel dev       # serves public/ + api/token.js
```

- **Server key:** set `GEMINI_API_KEY` in Vercel → Project → Settings → Environment Variables. Optional: set `LIVE_MODELS` (comma-separated).
- **Bring your own key:** open ⚙ Settings in the app. The key stays in `sessionStorage` for that tab only.
- **No microphone?** Use "Start without mic". It runs the same Live session with typed turns and spoken replies.

## Try these lines

1. "Ramesh Kumar ke liye invoice bana do. Do silk sarees, pandrah sau each, GST paanch percent."
2. While it reads back: "Ruko ruko! Quantity teen kar do." (barge-in)
3. "Haan, theek hai. Issue kar do."
4. "Ab Ramesh ko UPI payment request bhejo." Then: "Haan, bhej do."
5. "Aaj kitna payment pending hai?"

## Stack

Gemini Live API (`@google/genai`), Web Audio API and AudioWorklet, jsPDF, qrcode, esbuild, Vercel (static site + one serverless function). No framework and no database.

MIT licence. Built by Apoorva Sharma for EdgeBefore.
