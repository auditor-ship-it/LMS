/* Bulk "Approve selected" for the Approval Pending tab (request 2026-12-25).
   Runs the SAME single-item approvals one after another (never in parallel, so
   the sheet/Mongo-first writes and mails happen in order) and reports per item:
   approved / skipped (already decided, or not this stage's turn) / failed.
   One item failing never stops the rest.
     items: [{ type: 'ceo' | 'insp', label, raw }]
     deps:  { approveRefund(raw, remarks), approveInspection(raw, remarks), errorMessage(e), onProgress(i, n) } */
export async function runBulkApprove(items, { approveRefund, approveInspection, errorMessage = (e) => String(e?.message || e), onProgress, remarks = '' }) {
  const out = { ok: 0, skipped: 0, failed: [] };
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    onProgress?.(i + 1, items.length);
    try {
      const result = it.type === 'ceo' ? await approveRefund(it.raw, remarks) : await approveInspection(it.raw, remarks);
      if (result === 'INVALID_STATE' || result === 'ALREADY_PROCESSED') out.skipped += 1; else out.ok += 1;
    } catch (e) {
      out.failed.push({ id: it.label, msg: errorMessage(e) });
    }
  }
  return out;
}
