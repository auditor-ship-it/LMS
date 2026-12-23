import test from 'node:test';
import assert from 'node:assert/strict';
import { calcRefund, calcError } from './refundCalc.js';

test('RC-1 formula: 100000 bills, 2000 TDS, SD 30000, transport 5000, received 98000', () => {
  const c = calcRefund({ sdAmount: '30000', totalBillsInvoice: '100000', tdsDeducted: '2000', transport: '5000', totalInvoiceReceived: '98000' });
  assert.equal(c.netPayable, 98000);
  assert.equal(c.totalReceived, 133000);
  assert.equal(c.refund, 35000);
});
test('RC-2 inactive until one of the four inputs is filled', () => {
  assert.equal(calcRefund({ sdAmount: '30000' }).active, false);
  assert.equal(calcRefund({ sdAmount: '30000', tdsDeducted: '0' }).active, true);
});
test('RC-3 blank inputs count as 0, rounding to 2dp', () => {
  const c = calcRefund({ sdAmount: '100.10', totalBillsInvoice: '0.2' });
  assert.equal(c.refund, 99.9);
});
test('RC-4 negative refund and missing SD are errors', () => {
  assert.match(calcError({ sdAmount: '10', totalBillsInvoice: '500' }), /negative/);
  assert.match(calcError({ totalBillsInvoice: '500' }), /SD Amount/);
  assert.equal(calcError({ sdAmount: '10' }), '');
});
