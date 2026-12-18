import test from 'node:test';
import assert from 'node:assert/strict';
import { zeroRefundPaymentPatch, isZeroRefundContainer, OL_STAGE_INFO } from './offlease.service.js';

const S6 = OL_STAGE_INFO[11], S7 = OL_STAGE_INFO[8];
const mk = (over = {}) => { const r = new Array(420).fill(''); r[S6.statusCol] = 'Completed'; for (const [k, v] of Object.entries(over)) r[k] = v; return r; };
const H = ['Full Amount', 'Amount to Payment', 'HOD Approval Status', 'Accounts Approval Status', 'CEO Approval Status', 'Container No'];
H[1] = 'Amount to Pay';
const bill = (pay, st = 'Skipped', c = 'ABCU1') => [pay === null ? '' : pay, pay, st, st, st, c];

test('ZR-1: Stage 6 done, Stage 7 untouched -> Stage 7 completed with VR+UTR', () => {
  const p = zeroRefundPaymentPatch(mk(), 'T');
  assert.equal(p[`row.${S7.statusCol}`], 'Completed');
  assert.equal(p['row.348'], 'Completed');
  assert.ok(p['row.351']);
});
test('ZR-2: Stage 6 not Completed -> untouched', () => {
  assert.equal(zeroRefundPaymentPatch(mk({ [S6.statusCol]: 'Submitted' }), 'x'), null);
});
test('ZR-3: Stage 7 already Completed -> untouched', () => {
  assert.equal(zeroRefundPaymentPatch(mk({ [S7.statusCol]: 'Completed' }), 'x'), null);
});
test('ZR-4: a real UTR is never overwritten', () => {
  assert.equal(zeroRefundPaymentPatch(mk({ 351: 'CMS/123' }), 'x'), null);
});
test('ZR-5: an already-raised voucher is kept, UTR/status still completed', () => {
  const p = zeroRefundPaymentPatch(mk({ 348: 'Completed' }), 'x');
  assert.equal(p['row.348'], undefined);
  assert.equal(p[`row.${S7.statusCol}`], 'Completed');
});
test('ZR-6: all bills ₹0 + all Skipped -> zero-refund container', () => {
  assert.equal(isZeroRefundContainer(H, [bill('0')], 'abcu1'), true);
  assert.equal(isZeroRefundContainer(H, [bill('0'), bill('0.00')], 'ABCU1'), true);
});
test('ZR-7: any paid bill, or any non-Skipped status -> not zero-refund', () => {
  assert.equal(isZeroRefundContainer(H, [bill('0'), bill('5000', 'Approved')], 'ABCU1'), false);
  assert.equal(isZeroRefundContainer(H, [bill('0', 'Approved')], 'ABCU1'), false);
});
test('ZR-8: no bill, blank amount, other container, or missing header -> false', () => {
  assert.equal(isZeroRefundContainer(H, [], 'ABCU1'), false);
  assert.equal(isZeroRefundContainer(H, [bill(null)], 'ABCU1'), false);
  assert.equal(isZeroRefundContainer(H, [bill('0', 'Skipped', 'XXXU2')], 'ABCU1'), false);
  assert.equal(isZeroRefundContainer(['a'], [['0']], 'ABCU1'), false);
});
test('ZR-9: multi-container bill matches each container', () => {
  assert.equal(isZeroRefundContainer(H, [bill('0', 'Skipped', 'ABCU1, DEFU2')], 'DEFU2'), true);
});
test('ZR-10: a non-zero amount is never zero-refund even if statuses say Skipped', () => {
  assert.equal(isZeroRefundContainer(H, [bill('5000', 'Skipped')], 'ABCU1'), false);
});
