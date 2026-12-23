/* SD Refund calculation (explicit request 2026-12-23):
     Net Payable    = Total Bills Invoice - TDS Deducted
     Total Received = SD Amount + Transport + Total Invoice Received
     Refund         = Total Received - Net Payable
   Mirrors computeRefundBreakdown in backend refunds.service.js (the server
   recomputes and refuses a mismatch). A blank input counts as 0, but the whole
   calculation stays inactive (the refund is typed by hand, as before) until at
   least one of the four new inputs is filled. */
const num = (v) => {
  const n = Number(String(v ?? '').replace(/,/g, '').trim());
  return Number.isFinite(n) ? n : 0;
};
const r2 = (n) => Math.round(n * 100) / 100;
const filled = (v) => String(v ?? '').trim() !== '';

export const CALC_INPUT_KEYS = ['totalBillsInvoice', 'tdsDeducted', 'transport', 'totalInvoiceReceived'];

export function calcRefund({ sdAmount, totalBillsInvoice, tdsDeducted, transport, totalInvoiceReceived }) {
  const active = [totalBillsInvoice, tdsDeducted, transport, totalInvoiceReceived].some(filled);
  const netPayable = r2(num(totalBillsInvoice) - num(tdsDeducted));
  const totalReceived = r2(num(sdAmount) + num(transport) + num(totalInvoiceReceived));
  const refund = r2(totalReceived - netPayable);
  return { active, netPayable, totalReceived, refund };
}

/** Message when the calculation cannot be submitted, else ''. */
export function calcError(values) {
  const c = calcRefund(values);
  if (!c.active) return '';
  if (!filled(values.sdAmount)) return 'Enter the SD Amount first.';
  if (c.refund < 0) return `The refund works out negative (${c.refund}) — check the amounts.`;
  return '';
}

export const emptyCalcInputs = () => ({ totalBillsInvoice: '', tdsDeducted: '', transport: '', totalInvoiceReceived: '' });
