import test from 'node:test';
import assert from 'node:assert/strict';
import { computeRefundBreakdown } from './refunds.service.js';

test('RB-1 formula matches the form: SD 30000, bills 100000, TDS 2000, transport 5000, received 98000', () => {
  const b = computeRefundBreakdown({ invoiceAmount: '30000', totalBillsInvoice: '100000', tdsDeducted: '2000', transport: '5000', totalInvoiceReceived: '98000' });
  assert.equal(b.netPayable, 98000);
  assert.equal(b.totalReceived, 133000);
  assert.equal(b.refund, 35000);
});
test('RB-2 no calculation inputs -> null (hand-typed refund)', () => {
  assert.equal(computeRefundBreakdown({ invoiceAmount: '30000' }), null);
});
test('RB-3 commas and blanks are tolerated', () => {
  const b = computeRefundBreakdown({ invoiceAmount: '1,000', totalBillsInvoice: '200' });
  assert.equal(b.refund, 800);
});
