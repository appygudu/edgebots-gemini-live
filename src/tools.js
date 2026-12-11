// Gemini Live tool declarations + browser-side executors (invoice PDF, UPI QR, ledger).
import { jsPDF } from 'jspdf';
import QRCode from 'qrcode';
import { computeInvoice, upiLink, inr, stateCode } from './core.js';

const T = { S: 'STRING', N: 'NUMBER', O: 'OBJECT', A: 'ARRAY' };
export const DECLARATIONS = [
  { name: 'draft_gst_invoice',
    description: 'STEP 1 of 2 for invoices. Builds a GST invoice DRAFT (state PENDING_CONFIRMATION). Does NOT issue anything. Returns draft_id and a read_back_script that you MUST speak to the user, then wait for their spoken yes/no. Call again with corrected values if the user changes anything.',
    parameters: { type: T.O, properties: {
      buyer_name: { type: T.S, description: 'Customer name, in Latin script (e.g. "Ramesh Kumar")' },
      buyer_phone: { type: T.S, description: 'Customer mobile, optional' },
      buyer_state: { type: T.S, description: 'Customer state for place of supply, e.g. Maharashtra, Karnataka. Omit if same as seller.' },
      buyer_gstin: { type: T.S, description: 'Customer GSTIN if B2B, optional' },
      items: { type: T.A, items: { type: T.O, properties: {
        description: { type: T.S }, quantity: { type: T.N }, unit_price: { type: T.N, description: 'Price per unit in rupees, before GST' },
        gst_rate: { type: T.N, description: 'GST % slab: 0, 3, 5, 12, 18, 28 or 40. Default 5 for textiles/apparel if unsure, and mention it in read-back.' },
        hsn_sac: { type: T.S, description: 'HSN/SAC code if known, e.g. 5007 silk sarees, 6109 T-shirts' } }, required: ['description', 'quantity', 'unit_price'] } },
    }, required: ['buyer_name', 'items'] } },
  { name: 'confirm_and_issue_invoice',
    description: 'STEP 2 of 2 for invoices. Issues the GST invoice PDF. ONLY call after you spoke the read-back AND the user then clearly said yes (haan / confirm / kar do). The app independently verifies the read-back and the spoken yes and will REJECT the call otherwise.',
    parameters: { type: T.O, properties: { draft_id: { type: T.S }, user_confirmation_words: { type: T.S, description: 'Exact words the user said to confirm' } }, required: ['draft_id', 'user_confirmation_words'] } },
  { name: 'draft_payment_request',
    description: 'STEP 1 of 2 for payments. Prepares a UPI payment request DRAFT (PENDING_CONFIRMATION) for a customer. Use invoice_id to bill an issued invoice. Returns a read_back_script you MUST speak, then wait for spoken yes/no.',
    parameters: { type: T.O, properties: {
      customer_name: { type: T.S }, amount: { type: T.N, description: 'Rupees. Omit when invoice_id is given.' },
      invoice_id: { type: T.S }, purpose: { type: T.S }, customer_phone: { type: T.S } }, required: ['customer_name'] } },
  { name: 'confirm_and_send_payment_request',
    description: 'STEP 2 of 2 for payments. Finalises the UPI request: QR code, upi:// deep link, WhatsApp/SMS message, and logs it in the ledger. ONLY after read-back AND a clear spoken yes. The app verifies and REJECTS otherwise.',
    parameters: { type: T.O, properties: { draft_id: { type: T.S }, user_confirmation_words: { type: T.S } }, required: ['draft_id', 'user_confirmation_words'] } },
  { name: 'cancel_pending_draft', description: 'Cancel the current pending draft when the user says no / cancel.', parameters: { type: T.O, properties: { reason: { type: T.S } } } },
  { name: 'get_ledger', description: 'Read the seller ledger: issued invoices, payment requests and what is still unpaid.', parameters: { type: T.O, properties: {} } },
];

// ---------- Ledger (this browser only) ----------
const LKEY = 'edgebots.ledger.v1';
export const ledger = {
  all() { try { return JSON.parse(localStorage.getItem(LKEY) || '[]'); } catch { return []; } },
  save(rows) { localStorage.setItem(LKEY, JSON.stringify(rows.slice(-200))); },
  add(row) { const rows = this.all(); rows.push({ at: new Date().toISOString(), ...row }); this.save(rows); return row; },
  update(id, patch) { const rows = this.all().map(r => (r.id === id ? { ...r, ...patch } : r)); this.save(rows); },
  nextInvoiceNo() {
    const n = Number(localStorage.getItem('edgebots.invseq') || '0') + 1; localStorage.setItem('edgebots.invseq', String(n));
    const d = new Date(); const fy = d.getMonth() >= 3 ? d.getFullYear() : d.getFullYear() - 1;
    return `EB/${fy}-${String((fy + 1) % 100).padStart(2, '0')}/${String(n).padStart(4, '0')}`;
  },
  summary() {
    const rows = this.all(); const inv = rows.filter(r => r.type === 'invoice'); const pay = rows.filter(r => r.type === 'payment_request');
    const unpaid = pay.filter(p => p.status !== 'paid');
    return { invoices_issued: inv.length, payment_requests: pay.length, unpaid_count: unpaid.length,
      unpaid_total: unpaid.reduce((a, p) => a + Number(p.amount || 0), 0), latest: rows.slice(-5).reverse().map(r => ({ id: r.id, type: r.type, customer: r.customer, amount: r.amount, status: r.status })) };
  },
};

// ---------- Read-back scripts (built in code, so amounts are exact) ----------
const rs = n => `${Number(n).toLocaleString('en-IN')} rupaye`;
export function invoiceReadback(inv) {
  const items = inv.lines.map(l => `${l.quantity} × ${l.description} at ${rs(l.unit_price)}, GST ${l.gst_rate}%`).join('; ');
  const tax = inv.igst ? `IGST ${rs(inv.igst)}` : `CGST ${rs(inv.cgst)} plus SGST ${rs(inv.sgst)}`;
  return `Confirm kar lijiye: ${inv.buyer.name} ke liye GST invoice. ${items}. Taxable ${rs(inv.taxable)}, ${tax}, total ${rs(inv.total)}. Kya main yeh invoice issue kar doon? Haan ya nahi?`;
}
export function paymentReadback(p) {
  return `Confirm kar lijiye: ${p.customer} ko ${rs(p.amount)} ka UPI payment request jayega, UPI ID ${p.vpa} par${p.invoice_id ? `, invoice ${p.invoice_id} ke liye` : ''}. QR code aur WhatsApp message ready hoga. Kya main bhej doon? Haan ya nahi?`;
}

export function buildInvoiceDraft(args, seller) {
  return computeInvoice({ seller, buyer: { name: args.buyer_name, phone: args.buyer_phone, state: args.buyer_state || seller.state, gstin: args.buyer_gstin }, items: args.items, placeOfSupply: args.buyer_state || seller.state });
}

export function buildPaymentDraft(args, seller) {
  let amount = Number(args.amount); const invoice_id = args.invoice_id || '';
  if (invoice_id) { const inv = ledger.all().find(r => r.type === 'invoice' && r.id === invoice_id); if (inv) amount = inv.amount; else if (!(amount > 0)) throw new Error(`Invoice ${invoice_id} not found in the ledger`); }
  if (!(amount > 0)) throw new Error('Amount is required (or an issued invoice_id)');
  if (amount > 100000) throw new Error('Prototype limit: payment requests above ₹1,00,000 are blocked');
  return { customer: String(args.customer_name).trim(), phone: String(args.customer_phone || '').replace(/[^\d]/g, ''), amount: Math.round(amount * 100) / 100,
    invoice_id, purpose: args.purpose || (invoice_id ? `Invoice ${invoice_id}` : 'Order payment'), vpa: seller.upi, payee: seller.name.replace(/\s*\(.*\)\s*/, '') };
}

export async function finalisePayment(p) {
  const ref = 'EBP' + Date.now().toString(36).toUpperCase();
  const link = upiLink({ vpa: p.vpa, payee: p.payee, amount: p.amount, note: p.purpose, ref });
  const qr = await QRCode.toDataURL(link, { margin: 1, width: 360, errorCorrectionLevel: 'M', color: { dark: '#0b1020', light: '#ffffff' } });
  const msg = `Namaste ${p.customer} ji, ${p.payee} se ${inr(p.amount)} ka payment request (${p.purpose}). UPI ID: ${p.vpa}. Is link se pay karein: ${link} — Dhanyavaad!`;
  const intl = p.phone ? (p.phone.length === 10 ? '91' + p.phone : p.phone) : '';
  const wa = `https://wa.me/${intl}?text=${encodeURIComponent(msg)}`;
  const sms = `sms:${p.phone ? '+' + intl : ''}?body=${encodeURIComponent(msg)}`;
  ledger.add({ id: ref, type: 'payment_request', customer: p.customer, amount: p.amount, status: 'requested', invoice_id: p.invoice_id, link });
  if (p.invoice_id) ledger.update(p.invoice_id, { status: 'payment requested' });
  return { ref, link, qr, msg, wa, sms };
}

// ---------- GST invoice PDF ----------
const rp = n => 'Rs. ' + Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const num = n => Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const latin = s => String(s || '').replace(/[^\x20-\x7E]/g, '').trim() || '-';
export function invoicePdf(inv, invoiceNo) {
  const doc = new jsPDF({ unit: 'pt', format: 'a4' }); const W = 595, M = 40; let y = 0;
  // Header band
  doc.setFillColor(11, 16, 32); doc.rect(0, 0, W, 92, 'F');
  doc.setFillColor(255, 122, 26); doc.rect(0, 92, W, 3, 'F');
  doc.setTextColor(255); doc.setFont('helvetica', 'bold'); doc.setFontSize(22); doc.text('TAX INVOICE', M, 46);
  doc.setFont('helvetica', 'normal'); doc.setFontSize(9); doc.setTextColor(190, 198, 220);
  doc.text('Issued by voice with EdgeBots after a spoken read-back and the seller\'s "yes"', M, 64);
  doc.setTextColor(255); doc.setFont('helvetica', 'bold'); doc.setFontSize(11); doc.text(invoiceNo, W - M, 42, { align: 'right' });
  doc.setFont('helvetica', 'normal'); doc.setFontSize(9); doc.setTextColor(190, 198, 220);
  doc.text(`Date: ${new Date().toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })}`, W - M, 58, { align: 'right' });
  doc.text(inv.supply_type, W - M, 72, { align: 'right' });
  y = 124; doc.setTextColor(17, 24, 39);
  const col = (title, lines, x) => { doc.setFont('helvetica', 'bold'); doc.setFontSize(8); doc.setTextColor(255, 122, 26); doc.text(title, x, y); doc.setTextColor(17, 24, 39);
    lines.filter(Boolean).forEach((l, i) => { doc.setFont('helvetica', i ? 'normal' : 'bold'); doc.setFontSize(i ? 9 : 11); doc.text(latin(l), x, y + 16 + i * 13); }); };
  col('SOLD BY', [inv.seller.name, inv.seller.address, `GSTIN: ${inv.seller.gstin || 'Unregistered'}`, `State: ${inv.seller.state} (code ${stateCode(inv.seller.state)})`], M);
  col('BILL TO', [inv.buyer.name, inv.buyer.phone ? `Phone: ${inv.buyer.phone}` : '', inv.buyer.gstin ? `GSTIN: ${inv.buyer.gstin}` : 'Unregistered buyer (B2C)', `Place of supply: ${inv.place_of_supply} (code ${stateCode(inv.place_of_supply)})`], W / 2 + 10);
  y += 82;
  const cols = [['#', M + 6, 'l'], ['Description', M + 24, 'l'], ['HSN/SAC', M + 200, 'l'], ['Qty', M + 268, 'r'], ['Rate', M + 330, 'r'], ['Taxable', M + 398, 'r'], ['GST', M + 432, 'r'], ['Tax', M + 470, 'r'], ['Amount', W - M - 6, 'r']];
  doc.setFillColor(243, 244, 246); doc.roundedRect(M, y - 13, W - 2 * M, 22, 4, 4, 'F'); doc.setFont('helvetica', 'bold'); doc.setFontSize(8.5); doc.setTextColor(75, 85, 99);
  cols.forEach(([t, x, a]) => doc.text(t, x, y + 2, a === 'r' ? { align: 'right' } : undefined));
  y += 24; doc.setFont('helvetica', 'normal'); doc.setTextColor(17, 24, 39); doc.setFontSize(9);
  inv.lines.forEach((l, i) => {
    const tax = l.cgst + l.sgst + l.igst;
    const vals = [String(i + 1), latin(l.description).slice(0, 32), l.hsn || '-', String(l.quantity), num(l.unit_price), num(l.taxable), l.gst_rate + '%', num(tax), num(l.taxable + tax)];
    vals.forEach((v, j) => doc.text(v, cols[j][1], y, cols[j][2] === 'r' ? { align: 'right' } : undefined));
    doc.setDrawColor(235); doc.line(M, y + 8, W - M, y + 8); y += 22;
  });
  y += 6;
  const tot = [['Taxable value', inv.taxable]];
  if (inv.igst) tot.push(['IGST', inv.igst]); else { tot.push(['CGST', inv.cgst]); tot.push(['SGST', inv.sgst]); }
  if (inv.round_off) tot.push(['Round off', inv.round_off]);
  const bx = W - M - 210; doc.setFontSize(9.5);
  tot.forEach(([k, v]) => { doc.setTextColor(75, 85, 99); doc.text(k, bx, y); doc.setTextColor(17, 24, 39); doc.text(rp(v), W - M - 6, y, { align: 'right' }); y += 16; });
  doc.setFillColor(11, 16, 32); doc.roundedRect(bx - 10, y - 6, 220, 30, 6, 6, 'F');
  doc.setTextColor(255); doc.setFont('helvetica', 'bold'); doc.setFontSize(12); doc.text('Total', bx, y + 13); doc.text(rp(inv.total), W - M - 6, y + 13, { align: 'right' });
  y += 46; doc.setTextColor(17, 24, 39); doc.setFont('helvetica', 'bold'); doc.setFontSize(9); doc.text('Amount in words', M, y);
  doc.setFont('helvetica', 'normal'); doc.text(inv.total_in_words, M, y + 13);
  y += 40; doc.setDrawColor(230); doc.line(M, y, W - M, y); y += 16;
  doc.setFontSize(8.5); doc.setTextColor(75, 85, 99);
  doc.text('Payment: UPI to ' + latin(inv.seller.upi || '-') + '   |   This invoice was confirmed by voice (two-step draft and confirm).', M, y);
  y += 14; doc.setFontSize(7.5); doc.setTextColor(140);
  doc.text(doc.splitTextToSize('Prototype for the Build with Google Gemini hackathon. Seller details are sample data unless changed in Settings. EdgeBots does not file returns on the GST portal and does not move money.', W - 2 * M), M, y);
  doc.setFontSize(8); doc.setTextColor(170); doc.text('EdgeBots by EdgeBefore', W - M, 820, { align: 'right' }); doc.text('Computer-generated invoice', M, 820);
  return doc.output('blob');
}
