// Pure logic: GST maths, UPI links and the two-step spoken read-back safety gate.
// No DOM here, so it is unit-tested in Node (see tests/).

export const STATES = {
  'andhra pradesh': '37', 'arunachal pradesh': '12', assam: '18', bihar: '10', chhattisgarh: '22', delhi: '07', goa: '30',
  gujarat: '24', haryana: '06', 'himachal pradesh': '02', 'jammu and kashmir': '01', jharkhand: '20', karnataka: '29',
  kerala: '32', ladakh: '38', 'madhya pradesh': '23', maharashtra: '27', manipur: '14', meghalaya: '17', mizoram: '15',
  nagaland: '13', odisha: '21', puducherry: '34', punjab: '03', rajasthan: '08', sikkim: '11', 'tamil nadu': '33',
  telangana: '36', tripura: '16', 'uttar pradesh': '09', uttarakhand: '05', 'west bengal': '19', chandigarh: '04',
};
export const normState = s => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
export const stateCode = s => STATES[normState(s)] || '--';

const r2 = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
export const inr = n => '₹' + Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const ONES = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen',
  'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
function two(n) { return n < 20 ? ONES[n] : TENS[Math.floor(n / 10)] + (n % 10 ? ' ' + ONES[n % 10] : ''); }
function three(n) { const h = Math.floor(n / 100), r = n % 100; return (h ? ONES[h] + ' Hundred' + (r ? ' ' : '') : '') + (r ? two(r) : ''); }
export function rupeesInWords(amount) {
  let n = Math.floor(amount); const paise = Math.round((amount - n) * 100);
  if (n === 0 && !paise) return 'Zero Rupees Only';
  const parts = [];
  const crore = Math.floor(n / 1e7); n %= 1e7; const lakh = Math.floor(n / 1e5); n %= 1e5;
  const thou = Math.floor(n / 1e3); n %= 1e3;
  if (crore) parts.push(two(crore) + ' Crore'); if (lakh) parts.push(two(lakh) + ' Lakh');
  if (thou) parts.push(two(thou) + ' Thousand'); if (n) parts.push(three(n));
  return 'Rupees ' + (parts.join(' ') || 'Zero') + (paise ? ' and ' + two(paise) + ' Paise' : '') + ' Only';
}

export const ALLOWED_RATES = [0, 0.25, 3, 5, 12, 18, 28, 40];

export function computeInvoice({ seller, buyer, items, placeOfSupply }) {
  if (!buyer || !String(buyer.name || '').trim()) throw new Error('Buyer name is required');
  if (!Array.isArray(items) || !items.length) throw new Error('At least one item is required');
  const sellerState = normState(seller.state);
  const pos = normState(placeOfSupply || buyer.state || seller.state);
  const intra = pos === sellerState;
  const lines = items.map((it, i) => {
    const qty = Number(it.quantity), price = Number(it.unit_price);
    const rate = it.gst_rate === undefined || it.gst_rate === null ? 5 : Number(it.gst_rate);
    if (!(qty > 0)) throw new Error(`Item ${i + 1}: quantity must be more than 0`);
    if (!(price >= 0)) throw new Error(`Item ${i + 1}: unit price is invalid`);
    if (!ALLOWED_RATES.includes(rate)) throw new Error(`Item ${i + 1}: GST rate ${rate}% is not a valid Indian GST slab`);
    const taxable = r2(qty * price);
    const tax = r2(taxable * rate / 100);
    return {
      description: String(it.description || 'Item').slice(0, 80), hsn: String(it.hsn_sac || '').slice(0, 10),
      quantity: qty, unit_price: r2(price), gst_rate: rate, taxable,
      cgst: intra ? r2(tax / 2) : 0, sgst: intra ? r2(tax / 2) : 0, igst: intra ? 0 : tax,
    };
  });
  const sum = k => r2(lines.reduce((a, l) => a + l[k], 0));
  const taxable = sum('taxable'), cgst = sum('cgst'), sgst = sum('sgst'), igst = sum('igst');
  const exact = r2(taxable + cgst + sgst + igst);
  const total = Math.round(exact);
  return {
    seller, buyer: { name: String(buyer.name).trim(), phone: buyer.phone || '', state: buyer.state || seller.state, gstin: buyer.gstin || '' },
    place_of_supply: placeOfSupply || buyer.state || seller.state, supply_type: intra ? 'Intra-state (CGST + SGST)' : 'Inter-state (IGST)',
    lines, taxable, cgst, sgst, igst, round_off: r2(total - exact), total, total_in_words: rupeesInWords(total),
  };
}

export function upiLink({ vpa, payee, amount, note, ref }) {
  if (!/^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z]{2,64}$/.test(vpa || '')) throw new Error('Seller UPI ID looks invalid');
  const p = new URLSearchParams({ pa: vpa, pn: payee, am: Number(amount).toFixed(2), cu: 'INR', tn: String(note || '').slice(0, 60) });
  if (ref) p.set('tr', ref);
  return 'upi://pay?' + p.toString().replace(/\+/g, '%20');
}

// ---------- Spoken confirmation detection (Hindi, Hinglish, English) ----------
const YES = /\b(haan|haa|han|haan ?ji|ji haan|yes|yeah|yep|confirm(ed)?|kar do|kardo|karo|bhej do|bhejdo|bhejo|theek hai|thik hai|thik h|ok(ay)?|done|go ahead|sahi hai|bilkul|pakka|proceed|issue it|send it|chalega)\b|हाँ|हां|ठीक है|कर दो|भेज दो|बिल्कुल|सही है|पक्का/i;
const NO = /\b(nahi|nahin|nhi|na|no|nope|mat|ruko|ruk|wait|stop|cancel|galat|change|badlo|badal|don'?t|not yet|abhi nahi)\b|नहीं|मत|रुको|रुक|गलत|बदलो/i;
export function classifyConfirmation(text) {
  const t = String(text || '').trim();
  if (!t) return 'none';
  if (NO.test(t)) return 'deny';
  if (YES.test(t)) return 'affirm';
  return 'unclear';
}

// ---------- The safety gate: draft -> read-back -> spoken confirmation -> execute ----------
export class SafetyGate {
  constructor() { this.pending = null; this.listeners = new Set(); this.seq = 0; }
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit() { for (const fn of this.listeners) fn(this.snapshot()); }
  snapshot() { return this.pending ? { ...this.pending } : null; }
  openDraft(kind, data, readback) {
    const id = (kind === 'invoice' ? 'DRAFT-INV-' : 'DRAFT-PAY-') + (++this.seq) + '-' + Math.random().toString(36).slice(2, 6).toUpperCase();
    this.pending = { id, kind, data, readback, status: 'AWAITING_READBACK', readbackDone: false, userUtterance: '', verdict: 'none', createdAt: Date.now() };
    this.emit();
    return this.pending;
  }
  // Called when the model has finished speaking after the draft result (turn complete, not interrupted).
  markReadbackSpoken() {
    if (this.pending && !this.pending.readbackDone) { this.pending.readbackDone = true; this.pending.status = 'AWAITING_SPOKEN_CONFIRMATION'; this.emit(); }
  }
  // Every finished user utterance (mic transcription or typed fallback) is fed here.
  hearUser(text, via = 'voice') {
    if (!this.pending || !this.pending.readbackDone) return;
    this.pending.userUtterance = String(text).trim();
    this.pending.via = via;
    this.pending.verdict = classifyConfirmation(text);
    if (this.pending.verdict === 'affirm') this.pending.status = 'CONFIRMED_BY_USER';
    else if (this.pending.verdict === 'deny') this.pending.status = 'DECLINED_BY_USER';
    this.emit();
  }
  // Code-level enforcement used by confirm_* tools. Returns {ok, reason}.
  check(kind, draftId) {
    const p = this.pending;
    if (!p) return { ok: false, reason: 'No pending draft. Create a draft first, read it back, and get a spoken yes.' };
    if (p.kind !== kind) return { ok: false, reason: `The pending draft is a ${p.kind} draft, not a ${kind} draft.` };
    if (draftId && draftId !== p.id) return { ok: false, reason: `draft_id ${draftId} does not match the pending draft ${p.id}.` };
    if (!p.readbackDone) return { ok: false, reason: 'Read-back not finished. Speak the read_back_script to the user first, then wait for their answer.' };
    if (p.verdict === 'deny') return { ok: false, reason: `The user declined or asked for a change ("${p.userUtterance}"). Ask what to change and create a new draft.` };
    if (p.verdict !== 'affirm') return { ok: false, reason: 'No explicit spoken confirmation heard after the read-back. Ask: "Kya main confirm kar doon? Haan ya nahi?" and wait.' };
    return { ok: true };
  }
  close(status = 'EXECUTED') { if (this.pending) { this.pending.status = status; const p = this.pending; this.pending = null; this.emit(); return p; } return null; }
}

export const SAMPLE_SELLER = {
  name: 'Meera Handlooms (sample seller)', gstin: '27ABCDE1234F1Z5', state: 'Maharashtra',
  address: 'Shop 4, Sample Market, Pune, Maharashtra', upi: 'meerahandlooms@okaxis', phone: '',
};
