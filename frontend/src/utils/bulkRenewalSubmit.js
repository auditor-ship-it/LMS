/**
 * Shared by RenewDocumentPage.jsx's own Bulk Save/Submit and
 * LeaseExpiryPage.jsx's "Renew (N)" button (explicit report 2026-11-04,
 * "mujhe hai na aesa chhaiye... sab ek saath hona chhaiue" — one form
 * filled once should update every selected container, not one at a time) —
 * extracted here rather than left duplicated per page: a duplicate of
 * buildDocPayload/buildRenewPayload on these same two pages is exactly what
 * caused that same day's "data save nahi ho raha hai" bug (one copy updated
 * with new fields, the other silently left behind).
 */

export const RESULT_CODE_TEXT = {
  INVALID_STATE: 'not in the document-upload stage',
  MISSING_PO: 'PO number/file required',
  MISSING_AGR: 'signed agreement copy required',
  ALREADY_PENDING_APPROVAL: 'already awaiting Pushpa\'s approval from an earlier submission',
  ALREADY_PROCESSED: 'already completed by an earlier submission — nothing was written'
};

/**
 * Runs `fn` for each item ONE AT A TIME, in the same { status, value|reason }
 * shape Promise.allSettled returns — a drop-in replacement for it, not a new
 * contract describeBulkFailures has to learn.
 *
 * Bulk Save/Submit used to fire every container's request at once
 * (Promise.allSettled(items.map(...))). Each one does its own LIVE Sheets
 * read-then-write (completeDocStage/saveRenewalDraft's "re-read before a
 * write" guard — see expiry.service.js), and firing a dozen-plus of those in
 * the same instant is exactly the burst this project's shared Sheets quota
 * keeps failing under (same root cause documented in
 * mongoSheetData.service.js's own header note — "any burst of traffic...
 * tripped the... rate limit... repeatedly"). Confirmed live 2026-10-06: a
 * 7-of-14 Sales OS bulk Submit failed with no INVALID_STATE/MISSING_PO/
 * MISSING_AGR reason on any of the 7 — a quota/transient-error signature, not
 * a data problem (all 7 were still plain 'Documents Pending' rows). Running
 * these one at a time costs a little wall-clock time on a big batch, but
 * never exceeds the per-minute quota the way firing them all at once does.
 */
export async function settleSequentially(items, fn) {
  const results = [];
  for (const item of items) {
    try {
      results.push({ status: 'fulfilled', value: await fn(item) });
    } catch (e) {
      results.push({ status: 'rejected', reason: e });
    }
  }
  return results;
}

/* Bulk Save/Submit failure summary — groups containers by the actual
   reason (server message or result code) instead of listing bare numbers.

   A REJECTED promise is not the only way one of these fails. The services
   behind them answer HTTP 200 with a plain result STRING for the "I
   understood you, and deliberately wrote nothing" cases — 'ALREADY_PROCESSED'
   from saveOffLeaseStage(Fast), 'INVALID_STATE' and
   'ALREADY_PENDING_APPROVAL' from the renewal paths. Those arrived here as
   fulfilled values and were counted as successes, so a bulk run could report
   "all submitted" while silently writing nothing for some of them. Treated
   as failures now, which is what RESULT_CODE_TEXT was always for — it just
   only ever got consulted on the thrown path. */
export function describeBulkFailures(results, items, doneVerb, apiErrorMessage) {
  const byReason = new Map();
  const addFailure = (reason, i) => {
    if (!byReason.has(reason)) byReason.set(reason, []);
    byReason.get(reason).push(items[i].row?.[0]);
  };
  results.forEach((r, i) => {
    if (r.status === 'rejected') {
      const e = r.reason;
      addFailure(RESULT_CODE_TEXT[e?.message] || apiErrorMessage(e) || 'Unknown error', i);
      return;
    }
    // Fulfilled, but the server said it wrote nothing.
    const code = typeof r.value === 'string' ? r.value.trim() : '';
    if (code && RESULT_CODE_TEXT[code]) addFailure(RESULT_CODE_TEXT[code], i);
  });
  const failedCount = [...byReason.values()].reduce((n, list) => n + list.length, 0);
  if (!failedCount) return '';
  const detail = [...byReason.entries()].map(([reason, list]) => `${list.join(', ')} — ${reason}`).join(' | ');
  const tail = failedCount === items.length ? `None were ${doneVerb}.` : `The other ${items.length - failedCount} were ${doneVerb}.`;
  return `Failed for ${failedCount} of ${items.length}: ${detail}. ${tail}`;
}
