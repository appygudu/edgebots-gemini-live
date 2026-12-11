// Tool declarations shared by Gemini Live (browser) and the free-trial endpoint (server). No dependencies.
export const T = { S: 'STRING', N: 'NUMBER', O: 'OBJECT', A: 'ARRAY' };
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
