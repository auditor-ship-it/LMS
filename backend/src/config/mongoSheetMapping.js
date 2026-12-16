import { SHEETS, EXTERNAL_SPREADSHEETS } from './sheets.config.js';

/**
 * Per-sheet identity config for the Sheets<->Mongo reconciliation job
 * (jobs/sheetsReconcile.job.js) and the outbox worker's row-resolution.
 *
 * naturalKeyColumn: 0-based column index reconciliation can use to link a
 *   legacy (pre-migration) sheet row to a Mongo doc before a `_mongoId`
 *   cell exists for it. null means the sheet has no reliable natural key —
 *   every unlinked row is treated as new and self-links via `_mongoId` from
 *   then on (append-only logs).
 * appendOnly: true for pure operational logs that are never updated in
 *   place, only ever appended to.
 * refreshEvery: how many reconcile cycles between reads of this sheet; 1 (the
 *   default, and what every unlisted sheet gets) means every cycle. Added
 *   2026-12-15 — "itna time lagta hai sheet se mango". Reading all 24 sheets
 *   every cycle cost 92s of deliberate inter-sheet sleep alone and ran ~6m40s
 *   end to end, against a 5-minute cron; runSheetsReconciliation's
 *   cycleInProgress guard then dropped roughly every second tick, so a manual
 *   sheet edit could wait 10-15 minutes to reach Mongo. The sheets below are
 *   external workbooks, role tables or append-only logs — none is edited in a
 *   way anyone waits on. The ones people actually work in (Deployed,
 *   Off-Lease Tracking, the remarks/history tabs) are untouched and still read
 *   every cycle. See sheetsDueThisCycle for how the offset spreads them.
 *
 * fullRefresh: true means Container No (or whatever column looked like a
 *   natural key) is NOT actually unique in this sheet — confirmed by
 *   directly checking the live data: Operation sheet/Billing Sales had 1030+
 *   rows collapsing to ~372 unique values, Deployed sheet/Receivables the
 *   same pattern (a container legitimately recurs across multiple orders/
 *   billing cycles). Upserting by that column silently collapses distinct
 *   rows into one doc — real data loss, not a cosmetic issue, since these
 *   feed the dashboard's KPIs directly. These sheets have no write-through
 *   path yet (read-only mirrors in this pass), so there is nothing to lose
 *   by fully replacing their collection every cycle instead of upserting —
 *   simpler and strictly more correct than inventing a synthetic key.
 *
 * Filled in domain-by-domain as each is migrated — see the rollout order in
 * the approved plan. Not every SHEETS.* constant needs an entry here yet.
 */
export const MONGO_SHEET_MAPPING = {
  // Container No was verified unique (47/47) on 2026-08-07 — no longer true.
  // BUG FOUND 2026-08-29: 14 of 73 containers now have 2-3 rows each (a
  // container re-leased after an earlier cycle keeps its old row instead of
  // it being deleted — same pattern as Deployed/Off-Lease Tracking below).
  // Upserting by that column silently collapsed them onto ONE Mongo doc,
  // so whichever row the reconcile job's next pass processed LAST won —
  // discarding the other row's data outright. Confirmed as real, live data
  // loss: TRIU6632949's Verify Lease "Approved" action, saved seconds
  // earlier, was silently wiped by the next reconcile cycle because a
  // second, unrelated row for the same container number happened to sort
  // after it in the sheet. Switched to fullRefresh (position-keyed
  // `row_N`), same fix and same reasoning as those other sheets.
  [SHEETS.NEW_LEASE]: { naturalKeyColumn: null, appendOnly: false, fullRefresh: true },
  // Append-only log, same posture as SHEETS.REFUNDS above (own doc comment
  // there) — writes go straight to Sheets via newLeaseQueue.service.js's
  // completeNewLeaseEntry, then appendMongoMirrorRow patches this mirror
  // instantly; this registration lets the periodic reconcile cron also
  // pick up anything entered directly into the live sheet by hand.
  [SHEETS.NEW_LEASE_REQUEST]: { naturalKeyColumn: null, appendOnly: true, fullRefresh: true, allowEmpty: true },
  [SHEETS.OPERATION]: { naturalKeyColumn: null, appendOnly: false, fullRefresh: true },
  [SHEETS.DEPLOYED]: { naturalKeyColumn: null, appendOnly: false, fullRefresh: true },
  // Off-Lease Tracking's container-no uniqueness hasn't been verified against
  // live data the way NEW_LEASE was (see the header note above) — fullRefresh
  // errs conservative rather than risk an upsert silently collapsing distinct
  // rows, matching the treatment OPERATION/DEPLOYED got for the same reason.
  [SHEETS.OFF_LEASE_TRACKING]: { naturalKeyColumn: null, appendOnly: false, fullRefresh: true },
  [SHEETS.BILLING_SALES]: { naturalKeyColumn: null, appendOnly: false, fullRefresh: true , refreshEvery: 3},
  [SHEETS.RECEIVABLES]: { naturalKeyColumn: null, appendOnly: false, fullRefresh: true , refreshEvery: 3},
  [SHEETS.USER]: { naturalKeyColumn: 3, appendOnly: false, keyCaseInsensitive: true , refreshEvery: 4}, // Email — verified unique
  [SHEETS.TEAM_ACCOUNTS]: { naturalKeyColumn: 0, appendOnly: false, keyCaseInsensitive: true , refreshEvery: 4}, // Email — verified unique
  [SHEETS.SIDEBAR_ACCESS]: { naturalKeyColumn: 0, appendOnly: false, keyCaseInsensitive: true , refreshEvery: 4}, // Email — verified unique
  // Order No (col D) uniqueness not verified against live data — fullRefresh
  // errs conservative, same reasoning as OPERATION/DEPLOYED above. Added so
  // getVerifyData's agreement-lookup enrichment (Client Code/Agreement Date/
  // Agreement PDF by Order No) can read this from Mongo instead of hitting
  // the live sheet on every Verify Lease page load — confirmed 2026-08-07 as
  // a live quota contributor (project-wide quota shared with 3 other apps).
  [SHEETS.NEW_LEASE_REFF]: { naturalKeyColumn: null, appendOnly: false, fullRefresh: true , refreshEvery: 4},

  /* EXTERNAL FMS WORKBOOK (2026-08-28) — a completely different Google
   * Sheet (EXTERNAL_SPREADSHEETS.CONSOLIDATE), not the main lease-management
   * spreadsheet every other entry above reads from. `ssId` on an entry
   * overrides the reconcile job's default (env.googleSheetId) for that one
   * sheet — see sheetsReconcile.job.js's reconcileSheet.
   *
   * Explicit, deliberate request: this workbook was the single largest
   * remaining source of "Google Sheets API rate limit" errors reaching the
   * app, because stage8.service.js read it live (with its own 30-min
   * in-memory cache + disk-persisted last-good fallback) instead of through
   * this Mongo-mirror system every other sheet already uses. Mirrored here
   * the same way, stage8.service.js now reads Mongo exclusively — see its
   * own 2026-08-28 rewrite.
   *
   * fullRefresh (position-keyed), same reasoning as Operation/Deployed/
   * Off-Lease Tracking above: DO numbers on these tabs are NOT reliably
   * unique or even reliably present (confirmed 2026-08-27 — blank cells are
   * written as literal "NA" text, not left empty), so there is no safe
   * natural key to upsert by. */
  [SHEETS.FMS_STAGE8]: { naturalKeyColumn: null, appendOnly: false, fullRefresh: true, ssId: EXTERNAL_SPREADSHEETS.CONSOLIDATE.ssId , refreshEvery: 4},
  [SHEETS.FMS_STAGE9]: { naturalKeyColumn: null, appendOnly: false, fullRefresh: true, ssId: EXTERNAL_SPREADSHEETS.CONSOLIDATE.ssId , refreshEvery: 4},
  [SHEETS.FMS_STAGE10]: { naturalKeyColumn: null, appendOnly: false, fullRefresh: true, ssId: EXTERNAL_SPREADSHEETS.CONSOLIDATE.ssId , refreshEvery: 4},

  /* Added 2026-09-23 (explicit request) — Accounts' transportation-invoice
   * vetting/confirmation log, main spreadsheet. DO Number (col A) verified
   * unique (71/71) on 2026-09-23, but fullRefresh anyway, matching this
   * file's own established caution: NEW_LEASE's Container No was ALSO
   * verified unique once (2026-08-07) and later silently stopped being so,
   * and an upsert-by-key mapping has no way to notice that happening — see
   * this file's own header comment. No write-through path exists for this
   * sheet (read-only mirror), so fullRefresh costs nothing and cannot lose
   * data the way a wrong key-based upsert could. */
  [SHEETS.INVOICE_PO]: { naturalKeyColumn: null, appendOnly: false, fullRefresh: true , refreshEvery: 3},

  /* Added 2026-09-30 (explicit request — eliminate live-Sheets reads causing
   * quota errors). These five are pure append-only logs with no reliable
   * natural key (see this file's header comment on what that means for
   * reconciliation) and, like FMS_STAGE8/9/10 and INVOICE_PO above, have no
   * write-through path THROUGH THIS JOB — their own services still write
   * straight to Sheets (offleaseRemarks/offleaseMoveHistory/stage9/
   * expiry._logRenewal/auth's login-activity logger) and additionally patch
   * this mirror instantly via appendMongoMirrorRow (mongoSheetData.service.js)
   * so a just-added row doesn't wait for this job's next cycle. fullRefresh
   * here is just "how reconciliation catches up on rows added outside the
   * app, or if a mirror-patch failed" — cheap and safe for logs of this size. */
  /* allowEmpty (added 2026-10-03): unlike Deployed/New Lease/Operation above,
   * a genuinely empty sheet IS plausible for every one of these six —
   * nothing logged yet, or (Refunds) every row since deleted — so the
   * zero-row refusal guard in reconcileSheetFullRefresh (which exists to
   * protect against a transient Sheets read failure, not a real empty state)
   * would otherwise never let one of these actually sync to empty. Confirmed
   * live: a manually-deleted test Refunds row left a permanent ghost doc in
   * the mirror because every subsequent cycle kept seeing "0 rows" and
   * refusing to touch the collection. See that guard's own doc comment. */
  [SHEETS.OFF_LEASE_REMARKS]: { naturalKeyColumn: null, appendOnly: true, fullRefresh: true, allowEmpty: true },
  [SHEETS.RENEW_REMARKS]: { naturalKeyColumn: null, appendOnly: true, fullRefresh: true, allowEmpty: true },
  [SHEETS.OFF_LEASE_MOVE_HISTORY]: { naturalKeyColumn: null, appendOnly: true, fullRefresh: true, allowEmpty: true },
  [SHEETS.STAGE9_MOVEMENT]: { naturalKeyColumn: null, appendOnly: true, fullRefresh: true, allowEmpty: true , refreshEvery: 3},
  [SHEETS.RENEWAL_LOG]: { naturalKeyColumn: null, appendOnly: true, fullRefresh: true, allowEmpty: true , refreshEvery: 4},
  [SHEETS.AUTH_SESSION_LOG]: { naturalKeyColumn: null, appendOnly: true, fullRefresh: true, allowEmpty: true , refreshEvery: 4},

  /* Refunds (Off-Lease Bills) — added 2026-09-30 alongside the new form
   * itself (refunds.service.js). Same reasoning as the five entries above:
   * append-only, no reliable natural key (an Invoice Number can legitimately
   * repeat — a vendor resubmitting, a partial payment against the same
   * invoice), read-only mirror (writes go straight to Sheets, then
   * appendMongoMirrorRow patches this instantly). */
  [SHEETS.REFUNDS]: { naturalKeyColumn: null, appendOnly: true, fullRefresh: true, allowEmpty: true },

  /* PO & Agreement Tracker's historical-period backfill — added 2026-11-04.
   * Add-only by design (poAgreementHistory.service.js's own header
   * comment), same shape as REFUNDS above: writes go straight to Sheets,
   * then appendMongoMirrorRow patches this mirror instantly; this
   * registration is what lets the periodic reconcile cron also pick up
   * anything entered directly into the live sheet by hand. */
  [SHEETS.PO_AGREEMENT_HISTORY]: { naturalKeyColumn: null, appendOnly: true, fullRefresh: true, allowEmpty: true },

  /* Stage 1 sales order-intake form — added 2026-09-30 (explicit request).
   * Google Form-linked; no column's uniqueness has been verified against
   * live data (Quotation No/Order Received Number look like candidates but
   * are unconfirmed), so fullRefresh errs conservative, same reasoning as
   * NEW_LEASE/OPERATION/DEPLOYED above. No write-through path exists (this
   * app doesn't write to it — the external Google Form does), so nothing is
   * lost by fully replacing the collection each cycle. */
  [SHEETS.STAGE1_ORDER_FORM]: { naturalKeyColumn: null, appendOnly: false, fullRefresh: true },

  /* Depot Gate-In/Gate-Out form log - added 2026-12-16, see
   * sheets.config.js's STAGE3_GATE_FORM comment for why it moved off live
   * reads. Google Form-linked and append-only; no column is unique (the
   * same container is gated in and out many times over its life), so
   * fullRefresh, same as STAGE1_ORDER_FORM above. NO allowEmpty, and that
   * is deliberate: this log has hundreds of rows and has never been empty,
   * so a 0-row read is a failed read, not a real state - exactly the case
   * reconcileSheetFullRefresh's zero-row guard exists for. Wiping it would
   * silently send every gated-in container back to the Stage 3 queue. */
  [SHEETS.STAGE3_GATE_FORM]: { naturalKeyColumn: null, appendOnly: true, fullRefresh: true }
};

/** Normalizes a raw natural-key cell value the same way reconciliation and
 *  writeThrough call sites must agree on, so a write's filter always
 *  matches the doc reconciliation created for the same row. */
export function normalizeKey(sheetName, rawValue) {
  const s = String(rawValue == null ? '' : rawValue).trim();
  const mapping = getMongoSheetMapping(sheetName);
  return mapping?.keyCaseInsensitive ? s.toLowerCase() : s;
}

export function getMongoSheetMapping(sheetName) {
  return MONGO_SHEET_MAPPING[sheetName] || null;
}
