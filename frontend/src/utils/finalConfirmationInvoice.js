/* Stage 4.5 invoice step (explicit request 2026-12-19). Mirrors
   finalConfirmationInvoiceBlockers in backend offlease.service.js — the
   server enforces it; this only lets the form say why Confirm is disabled. */
/* Only the Repair Estimate row carries Client Approval (2026-12-19). */
export const isPiRow = (r) => r?.key === 'repairEstimate' && String(r?.clientApproval || '').trim() === 'No';
export const isTaxRow = (r) => r?.key === 'repairEstimate' && String(r?.clientApproval || '').trim() === 'Yes';

export function invoiceBlockers(table) {
  const out = [];
  for (const r of Array.isArray(table) ? table : []) {
    if (!r || !r.invoiceRaised) continue;
    if (isPiRow(r) && String(r.paymentReceived || '').trim() !== 'Yes') out.push(`${r.label}: PI payment not received yet`);
    else if (isTaxRow(r) && !String(r.invoiceFileUrl || '').trim()) out.push(`${r.label}: Tax Invoice not uploaded yet`);
  }
  return out;
}

/** Copy only the server-owned invoice stamps (who/when ticked, mail status)
 *  from the stored table onto the local one — never touches what the user is
 *  typing. */
export function mergeInvoiceStamps(local, server) {
  const byKey = new Map((Array.isArray(server) ? server : []).map((r) => [r.key, r]));
  return (Array.isArray(local) ? local : []).map((r) => {
    const s = byKey.get(r.key);
    if (!s) return r;
    return {
      ...r,
      invoiceRaisedAt: s.invoiceRaisedAt || '',
      invoiceRaisedBy: s.invoiceRaisedBy || '',
      invoiceMailStatus: s.invoiceMailStatus || '',
      invoiceMailAt: s.invoiceMailAt || '',
      // Server-owned, append-only log of every tick / untick / upload / payment / mail.
      invoiceHistory: Array.isArray(s.invoiceHistory) ? s.invoiceHistory : [],
      // Accounts can upload / record payment from the no-login mail link, outside this page.
      invoiceFileUrl: s.invoiceFileUrl || r.invoiceFileUrl || '',
      invoiceFileAt: s.invoiceFileAt || r.invoiceFileAt || '',
      paymentReceived: s.paymentReceived || r.paymentReceived || ''
    };
  });
}
