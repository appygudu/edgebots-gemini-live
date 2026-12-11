import test from 'node:test'; import assert from 'node:assert/strict';
import { computeInvoice, SafetyGate, classifyConfirmation, upiLink, rupeesInWords, SAMPLE_SELLER } from '../src/core.js';
test('intra-state CGST+SGST', () => {
  const inv = computeInvoice({ seller: SAMPLE_SELLER, buyer: { name: 'Ramesh', state: 'Maharashtra' }, items: [{ description: 'Silk saree', quantity: 2, unit_price: 1500, gst_rate: 5, hsn_sac: '5007' }] });
  assert.equal(inv.taxable, 3000); assert.equal(inv.cgst, 75); assert.equal(inv.sgst, 75); assert.equal(inv.igst, 0); assert.equal(inv.total, 3150);
});
test('inter-state IGST', () => {
  const inv = computeInvoice({ seller: SAMPLE_SELLER, buyer: { name: 'Anita', state: 'Karnataka' }, items: [{ quantity: 3, unit_price: 999, gst_rate: 12 }] });
  assert.equal(inv.igst, 359.64); assert.equal(inv.cgst, 0); assert.equal(inv.total, 3357);
});
test('bad GST slab rejected', () => assert.throws(() => computeInvoice({ seller: SAMPLE_SELLER, buyer: { name: 'X' }, items: [{ quantity: 1, unit_price: 1, gst_rate: 7 }] })));
test('amount in words', () => assert.equal(rupeesInWords(3150), 'Rupees Three Thousand One Hundred Fifty Only'));
test('confirmation classifier', () => {
  for (const s of ['haan bhej do', 'Yes, confirm', 'theek hai kar do', 'हाँ कर दो', 'ji haan']) assert.equal(classifyConfirmation(s), 'affirm', s);
  for (const s of ['nahi ruko', 'wait, quantity change karo', 'no', 'मत भेजो']) assert.equal(classifyConfirmation(s), 'deny', s);
  assert.equal(classifyConfirmation('Ramesh ka number kya hai'), 'unclear');
});
test('gate blocks until read-back and spoken yes', () => {
  const g = new SafetyGate(); const d = g.openDraft('invoice', {}, 'script');
  assert.equal(g.check('invoice', d.id).ok, false); // no read-back yet
  g.hearUser('haan'); assert.equal(g.check('invoice', d.id).ok, false); // yes before read-back is ignored
  g.markReadbackSpoken(); assert.equal(g.check('invoice', d.id).ok, false); // no answer yet
  g.hearUser('ruko, quantity 3 karo'); assert.equal(g.check('invoice', d.id).ok, false);
  g.hearUser('haan, bhej do'); assert.equal(g.check('payment', d.id).ok, false); // wrong kind
  assert.equal(g.check('invoice', 'DRAFT-X').ok, false); // wrong id
  assert.equal(g.check('invoice', d.id).ok, true);
});
test('upi link', () => assert.match(upiLink({ vpa: 'a.b@okaxis', payee: 'Meera', amount: 3150, note: 'INV 1' }), /^upi:\/\/pay\?pa=a\.b%40okaxis&pn=Meera&am=3150\.00&cu=INR/));
