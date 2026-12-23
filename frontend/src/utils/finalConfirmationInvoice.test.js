import test from 'node:test';
import assert from 'node:assert/strict';
import { invoiceBlockers } from './finalConfirmationInvoice.js';

const row = (o) => ({ key: 'repairEstimate', label: 'Repair', clientApproval: '', invoiceRaised: false, invoiceFileUrl: '', paymentReceived: '', ...o });

test('unticked rows never block', () => {
  assert.deepEqual(invoiceBlockers([row({ clientApproval: 'No' }), row({ clientApproval: 'Yes' })]), []);
});
test('PI needs the upload, not a payment flag', () => {
  assert.equal(invoiceBlockers([row({ clientApproval: 'No', invoiceRaised: true })]).length, 1);
  assert.equal(invoiceBlockers([row({ clientApproval: 'No', invoiceRaised: true, invoiceFileUrl: 'https://x/y' })]).length, 0);
});
test('Tax needs the upload', () => {
  assert.equal(invoiceBlockers([row({ clientApproval: 'Yes', invoiceRaised: true })]).length, 1);
  assert.equal(invoiceBlockers([row({ clientApproval: 'Yes', invoiceRaised: true, invoiceFileUrl: 'u' })]).length, 0);
});
