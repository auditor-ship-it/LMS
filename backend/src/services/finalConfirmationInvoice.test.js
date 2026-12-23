import test from 'node:test';
import assert from 'node:assert/strict';
import { finalConfirmationInvoiceBlockers } from './offlease.service.js';

const row = (o) => ({ key: 'repairEstimate', label: 'Repair Estimate (Inspection)', clientApproval: '', invoiceRaised: false, invoiceFileUrl: '', paymentReceived: '', ...o });

test('FCI-1 nothing ticked never blocks', () => {
  assert.deepEqual(finalConfirmationInvoiceBlockers([row({ clientApproval: 'No' }), row({ clientApproval: 'Yes' })]), []);
});
test('FCI-2 ticked PI blocks until the PI is uploaded', () => {
  assert.equal(finalConfirmationInvoiceBlockers([row({ clientApproval: 'No', invoiceRaised: true })]).length, 1);
  assert.equal(finalConfirmationInvoiceBlockers([row({ clientApproval: 'No', invoiceRaised: true, paymentReceived: 'Yes' })]).length, 1);
  assert.equal(finalConfirmationInvoiceBlockers([row({ clientApproval: 'No', invoiceRaised: true, invoiceFileUrl: 'https://x/y' })]).length, 0);
});
test('FCI-3 ticked Tax blocks until the invoice is uploaded; payment is not asked', () => {
  assert.equal(finalConfirmationInvoiceBlockers([row({ clientApproval: 'Yes', invoiceRaised: true })]).length, 1);
  assert.equal(finalConfirmationInvoiceBlockers([row({ clientApproval: 'Yes', invoiceRaised: true, invoiceFileUrl: 'https://x/y' })]).length, 0);
});
test('FCI-4 a PI row is not released by a Payment Received flag alone', () => {
  assert.equal(finalConfirmationInvoiceBlockers([row({ clientApproval: 'No', invoiceRaised: true, paymentReceived: 'Yes' })]).length, 1);
});
test('FCI-5 bad input is safe', () => {
  assert.deepEqual(finalConfirmationInvoiceBlockers(null), []);
  assert.deepEqual(finalConfirmationInvoiceBlockers([null, undefined]), []);
});

import { _fcStampTicks } from './offlease.service.js';

test('FCI-6 a newly ticked PI row is stamped with who/when and a Sending status', () => {
  const out = _fcStampTicks([row({ clientApproval: 'No' })], [row({ clientApproval: 'No', invoiceRaised: true })], 'a@x.in');
  assert.equal(out[0].invoiceRaisedBy, 'a@x.in');
  assert.ok(out[0].invoiceRaisedAt);
  assert.equal(out[0].invoiceMailStatus, 'Sending…');
});
test('FCI-7 unticking clears the stamp and mail status', () => {
  const ticked = row({ clientApproval: 'No', invoiceRaised: true, invoiceRaisedAt: 't', invoiceRaisedBy: 'a', invoiceMailStatus: 'Sent' });
  const out = _fcStampTicks([ticked], [{ ...ticked, invoiceRaised: false }], 'a@x.in');
  assert.equal(out[0].invoiceRaisedAt, undefined);
  assert.equal(out[0].invoiceMailStatus, undefined);
});
test('FCI-8 an already-stamped row is never re-stamped (outbox replay)', () => {
  const ticked = row({ clientApproval: 'No', invoiceRaised: true, invoiceRaisedAt: 'OLD', invoiceRaisedBy: 'first', invoiceMailStatus: 'Sent' });
  const out = _fcStampTicks([row({ clientApproval: 'No' })], [ticked], 'second@x.in');
  assert.equal(out[0].invoiceRaisedAt, 'OLD');
  assert.equal(out[0].invoiceRaisedBy, 'first');
  assert.equal(out[0].invoiceMailStatus, 'Sent');
});

test('FCI-9 every tick / untick / upload / payment change is appended to the row history', () => {
  const t0 = row({ clientApproval: 'No' });
  const t1 = _fcStampTicks([t0], [{ ...t0, invoiceRaised: true }], 'a@x.in');
  assert.deepEqual(t1[0].invoiceHistory.map((h) => h.event), ['PI raised (box ticked)']);
  const t2 = _fcStampTicks(t1, [{ ...t1[0], invoiceFileUrl: 'https://f', paymentReceived: 'Yes' }], 'acc@x.in');
  assert.deepEqual(t2[0].invoiceHistory.map((h) => h.event), ['PI raised (box ticked)', 'PI file uploaded', 'Payment Received: Yes']);
  const t3 = _fcStampTicks(t2, [{ ...t2[0], invoiceRaised: false }], 'a@x.in');
  assert.equal(t3[0].invoiceHistory.length, 4);
  assert.equal(t3[0].invoiceHistory[3].event, 'PI box unticked');
  assert.equal(t3[0].invoiceRaisedAt, undefined);
});
test('FCI-10 history is server-owned: a client cannot shorten or rewrite it', () => {
  const t1 = _fcStampTicks([row({ clientApproval: 'No' })], [row({ clientApproval: 'No', invoiceRaised: true })], 'a@x.in');
  const t2 = _fcStampTicks(t1, [{ ...t1[0], invoiceHistory: [] }], 'a@x.in');
  assert.equal(t2[0].invoiceHistory.length, 1);
});
