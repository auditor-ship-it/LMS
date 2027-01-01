/**
 * Port of LMS.js lines 6180-7924: the Off-Lease 8-stage workflow (Pending
 * Approval -> Intimation -> Lifting/Arrival -> Inspection -> Quotation/Order
 * -> Billing Reconciliation -> Transportation -> Get In -> FMS Closure),
 * tracking-sheet bootstrap/repair tools, and the container-detail lookup
 * used by the Dashboard.
 *
 * Ported functions: restoreOffLeaseHeaderRowFromLatestBackup,
 * dumpOffLeaseTrackingHeaders, fixQuotationEmailMarkedCollision,
 * reorderOffLeaseTrackingColumns, _findOlColumn, _findOlColumnMulti,
 * _ensureOffLeaseSheet, fixOffLeaseStageHeaders, addToOffLeaseTracking,
 * getOffLeaseData, _formatLeaseId, _peekNextLeaseIdNum, getNextLeaseId,
 * saveOffLeaseStage, _sendOffLeaseQuotationEmail, getOffLeaseStageDetail,
 * _orderScanCols, _splitContainersLoose, _scanSheetForLeaseInfo,
 * _findLeaseInfoForContainer, _findOrderNosForContainer,
 * debugOrderNosForContainer, traceOrderNo, whatFeedsNewLeaseReff,
 * whatFeedsAllSheets, _fillBlanksFromDeployed, getOffLeaseContainerDetail,
 * getOffLeaseApprovalData, saveOffLeaseApprovalAction,
 * _syncOffLeaseRowToMaster, _cellKey, _deployedKey, copyApprovedData.
 * (`_colLetter` is NOT redefined here — `colLetter` from googleSheets.service.js
 * is reused instead, per porting instructions.)
 *
 * NOT PORTED (in-range by line number but out of scope for this slice — see
 * final report): generateMonthlyInvoice, _genInvoiceForMonth,
 * updateOffLeaseData, resyncApprovedOffLeaseToMaster (LMS.js ~7706-7924+).
 * These were not in the assigned function list (a different pipeline:
 * monthly invoicing + the hourly Master-Sheet sync trigger, not the 8-stage
 * UI workflow) and the line range's upper bound (7924) cuts off mid-signature
 * of resyncApprovedOffLeaseToMaster, confirming the boundary was deliberate.
 *
 * DATE HANDLING: googleSheets.service.js reads values with
 * dateTimeRenderOption 'FORMATTED_STRING', so date-typed sheet cells arrive
 * as already-locale-formatted strings, not JS Date objects (same situation
 * documented in dashboard.service.js). Two distinct patterns in the original
 * are preserved distinctly here:
 *   - Where the original called `formatDateVal(x)` directly (no instanceof
 *     check) — e.g. _fillBlanksFromDeployed, most of getOffLeaseContainerDetail's
 *     base fields — this port calls `formatDateVal(x)` directly too (it already
 *     no-ops gracefully on a plain string).
 *   - Where the original did `val instanceof Date ? Utilities.formatDate(val,...)
 *     : safeStr(val)` (getOffLeaseData's col_N fields, getOffLeaseStageDetail,
 *     getOffLeaseContainerDetail's per-stage `fields[]`, getOffLeaseApprovalData's
 *     date columns) this port uses the local `fmtCell()` helper: `parseDate(val)`
 *     truthy -> `formatDateVal(parsed)`, else `safeStr(val)` — the same
 *     substitution dashboard.service.js's header comment documents.
 *
 * DATE-WRITE NOTE: like verify.service.js, there is no equivalent of Apps
 * Script's typed-Date cell write over the Sheets values API. Frontend date
 * inputs ("yyyy-MM-dd") are parsed via local Y/M/D components (not
 * `new Date(string)`, which parses as UTC and can roll a day on
 * positive-UTC-offset servers) and written as "dd/MM/yyyy" text via safeStr().
 *
 * IDENTITY NOTE: exactly like verify.service.js, saveOffLeaseStage's and
 * saveOffLeaseApprovalAction's permission check uses the SAME `userEmail`
 * value that gets written to the sheet as "who did this" (the original's
 * `checkActionPermission(type, arguments[arguments.length - 1])` reads the
 * last positional argument, which for both functions IS the userEmail
 * param). The controller passes req.user.email as that value.
 */
import { isCentral } from './centralSheets.service.js';
import {
  getSheetData,
  getRange,
  updateRange,
  ensureColumnCount,
  updateCell,
  batchUpdateValues,
  appendRow,
  appendRows,
  insertSheetIfMissing,
  colLetter,
  getSheetsClient,
  getSheetId,
  clearSheetIdCache
} from './googleSheets.service.js';
import { SHEETS, EXTERNAL_SPREADSHEETS } from '../config/sheets.config.js';
import { env } from '../config/env.js';
import { safeStr, safeAmt, toNum, formatDateVal, parseDate } from '../utils/format.js';
import { normKey, splitContainers } from '../utils/normalize.js';
import { buildEntryStampMap, pickEntryStamp } from './olEntryStamp.service.js';
import { withSheetLock } from '../utils/sheetMutex.js';
import { AppError, accessDenied, notFound } from '../utils/AppError.js';
import { signLink, verifyLink } from '../utils/linkSigning.js';
import { checkActionPermission, userHasAction } from './permissions.service.js';
import { isOutboxReplay } from '../utils/replayContext.js';
import { sendMail } from './email.service.js';
import { sendExpiryDecisionNotice } from './expiryDecisionNotice.service.js';
import { extractFileId, downloadFromDrive, uploadToDrive } from './googleDrive.service.js';
import { runAutoApproval } from './approve.service.js';
import { getCollection } from './mongo.service.js';
import { getSheetDataFromMongo, getMongoRowsWithKeys, appendMongoMirrorRow, patchMongoMirrorRowByKey } from './mongoSheetData.service.js';
import { cacheRemove } from '../utils/memoryCache.js';
import { buildInspectionReportPdf } from './inspectionReportPdf.service.js';
import { readFileSync as _readFileSync } from 'node:fs';
import { enqueueSheetReplay } from './outbox.service.js';
import { SLA_MS, parseStamp, humanize, budgetLabel } from './offleaseSla.service.js';
import { salePersonScopeFor, matchesSalePersonScope, emailForSalePerson } from './salePersonAccess.service.js';
import { getSalePersonResolver } from './salesCrmLeads.service.js';
import { _deployedRawValues, _resolveRenewalColumns, DEPLOYED_EMAIL_ID_COL, _ensureDeployedEmailIdHeader } from './expiry.service.js';
import { getGateFormIndexSync, pickGateFormForClient, isGatedIn, isRepairNotRequired, getGateFormForContainer, getGateOutFormForContainer } from './stage3Form.service.js';
import { getDeliveredKeysWithClient, isDeliveredSinceForClient, getAllOffleaseMovementRows, clientMatches, getMatchedFmsForContainer, getStage8MovementByDo, getClientToClientLeaseMovement, getFmsForContainer, readStage9RawRows } from './stage8.service.js';
import { addMoveHistoryEntry, _resolveStampAt, getMoveHistory } from './offleaseMoveHistory.service.js';
import { sanitizeRemarkHtml, addAccountsLinkNote, getAccountsLinkNotes } from './offleaseRemarks.service.js';
import { cacheGetOrLoad } from '../utils/memoryCache.js';
import { addToNewLeaseQueue } from './newLeaseQueue.service.js';
import { getAcFmsVoucherForContainer } from './acFmsVoucher.service.js';
import { logger } from '../utils/logger.js';

/* =============================================
   OFF-LEASE WORKFLOW — 8 STAGES (LMS.js lines 5987-6135)
============================================= */
const OL_SHEET = SHEETS.OFF_LEASE_TRACKING;

/* ---- Stage 3 Machine Check, indices 212..253 (columns HE..IT) ------------
   Ten reefer machine points, each Status / Estimate / Photo / Remark.

   The bases are an explicit list rather than 212 + i*4 because index 249
   (column 250) is the legacy stray documented on OL_MARKED_COL_1BASED: it
   carries no header but DOES hold the value "Marked" in 24 live rows.
   Mapping a field onto it would surface that string as if it were inspection
   data, so the tenth item jumps it and lands at 250..253. 248 and 249 are
   labelled but never read or written by this feature.

   Verified against the live sheet 2026-08-10: 249 is the ONLY occupied cell
   at or beyond index 212. */
const OL_MACHINE_ITEMS = [
  'Compressor', 'Condenser Coil', 'Evaporator Coil', 'Condenser Fan', 'Evaporator Fan',
  'Controller / Microprocessor', 'Power Cable & Plug', 'Refrigerant Gas Charge',
  'Temperature Sensors / Probes', 'Defrost System'
];
const OL_MACHINE_BASES = [180, 184, 188, 192, 196, 200, 204, 208, 212, 218];
const OL_MACHINE_FIRST = 212;
const OL_MACHINE_LAST = 253;

/** Row-1 labels for 212..253, with the two skipped cells named for what they
 *  actually are so nobody maps a field onto them later. */
const OL_MACHINE_HEADER_BLOCK = (() => {
  const out = new Array(OL_MACHINE_LAST - OL_MACHINE_FIRST + 1).fill('');
  const put = (idx, val) => { out[idx - OL_MACHINE_FIRST] = val; };
  OL_MACHINE_ITEMS.forEach((item, i) => {
    const b = OL_MACHINE_BASES[i];
    put(b, `Machine ${item} Status`);
    put(b + 1, `Machine ${item} Estimate`);
    put(b + 2, `Machine ${item} Photo`);
    put(b + 3, `Machine ${item} Remark`);
  });
  put(248, 'Unused (reserved)');
  put(249, 'Marked (legacy, unused)');
  return out;
})();

import { OL_HEADERS } from './olHeaders.generated.js';
export { OL_HEADERS };


/**
 * Re-derived 2026-08-11 from the live header row after 33 columns were deleted
 * from the sheet by hand, which shifted 231 others left. Every range below was
 * resolved by locating that stage's first field and its "... Status" column in
 * row 1 — see olHeaders.generated.js.
 *
 * Stage 4 (Quotation / Order) is gone entirely: it was retired, and its columns
 * were among those deleted. It therefore has no entry here.
 *
 * The status-quad HEADERS still carry the old mislabelling — Billing's quad
 * reads "Stage 4 ...", Get In's reads "Stage 8 ...". The indices are what
 * matter and they are correct; the text is cosmetic.
 */
export const OL_STAGE_INFO = {
  1: { statusCol: 17, startCol: 10, endCol: 17, label: 'Off-Lease Intimation' },   // K..R
  2: { statusCol: 23, startCol: 18, endCol: 23, label: 'Lifting / Arrival' },      // S..X
  3: { statusCol: 28, startCol: 24, endCol: 28, label: 'Inspection Checklist' },   // Y..AC
  5: { statusCol: 44, startCol: 29, endCol: 44, label: 'Final Billing' },          // AD..AS
  6: { statusCol: 99, startCol: 45, endCol: 99, label: 'Transportation' },         // AT..CV
  7: { statusCol: 135, startCol: 114, endCol: 135, label: 'Gate In' },             // DK..EF
  /* RENAMED 2026-10-03 (explicit request): 'FMS Closed' -> 'Payment Status'.
     Content replaced the same day with a payment pipeline (HOD/CEO — the
     SAME Stage 6/SD Refunds decision, just displayed here, not re-approved —
     then VR/UTR, new steps of its own): see OL_VR_STATUS_COL/
     OL_UTR_NUMBER_COL below and StageDetailModal.jsx's PAYMENT_STATUS_STAGE
     block. The old read-only "Full Off-Lease History" reference view is
     gone. statusCol (106) still means the same thing it always did — this
     stage is "Completed" once UTR Number (351, a STAGE_FIELDS[8] field) is
     submitted via the normal saveOffLeaseStage(Fast) path, same generic
     completion write every other stage uses; VR is a separate, custom
     pre-step (saveOffLeaseVoucherRaised below) gating that submission. */
  8: { statusCol: 106, startCol: 100, endCol: 106, label: 'Payment Status' },      // CW..DC
  /* RETIRED 2026-09-22 (explicit request) — added 2026-09-18 as "Stage 3"
     between Transportation and Gate In, taken back out entirely 4 days
     later, LR reference + Invoice fields gone (not moved anywhere). Kept
     here (in OL_RETIRED_STAGES, like 2 and 4) only so a container that
     already completed it before removal still reports that history — its
     own Remark/Timestamp/User/Status quad at 332-335 is never written to
     again. The Return Transportation PO fields (317-319) it also briefly
     owned moved back to Stage 1 — see OL_RETURN_PO_COLS. */
  10: { statusCol: 335, startCol: 332, endCol: 335, label: 'LR & Return Transportation' },
  /* ADDED 2026-10-01 (explicit request: "add the stage 6 SD refunds"),
     displayed as "Stage 6" (WORKFLOW inserts internal 11 before 8 — see
     constants/stages.js on the frontend and OL_ACTIVE_STAGE_NUMS below),
     pushing FMS Closed (internal 8, unchanged) to display as "Stage 7".
     Same Timestamp/User/Status quad shape as every other stage, appended at
     345-347 — NOT 305-307 (checked, and genuinely wrong the first time this
     was written: 304 is OL_TRACKING_PERSON_NAME_COL, but 305-307 are already
     real, live Billing columns — "Billing Rentals Billed Upto Last
     Date"/"Billing Outstanding Amount"/"Billing Date Billed Till", part of
     OL_STAGE5_EXTRA_COLS. 345 is the true first free column: OL_HEADERS.length
     is 345, and no OL_*_COL constant in this file references anything >= 345
     either — confirmed live before picking this.) Unlike every other stage,
     NOTHING is submitted here directly: this status is set automatically by
     markOffLeaseSdRefundApproved (below) the moment this container's own SD
     Refund entry (refunds.service.js) reaches CEO-approved — Accounts was
     removed from that chain 2026-10-03 (explicit request: "HOD and CEO
     approv only"), so CEO is now the final decision. The frontend shows the
     SD Refund submission form / HOD-CEO status here instead of an editable
     form — see getOffLeaseStageDetail's stage-11 branch and
     StageDetailModal.jsx. */
  11: { statusCol: 347, startCol: 345, endCol: 347, label: 'SD Refunds' },
  /* ADDED 2026-11-19 (explicit request: "add the one stage add stage 8
     paymnet done", confirmed via AskUserQuestion: a real new stage, owned by
     Accounts/Finance, confirming the bank transfer actually cleared —
     distinct from Stage 7/internal 8's own HOD/Accounts/CEO/VR/UTR pipeline).
     Displayed as "Stage 8" (WORKFLOW appends internal 12 after 8 — see
     constants/stages.js on the frontend and OL_ACTIVE_STAGE_NUMS below).
     NOT internal number 9 — that is ALREADY a different, unrelated feature
     (permissions.config.js's own offlease9, stage9.service.js's STAGE-9
     Movement Entry) confirmed live before picking 12.
     Columns 400-403, right after OL_VR_NUMBER_COL (399) — OL_HEADERS.length
     and every *_COL constant in this file were checked to confirm nothing
     already claims 400+ (same check OL_VR_NUMBER_COL's own doc comment
     describes needing, after that one first shipped colliding with
     OL_CABIN_ITEMS' 359-397 block). Remark/Timestamp/User/Status, in THAT
     order (statusCol-3/-2/-1/itself) — the same column order every real
     generic stage uses (e.g. Stage 1's own 14-17), unlike SD Refunds' own
     345-347 (Timestamp/User/Status, no remark at all). Matching that order
     here (not just picking any 4 free columns) is what lets
     getOffLeaseDashboardData's own generic `remarkCol = info.statusCol - 3`
     + header-text guard find this stage's remark correctly too. No form
     fields of its own (see saveOffLeasePaymentDone below) — same "custom
     action, not a generic Save Stage" shape as VR on Stage 7. */
  12: { statusCol: 403, startCol: 400, endCol: 403, label: 'Payment Done' }
};
/* 133/134/135 deliberately excluded -- confirmed via the live sheet those
   columns are the Marked sync flag / Email ID / Mail Status feature, not
   Stage 3 photos. */
/* 136..141 = the Stage 3 photo columns. 168..200 = the inspection checklist
   (11 points x Status/Estimate/Photo) and 201..211 = one Remark per point,
   both appended to OL_HEADERS above — listed here so
   getOffLeaseStageDetail() pre-fills them and getOffLeaseContainerDetail()
   reports them. */

/**
 * The 11 Stage 3 inspection points and the column each of their four values
 * lives in. Derived from the header block above: Status/Estimate/Photo run
 * 168 + n*3, Remarks were appended later at 201 + n.
 *
 * Mirrors INSPECTION_POINTS in frontend/src/pages/stages/stageFields.js —
 * the two lists must name the same items in the same order.
 */
/**
 * The inspection points, IN DISPLAY ORDER — array position sets the number the
 * user sees, `status`/`remark` set where the values live. The two are
 * deliberately independent: Gasket Door was added later and displays as point
 * 9, but its columns sit at the end (254..257) so inserting it did not shift
 * Curtain / Tube Light / Mantrap off their existing columns.
 *
 * Columns are therefore listed explicitly, never derived from the index.
 * `reeferOnly` points are hidden for Dry containers, which have no such
 * fittings.
 */
const OL_INSPECTION_DEFS = [
  // Re-derived 2026-08-11 from row 1 after the manual column deletions.
  { item: 'Outside / Undercarriage', status: 136, remark: 169 },   // EG / FN
  { item: 'Inside and Outside Doors', status: 139, remark: 170 },  // EJ / FO
  { item: 'Right Side', status: 142, remark: 171 },                // EM / FP
  { item: 'Left Side', status: 145, remark: 172 },                 // EP / FQ
  { item: 'Front Wall', status: 148, remark: 173 },                // ES / FR
  { item: 'Ceiling / Roof', status: 151, remark: 174 },            // EV / FS
  { item: 'Floor (Inside)', status: 154, remark: 175 },            // EY / FT
  { item: 'Contamination', status: 157, remark: 176 },             // FB / FU
  { item: 'Gasket Door', status: 222, remark: 225 },               // HO / HR
  { item: 'Curtain', status: 160, remark: 177, reeferOnly: true }, // FE / FV
  { item: 'Tube Light', status: 163, remark: 178, reeferOnly: true }, // FH / FW
  { item: 'Mantrap', status: 166, remark: 179, reeferOnly: true }  // FK / FX
];

export const OL_INSPECTION_POINTS = OL_INSPECTION_DEFS.map((d, i) => ({
  n: i + 1,
  item: d.item,
  status: d.status,
  estimate: d.status + 1,
  photo: d.status + 2,
  remark: d.remark,
  reeferOnly: !!d.reeferOnly
}));

/**
 * Machine Check points IN DISPLAY ORDER, with explicit columns. The first ten
 * keep the bases allocated in OL_MACHINE_BASES; the four added later sit at
 * 258+ so nothing shifted. Four consecutive columns each
 * (status / estimate / photo / remark).
 */
const OL_MACHINE_DEFS = [
  ...OL_MACHINE_ITEMS.map((item, i) => ({ item, status: OL_MACHINE_BASES[i] })),
  // Re-derived 2026-08-11 after the manual column deletions.
  { item: 'Cable 4 Core 4mm 18Mtr', status: 226 },  // HS
  { item: 'Motor Condition', status: 230 },         // HW
  { item: 'Contractor', status: 234 },              // IA
  { item: 'ISO Plug', status: 238 }                 // IE
];

export const OL_MACHINE_POINTS = OL_MACHINE_DEFS.map((d, i) => ({
  n: i + 1,
  item: d.item,
  status: d.status,
  estimate: d.status + 1,
  photo: d.status + 2,
  remark: d.status + 3
}));

/** True for any inspection/machine status meaning a fault was recorded — same
 *  rule as frontend/src/pages/stages/stageFields.js's isFaultStatus (Good/OK/
 *  Not Required/blank are sound, everything else — Damage, Rusty, Cut,
 *  Missing, Noisy, Short, Faulty — is a fault). Kept in step with that file. */
function _olIsFaultStatus(status) {
  const s = safeStr(status).trim().toLowerCase();
  return s !== '' && s !== 'good' && s !== 'ok' && s !== 'not required';
}

/**
 * Sums the Stage 4 Inspection Checklist's own per-item "Estimate Value"
 * cells (Container Inspection + Machine Check, 26 points total) for whichever
 * points were actually marked as a fault — mirrors StageDetailModal.jsx's own
 * ChecklistTable, which only shows/populates the Estimate column for a
 * damaged row.
 *
 * Returns null, not 0, when nothing usable was found — either no point was
 * marked as a fault (nothing to estimate) or every faulted point's Estimate
 * cell is still blank (recorded but not costed yet). Both cases mean "no
 * figure exists", which the Billing Reconciliation cost-reference card shows
 * as "—" rather than a misleading ₹0. Callers should NOT fall back to the
 * Gate-In form's free-text budget guess unless this returns null — this is
 * the app's own structured, numeric-typed data and takes priority over a
 * hand-typed note that is "NA" for the overwhelming majority of containers.
 *
 * BUG FOUND AND FIXED 2026-11-13 (explicit report, "ismein technician
 * charge nahi add hua hai" — Stage 5's own Cost Reference card undercounting):
 * this never added Technician Cost (OL_TECHNICIAN_COST_COL) into the total,
 * even though frontend/src/pages/offLease/lookupModel.js's own
 * buildEstimateTotals — the SAME "Repair Estimate" figure shown on the
 * Off-Lease Lookup report/PDF/Excel for this exact row — always has. The two
 * totals disagreed by however much technician labour cost for any container
 * with hours entered. Technician cost counts here on its own (hours > 0 OR
 * cost > 0), independent of whether any checklist POINT was faulted — a
 * container can have real technician labour logged with every point marked
 * Good, same as buildEstimateTotals' own `tech && (techAmount > 0 ||
 * amountOf(tech.hours) > 0)` condition.
 */
function _olInspectionEstimateTotal(row) {
  let total = 0;
  let has = false;
  for (const p of [...OL_INSPECTION_POINTS, ...OL_MACHINE_POINTS]) {
    if (!_olIsFaultStatus(row[p.status])) continue;
    const raw = safeStr(row[p.estimate]).trim();
    if (raw === '') continue;
    const n = Number(raw.replace(/,/g, ''));
    if (Number.isFinite(n)) { total += n; has = true; }
  }
  const hoursRaw = safeStr(row[OL_TECHNICIAN_HOURS_COL]).trim();
  const costRaw = safeStr(row[OL_TECHNICIAN_COST_COL]).trim().replace(/,/g, '');
  const hours = Number(hoursRaw);
  const cost = Number(costRaw);
  if ((Number.isFinite(hours) && hours > 0) || (Number.isFinite(cost) && cost > 0)) {
    if (Number.isFinite(cost)) total += cost;
    has = true;
  }
  return has ? total : null;
}

/** Akash's own APPROVED total across Stage 4A's item list — explicit
 *  request 2026-12-04 ("akash sir ne kuch amount kiska kiya ki yah stage 4
 *  799 se and stage 4A mai 900 bola, srif yah, baki kuch bhi change nahi
 *  kiya tho na baki stage 4 ka hi amount pick karna hai"): his own
 *  akashAmount where he actually typed one on a line, Stage 4's own
 *  originalEstimate for every line he left untouched — never silently
 *  zero just because he only edited one line out of several. Used to
 *  prefill Stage 4.5's "Repair Estimate (Inspection)" amount (see
 *  getOffLeaseFinalConfirmationData) rather than leaving it blank for the
 *  team to re-type a number this app already has. */
function _olApprovedInspectionTotal(items) {
  if (!Array.isArray(items) || !items.length) return 0;
  let total = 0;
  for (const it of items) {
    const akashRaw = safeStr(it?.akashAmount).trim();
    if (akashRaw !== '') {
      const n = Number(akashRaw.replace(/,/g, ''));
      if (Number.isFinite(n)) { total += n; continue; }
    }
    const origRaw = safeStr(it?.originalEstimate).trim();
    if (origRaw === '') continue;
    const n = Number(origRaw.replace(/,/g, ''));
    if (Number.isFinite(n)) total += n;
  }
  return total;
}

/** The amount ONE Stage 4A line actually carries forward: the approver's
 *  figure only where he actually typed one, the inspector's own Stage 4
 *  estimate everywhere he left the cell alone. The single definition of the
 *  rule _olApprovedInspectionTotal applies in aggregate — and the frontend
 *  mirrors in utils/inspectionApprovalAmount.js, which must be kept in step
 *  with this. A typed '0' is a real decision (the line was zeroed) and is
 *  NOT treated as untouched; only blank/whitespace falls back. */
function _olFinalLineAmount(it) {
  // Both sides sanitized through _olEstimateCell so no non-numeric value can
  // ever be stored as a line's final cost — neither legacy sheet text nor
  // anything unexpected in a submitted payload. A typed '0' survives it.
  const akash = _olEstimateCell(it?.akashAmount);
  if (akash !== '') return akash;
  return _olEstimateCell(it?.originalEstimate);
}

/** Items exactly as STORED in OL_INSPECTION_APPROVAL_ITEMS_COL — the
 *  approver's submitted list plus an explicit `finalAmount` per line.
 *
 *  Explicit follow-up 2026-12-07 ("akash sir ka all change yah json format
 *  mai aayege na?"): without this, an untouched line is stored as
 *  `"akashAmount": ""` and anyone reading that JSON out of the sheet has to
 *  know the fallback rule to work out that the line is still worth the
 *  inspector's 3000 — the exact ambiguity this whole request came from.
 *  Writing the resolved figure alongside the two inputs makes the cell
 *  self-explanatory without losing either original value: originalEstimate
 *  (inspector), akashAmount (approver, blank = untouched) and finalAmount
 *  (what counts) are all three present on every line.
 *
 *  Purely additive — every existing reader of this column (the review-link
 *  entry loader, _olApprovedInspectionTotal, the Stage 4.5 seeder) keys off
 *  akashAmount/originalEstimate and is unaffected by the extra field. */
function _withFinalAmounts(items) {
  return (Array.isArray(items) ? items : []).map((it) => ({
    ...it,
    finalAmount: _olFinalLineAmount(it)
  }));
}

/** Indian-grouped money, e.g. 1234567 -> "12,34,567" — same convention
 *  lookupModel.js's own `money()` uses for this exact report. */
function _olMoney(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n.toLocaleString('en-IN', { maximumFractionDigits: 2 }) : safeStr(v);
}

/**
 * Site Cabin fittings inventory, in printed-sheet order. `qty` is the expected
 * count per cabin size — a spec, so it lives here rather than in the sheet;
 * only the count actually found is stored, at `col`.
 *
 * 20FT quantities are from the supplied cabin sheet. Sizes without an entry
 * render with a blank expected quantity until their spec is supplied.
 *
 * `statusCol`/`photoCol`/`remarkCol` — added 2026-11-16 (explicit request:
 * "qty se available kam hota hai tho... good damage missing... not working
 * good raha tho upload and remarks nahi open hoga"): once an item's
 * Available count falls short of its expected Qty, the frontend shows a
 * Condition dropdown (Good/Damage/Missing/Not Working) at `statusCol`, and
 * — only once that reads something other than Good — a Photo/Remark pair at
 * `photoCol`/`remarkCol`, same "detail fields only on a fault" shape
 * checklistFields() in stageFields.js already uses for the Inspection
 * Checklist's own points. New columns (359-397), appended rather than
 * inserted — see olHeaders.generated.js's own doc comment on this batch. */
export const OL_CABIN_ITEMS = [
  { item: 'Fan', col: 244, qty: { '20FT': 3 }, statusCol: 359, photoCol: 360, remarkCol: 361 },
  { item: 'LED', col: 245, qty: { '20FT': 4 }, statusCol: 362, photoCol: 363, remarkCol: 364 },
  { item: '5 Amp Switch', col: 246, qty: { '20FT': 2 }, statusCol: 365, photoCol: 366, remarkCol: 367 },
  { item: 'Window', col: 247, qty: { '20FT': 2 }, statusCol: 368, photoCol: 369, remarkCol: 370 },
  { item: '15A Switch', col: 248, qty: { '20FT': 1 }, statusCol: 371, photoCol: 372, remarkCol: 373 },
  { item: 'Bulkhead', col: 249, qty: { '20FT': 1 }, statusCol: 374, photoCol: 375, remarkCol: 376 },
  { item: 'AC point', col: 250, qty: { '20FT': 1 }, statusCol: 377, photoCol: 378, remarkCol: 379 },
  { item: 'MCB', col: 251, qty: { '20FT': 1 }, statusCol: 380, photoCol: 381, remarkCol: 382 },
  { item: 'Manager Table', col: 252, qty: { '20FT': 1 }, statusCol: 383, photoCol: 384, remarkCol: 385 },
  { item: 'Table', col: 253, qty: { '20FT': 4 }, statusCol: 386, photoCol: 387, remarkCol: 388 },
  { item: 'Overhead Storage', col: 254, qty: { '20FT': 4 }, statusCol: 389, photoCol: 390, remarkCol: 391 },
  { item: 'Chair', col: 255, qty: { '20FT': 7 }, statusCol: 392, photoCol: 393, remarkCol: 394 },
  { item: 'Partition', col: 256, qty: { '20FT': 1 }, statusCol: 395, photoCol: 396, remarkCol: 397 }
];

/** Expected quantity for an item at a given container size, or '' if that
 *  size's spec has not been supplied. */
export function cabinExpectedQty(entry, size) {
  const key = String(size || '').trim().toUpperCase().replace(/\s+/g, '');
  return entry.qty[key] ?? '';
}

/** Column 249 (Bulkhead's own Available cell) still carries a legacy sync
 *  flag — the literal string "Marked" — left over from before this column
 *  was repurposed for the cabin fittings count (see OL_MARKED_COL_1BASED's
 *  own doc comment for that flag's original history; confirmed live
 *  2026-11-16, 176 rows still carry it). Mirrors stageFields.js's own
 *  sanitizeCabinAvailable on the frontend — every BACKEND reader of this
 *  column (getOffLeaseStageDetail's cabin array, the Stage 3 submission
 *  email) must apply the same sanitizing or the stray flag surfaces as if
 *  it were a real Available count, as it did in the email before this fix. */
export function sanitizeCabinAvailable(raw) {
  const s = safeStr(raw).trim();
  return s.toLowerCase() === 'marked' ? '' : s;
}

/** Technician labour — hours entered by the inspector, cost derived. */
export const OL_TECHNICIAN_RATE_PER_HOUR = 1000;
export const OL_TECHNICIAN_HOURS_COL = 242;
export const OL_TECHNICIAN_COST_COL = 243;

const OL_STAGE3_INSPECTION_COLS = OL_INSPECTION_POINTS
  .flatMap((p) => [p.status, p.estimate, p.photo, p.remark]);
const OL_STAGE3_MACHINE_COLS = [
  ...OL_MACHINE_POINTS.flatMap((p) => [p.status, p.estimate, p.photo, p.remark]),
  OL_TECHNICIAN_HOURS_COL,
  OL_TECHNICIAN_COST_COL
];
const OL_STAGE3_CABIN_COLS = OL_CABIN_ITEMS.flatMap((c) => [c.col, c.statusCol, c.photoCol, c.remarkCol]);
const OL_INSPECTION_COL_SET = new Set([
  ...OL_STAGE3_INSPECTION_COLS, ...OL_STAGE3_MACHINE_COLS, ...OL_STAGE3_CABIN_COLS
]);

/** Stage 3's (Inspection Checklist, UI "Stage 4") "Email ID" — explicit
 *  request 2026-11-13: a compulsory field on the form, the submission's
 *  notification email goes TO this address (see
 *  _sendOffLeaseInspectionEmail's own doc comment for the simplified
 *  Container No / Client Name / Total Billing content that request also
 *  asked for). Outside Stage 3's own startCol..endCol range (24-28), same
 *  reasoning as every other *_COL constant above — folded into
 *  OL_STAGE3_EXTRA_COLS below so it reads/merges automatically alongside
 *  every other Stage 3 field, no separate wiring needed (see
 *  OL_BILLING_LEDGER_COL's own doc comment for why that's enough). */
const OL_STAGE3_EMAIL_COL = 358;

const OL_STAGE3_EXTRA_COLS = [
  136, 137, 138, 139, 140, 141,
  OL_STAGE3_EMAIL_COL,
  ...OL_STAGE3_INSPECTION_COLS,
  ...OL_STAGE3_MACHINE_COLS,
  ...OL_STAGE3_CABIN_COLS
];
const OL_STAGE4_EXTRA_COLS = [164, 165, 166, 167];

/**
 * Stage 1's own Return Transportation PO fields — [poUpload, poAmount,
 * poRequired], outside its own startCol..endCol range (10-17), same
 * "appended beyond the stage's own contiguous range" shape as every other
 * *_EXTRA_COLS array here. poUpload/poAmount (317/318) only matter when
 * poRequired (319) is "Yes" — see stageFields.js's poRequiredShown predicate.
 *
 * HISTORY: added 2026-09-04 as conditional fields on Stage 1's own form
 * ("Stage 1.1" in the UI at the time), together with an Invoice for that PO
 * at 320-325. RENUMBERED 2026-09-18: all of it moved off Stage 1, briefly
 * through the Approval decision, landing on a new internal Stage 10 ("LR &
 * Return Transportation", displayed as "Stage 3") the same day — then the PO
 * fields alone moved BACK to Stage 1 later that same day (explicit request,
 * matching the original spec: the decision belongs at intimation time).
 * REMOVED 2026-09-22 (explicit request): Stage 3 itself, and the Invoice
 * (320-325) that lived on it, taken out of the pipeline entirely — not moved
 * anywhere, just gone. Only the PO fields survive, renamed to match, still
 * on Stage 1. The now-unused invoice columns (320-325) and Stage 10's own
 * status quad (332-335) stay allocated in the sheet — appended columns are
 * never removed — just never read again. */
const OL_RETURN_PO_COLS = [317, 318, 319];

/** Stage 7/Payment Status's own pipeline — explicit request 2026-10-03
 *  ("Stage 7 (Payment status)... hod --- ceo --- and vr --- utr ---
 *  completed"). HOD/CEO are NOT new columns — they're the SAME Stage 6 (SD
 *  Refunds) decision, read from refunds.service.js and just displayed again
 *  here (see StageDetailModal.jsx's PAYMENT_STATUS_STAGE block); no new
 *  approval happens. VR ("Voucher Raised") and UTR (the bank's transfer
 *  reference number) are the two genuinely new steps:
 *   - VR has no field of its own to submit — a custom action
 *     (saveOffLeaseVoucherRaised below) just stamps these 3 columns, same
 *     Status/Timestamp/User shape as every other custom action in this file
 *     (Hold, Move To Stage, ...).
 *   - UTR IS a real STAGE_FIELDS[8] field (col 351, required, shown only
 *     once VR is done — see stageFields.js's poRequiredShown-style showIf)
 *     — submitting it goes through the NORMAL saveOffLeaseStage(Fast) path,
 *     which is what actually marks this stage (statusCol 106) "Completed",
 *     same as every other stage's own Save Stage. No separate UTR status
 *     column needed: a non-blank col 351 IS the completion record.
 *  Columns 348-351, right after SD Refunds' own 345-347 — OL_HEADERS.length
 *  is 348, confirmed before picking these (same check as 345-347's own doc
 *  comment describes). */
const OL_VR_STATUS_COL = 348;
const OL_VR_TIMESTAMP_COL = 349;
const OL_VR_USER_COL = 350;
const OL_UTR_NUMBER_COL = 351;
/** VR's own Voucher Number — explicit follow-up 2026-11-19 ("whrer its vr
 *  no"): VR originally shipped (2026-10-03) as a pure status stamp with no
 *  number of its own, by explicit design (see the doc comment above) — but
 *  once Payment Status started showing HOD/Accounts/CEO/VR/UTR all as a
 *  pipeline, a VR step with "Completed" and no number read as incomplete
 *  next to UTR's own real number. col_399, not part of the 348-351 block
 *  above (adding a 4th slot there would mean this is really a real field,
 *  which it now is — kept visually grouped with VR on the form instead via
 *  stageFields.js's showIf, same convention OL_UTR_NUMBER_COL already
 *  uses). NOT 359 — BUG FOUND AND FIXED same day, before this ever shipped:
 *  359-397 are OL_CABIN_ITEMS' own statusCol/photoCol/remarkCol block (Fan's
 *  statusCol is literally 359), missed by the first pass's "col_359 unused"
 *  grep because those are written as `statusCol: 359` object properties, not
 *  a `col_359`/`COL = 359` pattern. 399 is the real first free column, right
 *  after OL_EMAIL_CONFIRMATION_COL (398) — confirmed via a grep for every
 *  col_N/`*COL = N`/`*Col: N` pattern in the 398-499 range, not just the
 *  narrower patterns the first check used. */
const OL_VR_NUMBER_COL = 399;

/** The synthetic "actor" for the VR/UTR auto-fetch feature (explicit
 *  request 2026-12-02 — see _autoFetchVrUtrForPendingStage8's own doc
 *  comment further down). There is no real logged-in user behind this
 *  write, so saveOffLeaseVoucherRaised/saveOffLeaseStage (the two replay
 *  targets it ultimately goes through — see enqueueSheetReplay's own
 *  "point at the original functions" convention) both special-case this
 *  exact sentinel to skip their normal per-user checkActionPermission call,
 *  the same way markOffLeaseSdRefundSubmitted/markOffLeaseSdRefundApproved
 *  and every other system-initiated write in this file has no permission
 *  check at all. Defined once, up here, so both call sites and both
 *  permission-check special-cases reference the exact same string. */
const AUTO_VR_UTR_ACTOR = 'system (auto AC-FMS fetch)';

/** Stage 8 (Payment Done, internal 12)'s own Timestamp/User/Status/Remark
 *  quad — see OL_STAGE_INFO[12]'s own doc comment for the full history.
 *  Named here (rather than only the raw numbers in OL_STAGE_INFO) because
 *  saveOffLeasePaymentDone/Fast below need to address User and Remark
 *  individually — Status/Timestamp alone wouldn't need separate constants,
 *  but splitting only two of the four read worse than naming all four. */
const OL_PAYMENT_DONE_REMARK_COL = 400;
const OL_PAYMENT_DONE_TIMESTAMP_COL = 401;
const OL_PAYMENT_DONE_USER_COL = 402;
const OL_PAYMENT_DONE_STATUS_COL = 403;

/** Stage 4A — Inspection Approval, explicit request 2026-12-02 ("stage 4 ke
 *  baad stage 4A inspection approval stage add"). NOT a hard gate (does not
 *  block Stage 5/Final Billing from starting — confirmed explicitly, unlike
 *  Stage 1A blocking Stage 2) — it's a review/edit step Akash completes on
 *  his own: he sees the SAME Container Inspection / Machine Check points
 *  Stage 4 already submitted (read-only, via the existing `inspection`/
 *  `machine` sub-objects getOffLeaseContainerDetail already attaches to the
 *  stage-3 entry) plus his own editable amount per point AND the ability to
 *  add brand-new line items Stage 4's own fixed checklist has no column
 *  for. Rather than reserving a parallel "Akash amount" column for every
 *  one of OL_INSPECTION_POINTS/OL_MACHINE_POINTS/OL_CABIN_ITEMS (20+ items,
 *  and still no way to add a genuinely NEW one), his edits are kept as one
 *  JSON array in OL_INSPECTION_APPROVAL_ITEMS_COL:
 *  `[{ item, originalEstimate, akashAmount, remark }, ...]` — pre-seeded
 *  from Stage 4's own data the first time the queue reads it (never
 *  written until Akash actually saves), editable/appendable from there.
 *  On Reject, Stage 4 (internal 3) itself reopens for correction — same
 *  "Sent Back" marker + clear-on-resubmit shape as Stage 1A's own
 *  saveOffLeaseSendBackFromApproval / the stageNum===1 clear block in
 *  saveOffLeaseStage(Fast), scoped here to stageNum===3 instead (see
 *  saveOffLeaseInspectionApprovalActionFast and the stageNum===3 clear
 *  block below). */
const OL_INSPECTION_APPROVAL_REMARK_COL = 404;
export const OL_INSPECTION_APPROVAL_TIMESTAMP_COL = 405;
const OL_INSPECTION_APPROVAL_USER_COL = 406;
export const OL_INSPECTION_APPROVAL_STATUS_COL = 407;
const OL_INSPECTION_APPROVAL_ITEMS_COL = 408;

/** Stage 4.5 — Final Confirmation, explicit request 2026-12-03 ("stage 4A
 *  approval then Stage 4.5 for final confirmation for client"): an internal
 *  team member marks the container confirmed WITH the client (phone/email/
 *  WhatsApp, outside this app — confirmed explicitly, no client-facing
 *  link/portal) once Stage 4A (Akash) has Approved, before the row is
 *  considered fully settled on the damage side. Two tabs, both inside this
 *  one stage (confirmed explicitly — not two separate dashboard cards):
 *  "Final Confirmation" = Stage 4A Approved AND this status still blank;
 *  "Send Back Pending" = this status is 'Sent Back' — a pure tracking view,
 *  no action lives there, since correcting it means Reject reopens Stage 4A
 *  (same "Reject reopens the stage before it" shape Stage 4A itself uses
 *  for Stage 4) and Akash re-approving clears this stage's own "Sent Back"
 *  marker (see the clear block in saveOffLeaseInspectionApprovalAction(Fast)
 *  below), moving the row back into "Final Confirmation" fresh. */
const OL_FINAL_CONFIRMATION_REMARK_COL = 409;
export const OL_FINAL_CONFIRMATION_TIMESTAMP_COL = 410;
const OL_FINAL_CONFIRMATION_USER_COL = 411;
export const OL_FINAL_CONFIRMATION_STATUS_COL = 412;

/** Stage 4.5's own 4-row cost table — explicit request 2026-12-04, screenshot
 *  of a sheet with rows Repair Estimate (Inspection) / Transport Bill / SD
 *  Amount / Outstanding Amount, each carrying Amount / Client Emails Send
 *  (Yes-No) / Client Approval (Yes-No) / File Upload (a Drive link) /
 *  Invoice (free text note — confirmed explicitly: label only, no actual
 *  invoice-generation action lives here). Manual tracking throughout
 *  (confirmed explicitly — no auto-email, no auto-approval): the internal
 *  team member fills this in themselves after talking to the client outside
 *  the app, same as the rest of Stage 4.5. One JSON-blob column (index 413,
 *  "Final Confirmation Table") rather than 20 fixed columns — same
 *  "repeating items don't get a fixed per-row column scheme" convention as
 *  OL_INSPECTION_APPROVAL_ITEMS_COL above. _seedFinalConfirmationTable below
 *  gives every row its first-load default shape so the frontend never has
 *  to special-case "no data yet". */
const OL_FINAL_CONFIRMATION_TABLE_COL = 413;

const OL_FINAL_CONFIRMATION_TABLE_ROWS = [
  { key: 'repairEstimate', label: 'Repair Estimate (Inspection)', invoiceNote: "If Client Approval = No, create PI (Proforma Invoice)" },
  { key: 'transportBill', label: 'Transport Bill', invoiceNote: 'If Client Approval = Yes, create Tax Invoice' },
  { key: 'sdAmount', label: 'SD Amount', invoiceNote: '' },
  { key: 'outstandingAmount', label: 'Outstanding Amount', invoiceNote: '' }
];

function _seedFinalConfirmationTable() {
  return OL_FINAL_CONFIRMATION_TABLE_ROWS.map((r) => ({
    key: r.key, label: r.label, invoiceNote: r.invoiceNote,
    amount: '', clientEmailSent: '', clientApproval: '', fileUrl: '',
    // PI / Tax Invoice upload — explicit follow-up 2026-12-04 ("ek col yaha
    // woh add hoga ki PI / tax invoice", then "stage 4.5 mai yah nahi
    // rahega"): the `invoiceNote` column above was always just a static
    // hint ("If Client Approval = No, create PI..."); this is the actual
    // uploaded document, editable from Stage 5's Billing form ONLY (not
    // FinalConfirmationQueue.jsx — explicitly removed from there).
    piTaxInvoiceUrl: '',
    // Shivani's Amount verification — explicit follow-up 2026-12-04 ("ek
    // shivani maam ka yes and no karo and amount jo correct hai tho same
    // amount aaye and wrong hai tho type ka option deo"), Stage 5 only
    // (same precedent as piTaxInvoiceUrl above): Yes/No on whether the
    // Amount fetched from Stage 4.5 is correct. Blank/'Yes' shows that
    // Amount read-only (never silently edited); 'No' is the only state that
    // unlocks a typed correction — see FinalConfirmationTableEditor.jsx's
    // own doc comment on the frontend.
    shivaniCorrect: '',
    // The typed-in correction itself — explicit follow-up 2026-12-04
    // ("stge4.5 mia amount daal and tsge 5 mai no likhe ke alg amount dala
    // tho rewrite naho hona chhaiye hai"): kept in its OWN field, separate
    // from `amount` above, so Shivani's correction in Stage 5 never
    // overwrites the original Stage 4.5/Akash-sourced `amount` value that
    // Stage 4.5's own queue still reads and displays.
    correctedAmount: ''
  }));
}

/** Shared read for the Final Confirmation table — explicit follow-up
 *  2026-12-04 ("stage 4.5 rahega na woh fetch hona chahiye"): Stage 5's own
 *  Billing form now needs this same read (as a reference fetch, same as
 *  the Container Detail page's finalConfirmation.table and the Final
 *  Confirmation queue's own row build), so it's factored out once instead
 *  of a third copy of the same JSON-parse + seed-if-approved-and-empty
 *  logic. */
/** True when the row reached Stage 4.5 by a Purchased / Location Change move
 *  (no Stage 4 inspection, no Stage 4A approval) rather than the normal door. */
function _fcLandedByMove(row) {
  return OL_FINAL_CONFIRMATION_MOVE_REASONS.has(safeStr(row[OL_MOVE_REASON_COL]).trim())
    && safeStr(row[OL_INSPECTION_APPROVAL_STATUS_COL]).trim() !== 'Approved';
}

function _readFinalConfirmationTableForRow(row) {
  let table = [];
  try { table = JSON.parse(safeStr(row[OL_FINAL_CONFIRMATION_TABLE_COL]) || '[]'); } catch (e) { table = []; }
  /* Seeded for the Purchased / Location Change moves too: they land at 4.5
     with no Stage 4A approval, and without the seed their table was empty —
     nothing to fill in or confirm. (No repair estimate to prefill there.) */
  if (!table.length && (safeStr(row[OL_INSPECTION_APPROVAL_STATUS_COL]).trim() === 'Approved'
    || OL_FINAL_CONFIRMATION_MOVE_REASONS.has(safeStr(row[OL_MOVE_REASON_COL]).trim()))) {
    table = _seedFinalConfirmationTable();
    /* A Purchased / Location Change move never ran an inspection, so there is
       no Repair Estimate (Inspection) line — and no PI / Tax Invoice to raise
       for one. Only the other three rows apply. */
    if (_fcLandedByMove(row)) table = table.filter((t) => t.key !== 'repairEstimate');
    let apprItems = [];
    try { apprItems = JSON.parse(safeStr(row[OL_INSPECTION_APPROVAL_ITEMS_COL]) || '[]'); } catch (e) { apprItems = []; }
    const approvedTotal = _olApprovedInspectionTotal(apprItems);
    if (approvedTotal > 0) {
      const repairRow = table.find((t) => t.key === 'repairEstimate');
      if (repairRow) repairRow.amount = String(approvedTotal);
    }
  }
  return table;
}

/** Inspection repair cost per container+lease for the SD Refund calculation
 *  table (request 2026-12-24) — the Repair Estimate amount of the Stage 4.5
 *  Final Confirmation table, i.e. the figure Stage 5 billing starts from.
 *  Returns a lookup (container, leaseId) -> number; 0 when nothing was
 *  estimated. One Mongo-mirror read, no live Sheets call. */
export async function getInspectionRepairCostLookup() {
  const { rows } = await getSheetDataFromMongo(OL_SHEET);
  const byKey = new Map();
  for (const r of rows) {
    const ck = normKey(r[0]);
    if (!ck) continue;
    let amt = 0;
    try {
      const t = _readFinalConfirmationTableForRow(r).find((x) => x.key === 'repairEstimate');
      const n = Number(safeStr(t?.amount).replace(/,/g, ''));
      if (Number.isFinite(n)) amt = n;
    } catch (e) { /* unreadable table -> 0 */ }
    byKey.set(`${ck}|${normKey(r[1])}`, amt);
    if (!byKey.has(ck)) byKey.set(ck, amt);
  }
  return (container, leaseId) => byKey.get(`${normKey(container)}|${normKey(leaseId)}`) ?? byKey.get(normKey(container)) ?? 0;
}

/* Stage 4.5 invoice step — explicit request 2026-12-19. Christopher ticks
   "PI raised" (Client Approval = No) or "Tax Invoice raised" (= Yes) on a
   row; Accounts is mailed, makes the PI / Tax invoice and uploads it on the
   same row, and for a PI also records Payment Received. Stored on the row
   itself (the table is JSON): invoiceRaised, invoiceFileUrl, paymentReceived. */
// Only the Repair Estimate row carries Client Approval (explicit request 2026-12-19).
function _fcRowIsPi(r) { return r?.key === 'repairEstimate' && safeStr(r?.clientApproval).trim() === 'No'; }
function _fcRowIsTax(r) { return r?.key === 'repairEstimate' && safeStr(r?.clientApproval).trim() === 'Yes'; }

/** What still stops this container moving on to Stage 5: every ticked PI row
 *  and every ticked Tax row needs its invoice
 *  uploaded (Payment Received was dropped 2026-12-23). Rows nobody ticked never block. */
export function finalConfirmationInvoiceBlockers(table) {
  const out = [];
  for (const r of Array.isArray(table) ? table : []) {
    if (!r || !r.invoiceRaised) continue;
    /* Payment Received removed 2026-12-23 (explicit request) — a PI and a Tax
       Invoice are both released by the uploaded file. */
    if ((_fcRowIsPi(r) || _fcRowIsTax(r)) && !safeStr(r.invoiceFileUrl).trim()) out.push(`${r.label}: ${_fcRowIsPi(r) ? 'PI' : 'Tax Invoice'} not uploaded yet`);
  }
  return out;
}

function _assertFinalConfirmationInvoicesReady(row) {
  let table = [];
  try { table = JSON.parse(safeStr(row[OL_FINAL_CONFIRMATION_TABLE_COL]) || '[]'); } catch (e) { table = []; }
  const blockers = finalConfirmationInvoiceBlockers(table);
  if (blockers.length) throw new AppError(`Cannot confirm yet — waiting for Accounts. ${blockers.join('; ')}`);
}

/** The people who edit this table: Christopher (Stage 4.5) and Accounts
 *  (uploads the invoice, records payment). Accounts already holds the
 *  Stage 8 (Payment Done) permission, so that is reused rather than adding a
 *  positional key to the Team Accounts sheet. */
async function _checkFinalConfirmationTablePermission(userEmail) {
  if (isOutboxReplay()) return;
  if (await userHasAction(userEmail, 'offleasefinalconfirmation')) return;
  await checkActionPermission('offlease12', userEmail);
}

/* UPDATE 2026-12-29 (explicit request: "pi raised ka email ... auditor shivani
   pushpa mansi crm and acctp"): the "Please raise PI / Tax Invoice" mail is now
   LIVE — To: accounts.mumbai@, CC: Auditor, Shivani, Pushpa, Mansi, CRM. Set
   OL_FC_INVOICE_EMAIL_TESTING back to true to route it to the auditor alone. */
const OL_FC_INVOICE_EMAIL_TESTING = false;
const OL_FC_INVOICE_TEST_RECIPIENT = 'auditor@crystalgroup.in';
/* 2026-12-29: Accounts mailbox changed from acctp@ to accounts.mumbai@ (explicit request). */
const OL_FC_INVOICE_LIVE_TO = ['accounts.mumbai@crystalgroup.in'];
const OL_FC_INVOICE_LIVE_CC = [
  'auditor@crystalgroup.in',
  'shivani.dhall@crystalgroup.in',
  'pushpa.shetty@crystalgroup.in',
  'mansi.agarwal@crystalgroup.in',
  'crm@crystalgroup.in'
];
const OL_FC_RECORD_URL = 'https://lease.crystalgrp.xyz/off-lease/record';

function _escHtml(v) { return safeStr(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

/** Stamp WHO ticked an invoice box and WHEN (explicit request 2026-12-19: the
 *  page must show when the tick happened and whether the mail went out), and
 *  clear the stamps when a box is unticked. Idempotent: a row that already
 *  carries a stamp keeps it, so the outbox replay (which re-runs the central
 *  save with the stamped table) never re-stamps. */
/* Every checkbox event is kept for good (explicit request 2026-12-19: "checkbox
   all history store the mongodb and sheet"). The log lives on the row itself
   (invoiceHistory), in the same table cell Mongo and the Sheet both hold, so it
   is written to both by the normal save + outbox path with no new sheet or
   outbox kind. It is server-owned: only the server appends, and it survives an
   untick (which clears the live stamps but never the history). */
const FC_HISTORY_MAX = 100;
function _fcHistoryEvent(by, event) { return { at: dmyTime(new Date()), by: by || '', event }; }
function _fcCapHistory(h) { return h.length > FC_HISTORY_MAX ? h.slice(h.length - FC_HISTORY_MAX) : h; }

export function _fcStampTicks(oldTable, newTable, userEmail) {
  const old = new Map((Array.isArray(oldTable) ? oldTable : []).map((r) => [r.key, r || {}]));
  const now = dmyTime(new Date());
  const replay = isOutboxReplay();
  return (Array.isArray(newTable) ? newTable : []).map((r) => {
    if (!r) return r;
    const o = old.get(r.key) || {};
    // Server-owned: keep the longer of what is stored and what arrived (the outbox
    // replay re-runs this with the already-logged table, which must not be logged twice).
    const oldH = Array.isArray(o.invoiceHistory) ? o.invoiceHistory : [];
    const newH = Array.isArray(r.invoiceHistory) ? r.invoiceHistory : [];
    let history = newH.length > oldH.length ? newH : oldH;
    if (!replay) {
      const kind = _fcRowIsPi(r) ? 'PI' : _fcRowIsTax(r) ? 'Tax Invoice' : 'Invoice';
      const ev = [];
      if (r.invoiceRaised && !o.invoiceRaised) ev.push(`${kind} raised (box ticked)`);
      if (!r.invoiceRaised && o.invoiceRaised) ev.push(`${kind} box unticked`);
      if (r.invoiceRaised && r.invoiceFileUrl && r.invoiceFileUrl !== (o.invoiceFileUrl || '')) ev.push(`${kind} file uploaded`);
      if (r.invoiceRaised && (r.paymentReceived || '') !== (o.paymentReceived || '')) ev.push(`Payment Received: ${r.paymentReceived || 'cleared'}`);
      if (ev.length) history = _fcCapHistory([...history, ...ev.map((e) => _fcHistoryEvent(userEmail, e))]);
    }
    const withHistory = (row) => (history.length ? { ...row, invoiceHistory: history } : row);
    if (!r.invoiceRaised) {
      const { invoiceRaisedAt, invoiceRaisedBy, invoiceMailStatus, invoiceMailAt, invoiceHistory, ...rest } = r;
      return withHistory(rest);
    }
    if (r.invoiceRaisedAt) return withHistory(r);
    return withHistory(o.invoiceRaised
      ? r
      : { ...r, invoiceRaisedAt: now, invoiceRaisedBy: userEmail || '', invoiceMailStatus: (_fcRowIsPi(r) || _fcRowIsTax(r)) ? 'Sending…' : '' });
  });
}

/** Write the mail outcome back onto the ticked rows (read-modify-write on the
 *  CURRENT stored table, so a save made while the mail was going out is kept). */
async function _recordInvoiceMailResult(containerNo, rowNum, keys, status, actor) {
  try {
    const key = `row_${rowNum - 2}`;
    const doc = await getCollection(OL_SHEET).findOne({ key });
    if (!doc) return;
    let table = [];
    try { table = JSON.parse(safeStr(doc.row?.[OL_FINAL_CONFIRMATION_TABLE_COL]) || '[]'); } catch (e) { table = []; }
    const at = dmyTime(new Date());
    let touched = false;
    table = table.map((r) => (keys.includes(r.key) && r.invoiceRaised
      ? (touched = true, { ...r, invoiceMailStatus: status, invoiceMailAt: at, invoiceHistory: _fcCapHistory([...(Array.isArray(r.invoiceHistory) ? r.invoiceHistory : []), _fcHistoryEvent('system', `Mail to Accounts: ${status}`)]) })
      : r));
    if (!touched) return;
    await getCollection(OL_SHEET).updateOne({ key }, { $set: { [`row.${OL_FINAL_CONFIRMATION_TABLE_COL}`]: JSON.stringify(table), updatedAt: new Date() } });
    cacheRemove(`mongo_raw_v1:${OL_SHEET}`);
    await enqueueSheetReplay('offlease.saveOffLeaseFinalConfirmationTable', [containerNo, table, actor || '', rowNum], { actor: actor || '' });
  } catch (e) {
    console.error('[OL-4.5-INVOICE-MAIL] could not record the mail result:', e?.message || e);
  }
}

/* ---- No-login Accounts invoice page (explicit request 2026-12-19) ----------
   The Accounts mail links here. The signed token is the credential; it is
   signed with a secret DERIVED from the Stage 4A one, so an invoice link can
   never be replayed against the Stage 4A review endpoints (or vice versa). */
const FC_INVOICE_LINK_BASE_URL = 'https://lease.crystalgrp.xyz/final-confirmation-invoice';
const FC_INVOICE_PURPOSE = 'fc-invoice';
function _fcInvoiceSecret() { return env.inspectionApprovalLinkSecret ? `${env.inspectionApprovalLinkSecret}:${FC_INVOICE_PURPOSE}` : ''; }
function _mintFcInvoiceLink(rowNum, containerNo) {
  const secret = _fcInvoiceSecret();
  if (!secret) return null;
  const token = signLink({ rowNum, containerNo, purpose: FC_INVOICE_PURPOSE }, FC_INVOICE_PURPOSE, secret, INSPECTION_APPROVAL_REVIEW_TOKEN_TTL_SECS);
  return `${FC_INVOICE_LINK_BASE_URL}?rowNum=${rowNum}&containerNo=${encodeURIComponent(containerNo)}&token=${encodeURIComponent(token)}`;
}
function _verifyFcInvoiceToken(token, rowNum, containerNo) {
  const secret = _fcInvoiceSecret();
  if (!secret) throw accessDenied('Invoice links are not enabled on this server.');
  let payload;
  try { payload = verifyLink(token, FC_INVOICE_PURPOSE, secret); } catch (e) {
    console.warn(`[OL-4.5-INVOICE-LINK] verify failed for row ${rowNum}/${containerNo}: ${e?.message || e}`);
    throw accessDenied('This invoice link is invalid or has expired.');
  }
  if (payload.purpose !== FC_INVOICE_PURPOSE || Number(payload.rowNum) !== Number(rowNum) || safeStr(payload.containerNo).trim() !== safeStr(containerNo).trim()) {
    throw accessDenied('This invoice link does not match the requested entry.');
  }
}
async function _fcInvoiceDoc(rowNum, containerNo, token) {
  _verifyFcInvoiceToken(token, rowNum, containerNo);
  const key = `row_${Number(rowNum) - 2}`;
  const doc = await getCollection(OL_SHEET).findOne({ key });
  if (!doc) throw notFound(`Row ${rowNum} not found`);
  const row = doc.row || [];
  if (safeStr(row[0]).trim() !== safeStr(containerNo).trim()) throw accessDenied('This invoice link does not match the requested entry.');
  return { key, row };
}

/** What the no-login page shows: the container, the Stage 4A inspection lines
 *  with final amounts, and the Stage 4.5 table with each ticked invoice. */
export async function getFinalConfirmationInvoiceForLink(rowNum, containerNo, token) {
  const { row } = await _fcInvoiceDoc(rowNum, containerNo, token);
  let items = [];
  try { items = JSON.parse(safeStr(row[OL_INSPECTION_APPROVAL_ITEMS_COL]) || '[]'); } catch (e) { items = []; }
  if (!items.length) { try { items = _seedInspectionApprovalItems(row); } catch (e) { items = []; } }
  const lines = items.filter((it) => safeStr(it?.item).trim()).map((it) => ({
    section: safeStr(it.section), item: safeStr(it.item), status: safeStr(it.status), photo: safeStr(it.photo),
    originalEstimate: safeStr(it.originalEstimate), akashAmount: safeStr(it.akashAmount),
    finalAmount: _olFinalLineAmount({ akashAmount: safeStr(it.akashAmount), originalEstimate: safeStr(it.originalEstimate) })
  }));
  const num = (v) => { const n = Number(safeStr(v).replace(/,/g, '')); return Number.isFinite(n) ? n : 0; };
  return {
    container: safeStr(row[0]), clientName: safeStr(row[5]), leaseId: safeStr(row[1]), rowNum: Number(rowNum),
    inspection: { lines, originalTotal: lines.reduce((a, l) => a + num(l.originalEstimate), 0), finalTotal: lines.reduce((a, l) => a + num(l.finalAmount), 0) },
    table: _readFinalConfirmationTableForRow(row),
    accountsNotes: await getAccountsLinkNotes(safeStr(row[0]), safeStr(row[1])).catch(() => [])
  };
}

/** The CRM mail for an Accounts remark / query. Pure (no I/O) so it can be tested. */
export function buildAccountsNoteMail({ leaseId, containerNo, clientName, kind, text, link }) {
  const k = safeStr(kind).toLowerCase() === 'query' ? 'Query' : 'Remark';
  const subject = `Accounts ${k.toLowerCase()} — ${leaseId ? `${leaseId} · ` : ''}${containerNo} (${clientName || '-'})`;
  const th = 'padding:6px 10px;border:1px solid #ddd;background:#f4f4f4;text-align:left;';
  const td = 'padding:6px 10px;border:1px solid #ddd;';
  const html = `<div style="font-family:Arial,sans-serif;font-size:13px;">
    <p>Accounts has added a <strong>${k.toLowerCase()}</strong> at Stage 4.5 (Invoice Request):</p>
    <table style="border-collapse:collapse;font-family:Arial,sans-serif;margin-bottom:8px;">
      <tr><th style="${th}">Off-Lease ID</th><td style="${td}">${_escHtml(leaseId)}</td></tr>
      <tr><th style="${th}">Container No</th><td style="${td}">${_escHtml(containerNo)}</td></tr>
      <tr><th style="${th}">Client Name</th><td style="${td}">${_escHtml(clientName)}</td></tr>
      <tr><th style="${th}">${k}</th><td style="${td}">${_escHtml(text).replace(/\n/g, '<br>')}</td></tr>
    </table>
    ${link ? `<p><a href="${_escHtml(link)}">Open ${_escHtml(containerNo)} in the LMS</a></p>` : ''}
  </div>`;
  const body = [`Off-Lease ID: ${leaseId || '-'}`, `Container: ${containerNo}`, `Client: ${clientName || '-'}`, '', `${k}: ${text}`, ...(link ? ['', link] : [])].join('\n');
  return { subject, html, body };
}

/** Mail CRM the Accounts remark / query. Best-effort: a mail failure never
 *  fails or rolls back the save (the note is already stored). */
async function _notifyCrmAccountsNote(row, containerNo, kind, text, opts = {}) {
  try {
    if (isOutboxReplay()) return;
    const leaseId = safeStr(row[1]);
    const clientName = safeStr(row[5]);
    const q = new URLSearchParams({ container: containerNo });
    if (leaseId) q.set('leaseId', leaseId);
    const mail = buildAccountsNoteMail({ leaseId, containerNo, clientName, kind, text, link: `${OL_FC_RECORD_URL}?${q}` });
    const sent = await sendMail({
      to: opts.to || OL_FC_PI_UPLOADED_TO.join(','),
      subject: `${opts.to ? '[TEST] ' : ''}${mail.subject}`,
      body: mail.body, html: mail.html
    });
    if (!sent?.ok || sent.stub) console.error('[OL-4.5-ACCOUNTS-NOTE-MAIL] not sent:', sent?.error || 'mail not configured');
    else console.log(`[OL-4.5-ACCOUNTS-NOTE-MAIL] ${containerNo}: ${kind} -> ${opts.to || OL_FC_PI_UPLOADED_TO.join(',')}`);
  } catch (e) {
    console.error('[OL-4.5-ACCOUNTS-NOTE-MAIL] failed (note saved):', e?.message || e);
  }
}

/** Accounts adds a Remark or a Query from the no-login page: stored in the
 *  record's remark thread, then CRM is mailed. Mongo-first like every remark. */
export async function addFinalConfirmationAccountsNoteViaLink(rowNum, containerNo, token, { kind, text } = {}) {
  const { row } = await _fcInvoiceDoc(rowNum, containerNo, token);
  const note = await addAccountsLinkNote({ containerNo: safeStr(row[0]), leaseId: safeStr(row[1]), kind, text });
  _notifyCrmAccountsNote(row, safeStr(row[0]), note.kind, note.text);
  return { note };
}

/** Accounts' action from the page: upload the PI / Tax invoice for one ticked
 *  row and, for a PI, record Payment Received. Mongo-first, Sheet via outbox. */
export async function saveFinalConfirmationInvoiceViaLink(rowNum, containerNo, token, rowKey, { base64Data, mimeType, fileName, paymentReceived } = {}) {
  const { key, row } = await _fcInvoiceDoc(rowNum, containerNo, token);
  if (safeStr(row[OL_FINAL_CONFIRMATION_STATUS_COL]).trim() !== '') throw new AppError('This container was already decided at Stage 4.5 — nothing more to upload.', 409);
  let table = [];
  try { table = JSON.parse(safeStr(row[OL_FINAL_CONFIRMATION_TABLE_COL]) || '[]'); } catch (e) { table = []; }
  const idx = table.findIndex((r) => r && r.key === rowKey && r.invoiceRaised && (_fcRowIsPi(r) || _fcRowIsTax(r)));
  if (idx === -1) throw new AppError('That invoice has not been requested for this container.', 400);
  const next = { ...table[idx] };
  const at = dmyTime(new Date());
  if (base64Data) {
    if (!fileName) throw new AppError('fileName is required', 400);
    const url = await uploadToDrive(base64Data, mimeType, fileName);
    if (!url) throw new AppError('The file could not be saved right now. Please try again in a minute.', 503);
    next.invoiceFileUrl = url;
    next.invoiceFileAt = at;
    next.invoiceFileBy = 'Accounts (via invoice link)';
    next.invoiceHistory = _fcCapHistory([...(Array.isArray(next.invoiceHistory) ? next.invoiceHistory : []), _fcHistoryEvent('Accounts (via invoice link)', `${_fcRowIsPi(next) ? 'PI' : 'Tax Invoice'} file uploaded`)]);
  }
  if (paymentReceived !== undefined) {
    const v = safeStr(paymentReceived).trim();
    if (!['', 'Yes', 'No'].includes(v)) throw new AppError('Payment Received must be Yes or No', 400);
    if (!_fcRowIsPi(next)) throw new AppError('Payment Received only applies to a PI.', 400);
    next.paymentReceived = v;
    next.paymentReceivedAt = v ? at : '';
    next.invoiceHistory = _fcCapHistory([...(Array.isArray(next.invoiceHistory) ? next.invoiceHistory : []), _fcHistoryEvent('Accounts (via invoice link)', `Payment Received: ${v || 'cleared'}`)]);
  }
  const oldTableForMail = JSON.parse(JSON.stringify(table));
  table[idx] = next;
  await getCollection(OL_SHEET).updateOne({ key }, { $set: { [`row.${OL_FINAL_CONFIRMATION_TABLE_COL}`]: JSON.stringify(table), updatedAt: new Date() } });
  cacheRemove(`mongo_raw_v1:${OL_SHEET}`);
  _notifyCrmPiUploaded(row, containerNo, oldTableForMail, table);
  await enqueueSheetReplay('offlease.saveOffLeaseFinalConfirmationTable', [containerNo, table, 'Accounts (via invoice link)', Number(rowNum)], { actor: 'Accounts (via invoice link)' });
  return { row: next, blockers: finalConfirmationInvoiceBlockers(table) };
}

/** Current Stage 4.5 table of one container, straight from the Mongo mirror. */
export async function readOffLeaseFinalConfirmationTableFast(containerNo, knownRow) {
  const docs = await getMongoRowsWithKeys(OL_SHEET);
  const found = _resolveOlMongoDoc(docs, containerNo, knownRow);
  if (!found) throw new AppError(`Not found: ${containerNo}`);
  return _readFinalConfirmationTableForRow(found.row);
}

/** Mail Accounts for every row newly ticked (old table vs new). Best-effort:
 *  a mail failure never fails or rolls back the table save. */
async function _notifyAccountsInvoiceTicked(row, containerNo, knownRow, oldTable, newTable, userEmail = '') {
  let freshKeys = [];
  try {
    const was = new Map((Array.isArray(oldTable) ? oldTable : []).map((r) => [r.key, !!r.invoiceRaised]));
    const fresh = (Array.isArray(newTable) ? newTable : []).filter((r) => r && r.invoiceRaised && !was.get(r.key) && (_fcRowIsPi(r) || _fcRowIsTax(r)));
    if (!fresh.length) return;
    freshKeys = fresh.map((r) => r.key);
    const leaseId = safeStr(row[1]);
    const clientName = safeStr(row[5]);
    const q = new URLSearchParams({ container: containerNo });
    if (leaseId) q.set('leaseId', leaseId);
    if (knownRow) q.set('row', String(knownRow));
    /* No-login page (explicit request 2026-12-19: "bina login ke container ka
       data dikhe ... woh PI upload kare") — signed like the Stage 4A review link,
       but with its own derived secret so it can never approve Stage 4A. Falls
       back to the normal login page if link signing is not configured. */
    const link = (knownRow && _mintFcInvoiceLink(knownRow, containerNo)) || `${OL_FC_RECORD_URL}?${q}`;

    /* Explicit request 2026-12-19 ("mails inspection report all final amount
       and requesting PI and tax create"): the mail carries the whole Stage 4A
       inspection report (same figures/photos as the Stage 4A decision mail,
       built by the same helper) plus the Stage 4.5 amounts, so Accounts can
       raise the invoice without opening the app first. */
    let items = [];
    try { items = JSON.parse(safeStr(row[OL_INSPECTION_APPROVAL_ITEMS_COL]) || '[]'); } catch (e) { items = []; }
    if (!items.length) { try { items = _seedInspectionApprovalItems(row); } catch (e) { items = []; } }
    const rep = await _buildInspectionReport(row, items, 'fc-photo', { finalOnly: true });
    const { th, td, money, itemsTable, attachments, finalTotal, originalTotal } = rep;

    const kindOf = (r) => (_fcRowIsPi(r) ? 'PI (Proforma Invoice)' : 'Tax Invoice');
    const requestLines = fresh.map((r) => `${kindOf(r)} — ${r.label}, amount ${safeStr(r.amount).trim() ? '₹' + _olMoney(r.amount) : '—'}`);
    const amountRows = (Array.isArray(newTable) ? newTable : []).filter((r) => r && safeStr(r.amount).trim() !== '');
    const amountsTable = amountRows.length ? `
      <table style="border-collapse:collapse;font-family:Arial,sans-serif;">
        <tr>${th('Final Confirmation (Stage 4.5)')}${th('Amount')}</tr>
        ${amountRows.map((r) => `<tr>${td(_escHtml(r.label))}${td(money(r.amount))}</tr>`).join('')}
      </table>` : '';
    const kinds = new Set(fresh.map((r) => (_fcRowIsPi(r) ? 'PI' : 'Tax Invoice')));
    const subject = `Please raise ${[...kinds].join(' / ')} — ${leaseId ? `${leaseId} · ` : ''}${containerNo} (${clientName || '-'})`;

    /* The inspection report also travels as an A4 PDF (explicit request
       2026-12-29: "inspection ke saath ek report ... pdf attachment"). Best
       effort: if it cannot be drawn the mail still goes with the in-body report. */
    let pdfAttachment = null;
    try {
      const photoBufs = new Map();
      for (const a of attachments) {
        const m = /-(\d+)\.jpg$/.exec(a.filename || '');
        if (m) photoBufs.set(Number(m[1]), a.content);
      }
      const pdf = await buildInspectionReportPdf({
        containerNo, clientName, leaseId, lines: rep.lines, originalTotal, finalTotal, photos: photoBufs,
        approval: {
          status: safeStr(row[OL_INSPECTION_APPROVAL_STATUS_COL]).trim(),
          by: safeStr(row[OL_INSPECTION_APPROVAL_USER_COL]).trim(),
          at: safeStr(row[OL_INSPECTION_APPROVAL_TIMESTAMP_COL]).trim(),
          remark: safeStr(row[OL_INSPECTION_APPROVAL_REMARK_COL]).trim()
        }
      });
      pdfAttachment = { filename: `Inspection-Report-${containerNo}.pdf`, content: pdf, contentType: 'application/pdf' };
    } catch (e) { console.error('[OL-4.5-INVOICE-MAIL] inspection PDF failed (mail still sent):', e?.message || e); }

    const html = `<div style="font-family:Arial,sans-serif;font-size:13px;">
      <p>Please <strong>create the ${[...kinds].join(' / ')}</strong> for:</p>
      <table style="border-collapse:collapse;font-family:Arial,sans-serif;margin-bottom:8px;">
        <tr>${th('Off-Lease ID')}${td(_escHtml(leaseId))}</tr>
        <tr>${th('Container No')}${td(_escHtml(containerNo))}</tr>
        <tr>${th('Client Name')}${td(_escHtml(clientName))}</tr>
      </table>
      <ul>${requestLines.map((l) => `<li>${_escHtml(l)}</li>`).join('')}</ul>
      <p>Upload it on the Stage 4.5 page:
         <a href="${link}">Open ${_escHtml(containerNo)}</a></p>
      ${amountsTable}
      <h4 style="margin:16px 0 6px;">Inspection report</h4>
      <p style="margin:0 0 6px;">Final approved total <strong>₹${_olMoney(finalTotal)}</strong></p>
      ${itemsTable}
    </div>`;
    const body = [
      `Off-Lease ID: ${leaseId || '-'}`, `Container: ${containerNo}`, `Client: ${clientName}`, '',
      'Please create:', ...requestLines, '',
      `Final approved total ₹${_olMoney(finalTotal)}`,
      'The full inspection report (per-line amounts and photos) is in the HTML version of this email and in the attached PDF.', '',
      'Upload on the Stage 4.5 page:', link
    ].join('\n');

    const liveTo = OL_FC_INVOICE_LIVE_TO.join(',');
    const to = OL_FC_INVOICE_EMAIL_TESTING || !liveTo ? OL_FC_INVOICE_TEST_RECIPIENT : liveTo;
    /* sendMail never throws — it returns { ok, stub, error } — so the outcome must
       be read from the result, or a failed or stubbed send is recorded as "Sent". */
    const sent = await sendMail({
      to,
      cc: OL_FC_INVOICE_EMAIL_TESTING ? undefined : OL_FC_INVOICE_LIVE_CC.join(','),
      subject: OL_FC_INVOICE_EMAIL_TESTING ? `[TEST] ${subject}` : subject,
      body: OL_FC_INVOICE_EMAIL_TESTING ? `*** TEST MODE — would go to ${liveTo || '(Accounts address not set)'}, CC ${OL_FC_INVOICE_LIVE_CC.join(', ')} ***\n\n${body}` : body,
      html,
      attachments: pdfAttachment ? [...attachments, pdfAttachment] : attachments
    });
    if (!sent?.ok) throw new Error(sent?.error || 'the mail server did not accept the message');
    if (sent.stub) throw new Error('mail is not configured on this server (nothing was sent)');
    console.log(`[OL-4.5-INVOICE-MAIL] ${containerNo}: ${requestLines.length} row(s) -> ${to}`);
    await _recordInvoiceMailResult(containerNo, knownRow, freshKeys, `Sent to ${to}${OL_FC_INVOICE_EMAIL_TESTING ? ' (test mode)' : ''}`, userEmail);
  } catch (e) {
    console.error('[OL-4.5-INVOICE-MAIL] failed (table save unaffected):', e?.message || e);
    if (freshKeys.length) await _recordInvoiceMailResult(containerNo, knownRow, freshKeys, `Failed — ${String(e?.message || e).slice(0, 120)}`, userEmail);
  }
}

/* When Accounts uploads a PI, CRM is told (explicit request 2026-12-29: "jab pi
   upload hoga tho mail jana chhaiye crm ko — offlease id, container, client
   name, pi"). The PI file itself is attached. No amounts in this mail. */
const OL_FC_PI_UPLOADED_TO = ['crm@crystalgroup.in'];

function _sniffFileExt(buf) {
  if (!buf || buf.length < 4) return '';
  if (buf.slice(0, 4).toString() === '%PDF') return '.pdf';
  if (buf[0] === 0x89 && buf[1] === 0x50) return '.png';
  if (buf[0] === 0xff && buf[1] === 0xd8) return '.jpg';
  return '';
}

/** Mail CRM for every PI row whose uploaded file is new (old table vs new).
 *  Best-effort: a mail failure never fails or rolls back the save, and an
 *  outbox replay never mails (the caller's own save already did). */
export async function _notifyCrmPiUploaded(row, containerNo, oldTable, newTable, opts = {}) {
  try {
    if (isOutboxReplay()) return;
    const was = new Map((Array.isArray(oldTable) ? oldTable : []).map((r) => [r.key, safeStr(r?.invoiceFileUrl).trim()]));
    const fresh = (Array.isArray(newTable) ? newTable : []).filter((r) => r && _fcRowIsPi(r)
      && safeStr(r.invoiceFileUrl).trim() && safeStr(r.invoiceFileUrl).trim() !== (was.get(r.key) || ''));
    if (!fresh.length) return;
    const leaseId = safeStr(row[1]);
    const clientName = safeStr(row[5]);
    for (const r of fresh) {
      const url = safeStr(r.invoiceFileUrl).trim();
      const attachments = [];
      try {
        const id = extractFileId(url);
        const buf = id ? await downloadFromDrive(id) : null;
        if (buf) attachments.push({ filename: `PI-${leaseId || 'OL'}-${containerNo}${_sniffFileExt(buf)}`, content: buf });
      } catch (e) { /* the link below still works */ }
      const html = `<div style="font-family:Arial,sans-serif;font-size:13px;">
        <p>The <strong>PI (Proforma Invoice)</strong> has been uploaded for:</p>
        <table style="border-collapse:collapse;font-family:Arial,sans-serif;">
          <tr><th style="padding:6px 10px;border:1px solid #ddd;background:#f4f4f4;text-align:left;">Off-Lease ID</th><td style="padding:6px 10px;border:1px solid #ddd;">${_escHtml(leaseId)}</td></tr>
          <tr><th style="padding:6px 10px;border:1px solid #ddd;background:#f4f4f4;text-align:left;">Container No</th><td style="padding:6px 10px;border:1px solid #ddd;">${_escHtml(containerNo)}</td></tr>
          <tr><th style="padding:6px 10px;border:1px solid #ddd;background:#f4f4f4;text-align:left;">Client Name</th><td style="padding:6px 10px;border:1px solid #ddd;">${_escHtml(clientName)}</td></tr>
        </table>
        <p>${attachments.length ? 'The PI is attached.' : `<a href="${_escHtml(url)}">Open the PI</a>`}</p>
      </div>`;
      const body = [`Off-Lease ID: ${leaseId || '-'}`, `Container: ${containerNo}`, `Client: ${clientName || '-'}`, '', attachments.length ? 'The PI is attached.' : `PI: ${url}`].join('\n');
      const sent = await sendMail({
        to: opts.to || OL_FC_PI_UPLOADED_TO.join(','),
        subject: `${opts.to ? '[TEST] ' : ''}PI uploaded — ${leaseId ? `${leaseId} · ` : ''}${containerNo} (${clientName || '-'})`,
        body, html, attachments
      });
      if (!sent?.ok || sent.stub) console.error('[OL-4.5-PI-UPLOADED-MAIL] not sent:', sent?.error || 'mail not configured');
      else console.log(`[OL-4.5-PI-UPLOADED-MAIL] ${containerNo}: PI -> ${opts.to || OL_FC_PI_UPLOADED_TO.join(',')}`);
    }
  } catch (e) {
    console.error('[OL-4.5-PI-UPLOADED-MAIL] failed (save unaffected):', e?.message || e);
  }
}

/** Sheet-reading-staff convenience columns for Stage 4A — explicit request
 *  2026-12-04 ("jo pending hai woh pending stauts dikhaye and an link bhi
 *  ek col mai deo"). See olHeaders.generated.js's own doc comment at these
 *  indices for why these are separate from the real
 *  OL_INSPECTION_APPROVAL_STATUS_COL rather than writing into it. */
const OL_INSPECTION_APPROVAL_PENDING_LABEL_COL = 414;
const OL_INSPECTION_APPROVAL_REVIEW_LINK_COL = 415;

/** Columns 40/41 ("VR NO"/"UTR") on the Refunds sheet ("Offlease Bills") —
 *  hand-added by Accounts directly in the live sheet, matching the exact
 *  columns Accounts' own external "A/C FMS" workbook already tracks (see
 *  acFmsVoucher.service.js's own doc comment). Explicit follow-up
 *  2026-11-19 ("yaha utr yaha pe bhi aan chhaiye hai jab fetch hota hai
 *  tho" — once UTR is fetched/saved here, it should also land in THIS
 *  sheet, which is the one Accounts actually looks at): once Stage 7 here
 *  confirms a VR Number (saveOffLeaseVoucherRaised/Fast) or a UTR Number
 *  (saveOffLeaseStage(Fast), stage 8), write it into the MATCHING Refunds
 *  row too — not just this sheet's own col_399/351.
 *
 *  Container No (37) / Off-Lease ID (39) duplicated here rather than
 *  imported from refunds.service.js's own CONTAINER_NO_COL/OFFLEASE_ID_COL
 *  (not exported there) — refunds.service.js already imports FROM this
 *  file (markOffLeaseSdRefundApproved and friends), so importing back from
 *  it here would create a circular module dependency. Confirmed matching
 *  live: refunds.service.js's REFUNDS_HEADERS array is 40 entries (0-39,
 *  ending at "Off-Lease ID"), so 40/41 are the first two columns genuinely
 *  outside it — exactly where the live sheet's own "VR NO"/"UTR" headers
 *  sit. */
const REFUNDS_SHEET_NAME = SHEETS.REFUNDS;
const REFUNDS_CONTAINER_NO_COL = 37;
const REFUNDS_OFFLEASE_ID_COL = 39;
const REFUNDS_VR_NO_COL = 40;
const REFUNDS_UTR_COL = 41;

/** Best-effort, never throws, never awaited by its callers (fire-and-forget
 *  — the VR/UTR save that triggered this must never be slowed down or
 *  failed by a problem writing to a DIFFERENT sheet). Finds every Refunds
 *  row covering this container (splitContainers — same multi-container
 *  joined-cell convention a bulk-submitted bill uses everywhere else in
 *  this app), scoped by Off-Lease ID too when given to avoid writing a
 *  different lease's bill. Never overwrites a value Accounts (or anything
 *  else) already put there — blank-only, same "don't clobber real data"
 *  rule this file uses elsewhere. */
async function _writeVrUtrToRefundsSheet(containerNo, offLeaseId, { vrNumber, utr } = {}) {
  if (!vrNumber && !utr) return;
  try {
    const { rows } = await getSheetDataFromMongo(REFUNDS_SHEET_NAME);
    const want = normKey(containerNo);
    const wantLease = normKey(offLeaseId);
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const containers = splitContainers(row[REFUNDS_CONTAINER_NO_COL] || '').map((c) => normKey(c));
      if (!containers.includes(want)) continue;
      if (wantLease) {
        const leaseIds = splitContainers(row[REFUNDS_OFFLEASE_ID_COL] || '').map((l) => normKey(l));
        if (leaseIds.length && !leaseIds.includes(wantLease)) continue;
      }
      const rn = i + 2;
      const updates = [];
      const mirrorPatch = {};
      if (vrNumber && !safeStr(row[REFUNDS_VR_NO_COL]).trim()) {
        updates.push({ range: `'${REFUNDS_SHEET_NAME}'!${colLetter(REFUNDS_VR_NO_COL)}${rn}`, values: [[vrNumber]] });
        mirrorPatch[`row.${REFUNDS_VR_NO_COL}`] = vrNumber;
      }
      if (utr && !safeStr(row[REFUNDS_UTR_COL]).trim()) {
        updates.push({ range: `'${REFUNDS_SHEET_NAME}'!${colLetter(REFUNDS_UTR_COL)}${rn}`, values: [[utr]] });
        mirrorPatch[`row.${REFUNDS_UTR_COL}`] = utr;
      }
      if (!updates.length) continue;
      await batchUpdateValues(updates);
      try {
        await getCollection(REFUNDS_SHEET_NAME).updateOne({ key: `row_${i}` }, { $set: { ...mirrorPatch, updatedAt: new Date() } });
      } catch (e) {
        console.error('[OL-VR-UTR-SYNC] Refunds mirror patch failed (reconcile will correct):', e?.message || e);
      }
    }
  } catch (e) {
    console.error('[OL-VR-UTR-SYNC] Could not write VR/UTR to Refunds sheet:', e?.message || e);
  }
}

/** Stage 1's "Container Photos" — several photos picked at once, combined
 *  client-side into ONE PDF before upload (ImagesToPdfFieldInput in
 *  StageDetailModal.jsx), so this is just a single 'file' value like any
 *  other, holding the merged PDF's Drive URL. Outside Stage 1's own
 *  startCol..endCol range (10-17), same reasoning as OL_RETURN_PO_COLS
 *  above. Added 2026-09-23 (explicit request). */
const OL_CONTAINER_PHOTOS_COL = 336;

/** Stage 1's "Final Billing Remark" — a dedicated remark distinct from the
 *  generic "Stage 1 Remark" (col_14), only meant to explain why Final
 *  Billing Date (col_13) isn't exactly one month after OL Intimation Date
 *  (col_10) — see billingRemarkRequired in frontend/stageFields.js. Outside
 *  Stage 1's own startCol..endCol range (10-17), same reasoning as
 *  OL_CONTAINER_PHOTOS_COL above. Added 2026-10-17 (explicit request). */
const OL_FINAL_BILLING_REMARK_COL = 352;

/** Stage 1's "SD Amount" — the security deposit amount on file at
 *  intimation time, explicit request 2026-10-29 ("add the sd amounts").
 *  Outside Stage 1's own startCol..endCol range (10-17), same reasoning as
 *  OL_FINAL_BILLING_REMARK_COL above. Distinct from Stage 5's own "Security
 *  Deposit Amount" (col 35) and Stage 6's "SD Amount to be Refunded"
 *  (refunds.service.js) — both filled much later in the process; this one
 *  is captured up front. */
const OL_SD_AMOUNT_COL = 353;

/** Stage 5's (Billing Reconciliation) "Ledger" file upload — explicit
 *  request 2026-10-30 ("one upload file option" / "ledger file u0load
 *  name"). col_356, not part of OL_STAGE5_EXTRA_COLS's own 305-316
 *  positional array (adding a 13th slot there would mean touching all 3 of
 *  that array's destructuring call sites for one unrelated field) — read
 *  as its own standalone line in getOffLeaseStageDetail's Stage 5 block,
 *  same reasoning OL_CONTAINER_PHOTOS_COL/OL_FINAL_BILLING_REMARK_COL/
 *  OL_SD_AMOUNT_COL above already use for landing outside their own
 *  stage's contiguous range. No write-side wiring needed — saveOffLeaseStage
 *  writes any col_N key in its payload generically (see that function's own
 *  "Write stage data" loop). */
const OL_BILLING_LEDGER_COL = 356;

/** Stage 5's (Billing Reconciliation) "Final Payable Amount (post
 *  adjustment, if any)" — explicit request 2026-10-30, same batch as
 *  OL_BILLING_LEDGER_COL above and outside this stage's own range for the
 *  same reason (see that constant's own doc comment). Distinct from
 *  col_306 "Outstanding Amount" — that's the raw figure before any
 *  adjustment; this is what's actually payable once Adjust Security
 *  Deposit (col_310/311) and any other reconciliation adjustment are
 *  applied. */
const OL_FINAL_PAYABLE_AMOUNT_COL = 357;

/** Stage 5's (Billing Reconciliation) own "SD Refund Amount to Pay" + its
 *  supporting document — explicit request 2026-12-04 ("sd refunds to pay
 *  amount and file upload", confirmed as a standalone Stage 5 field, not
 *  linked to the SD Refunds module's own "Amount to Pay" or to Stage 4.5's
 *  "SD Amount" row). Appended at the sheet's next-free columns (416-417,
 *  OL_HEADERS.length at the time), same reasoning OL_BILLING_LEDGER_COL/
 *  OL_FINAL_PAYABLE_AMOUNT_COL above already use — no write-side wiring
 *  needed, saveOffLeaseStage(Fast) writes any col_N key generically. */
export const OL_STAGE5_SD_REFUND_AMOUNT_COL = 416;
const OL_STAGE5_SD_REFUND_FILE_COL = 417;

/** Stage 1A's "Client to Client" decision (alongside Approve/Send Back/
 *  Reject) — the new client this container is going straight to. Added
 *  2026-09-23 (explicit request). See saveOffLeaseApprovalClientToClient. */
const OL_CLIENT_TO_CLIENT_NAME_COL = 337;

/**
 * Billing Reconciliation's (internal Stage 5) own data fields. NOT part of
 * OL_STAGE_INFO[5]'s startCol..endCol range (29..44) — that range's LAST four
 * columns (41-44) are Stage 5's own auto-written Remark/Timestamp/User/Status
 * quad (see saveOffLeaseStage's cellUpdates for statusCol/-1/-2/-3), and
 * every other stage's own field list correctly stops before that quad
 * (Stage 1's Remark sits at col_14 = 17-3, Stage 2's at col_20 = 23-3, by
 * design). Stage 5's field list used to claim col_43 ("Check if rentals
 * billed") and col_44 ("Outstanding Amount") — the SAME cells as its own
 * User/Status stamps, silently overwritten by "Completed"/the saver's email
 * on every single save — and col_45-55 for the rest, which collide with
 * Stage 6 (Transportation)'s own startCol:45. Found 2026-08-31 while chasing
 * "this field never shows what I saved" reports; zero rows had ever
 * accumulated real data in either colliding range, so nothing needed
 * recovering. Relocated here, mirroring how the Inspection Checklist/Cabin/
 * Technician fields were similarly appended once they outgrew a contiguous
 * block — see OL_STAGE_INFO's own header comment for that precedent. */
const OL_STAGE5_EXTRA_COLS = [305, 306, 307, 308, 309, 310, 311, 312, 313, 314, 315, 316];

/**
 * Stage 6 (FMS Closure, internal stage 8)'s "did we actually get paid"
 * questions — added 2026-09-17, appended at the sheet's next-free columns
 * (326-331, after col_325's Invoice Additional JSON). Not part of
 * OL_STAGE_INFO[8]'s startCol..endCol range (100-106) — same reasoning as
 * every other *_EXTRA_COLS array here, this stage outgrew its original
 * contiguous block. [transportPaid, outstandingPaid, inspectionPaid,
 * inspectionPaidProof, transportPaidProof, outstandingPaidProof] — the last
 * two added same day, once "add attachment for Yes" was extended from just
 * Inspection to all three questions. Written through the ordinary
 * saveOffLeaseStage path like Stage 5's own extras (no special save
 * function needed — that function writes any col_N key in the payload, not
 * just ones inside info.startCol..endCol).
 */
const OL_STAGE8_EXTRA_COLS = [326, 327, 328, 329, 330, 331];

/* FIXED, not derived — see LMS.js's long comment on this constant. A prior
   derived value (OL_HEADERS.length + 1) collided with real data whenever a
   field was added. Do not change this back to a derived value (a formula
   like OL_HEADERS.length + 1) — that's what this warning is about.
   The VALUE itself was wrong, though: 250 has no header at all (a stray,
   unused column) — confirmed 2026-08-08 against the live sheet, "Marked"
   was silently landing there while the real, documented column (134 = ED
   = "Move to Container master", see the comment on OL_STAGE3_EXTRA_COLS
   above) stayed blank. 134 is still a fixed literal, not a derived one. */
export const OL_MARKED_COL_1BASED = 134;

/* Switched from 'LEASE' 2026-09-01 — new records are now typed "OF00xx"
   directly into the sheet (OF0056..OF0062 confirmed live), so the
   auto-generator follows suit rather than minting a LEASE-prefixed ID nobody
   else is using anymore. Existing LEASE00xx rows are untouched (go-forward
   only) — see _peekNextLeaseIdNum, which reads across BOTH prefixes so the
   counter keeps counting up from whichever is higher, not restarting at
   OL_LEASE_ID_START just because the prefix changed. */
const OL_LEASE_ID_PREFIX = 'OF';
const OL_LEASE_ID_START = 28; // first-ever new Lease ID was LEASE0028
const OL_LEASE_ID_PAD = 4;

/**
 * Stages retired from the workflow. Stage 4 (Quotation / Order) was removed
 * 2026-08-10: a container now goes straight from Stage 3 (Inspection
 * Checklist) to Stage 5 (Billing Reconciliation).
 *
 * Retired, not deleted — OL_STAGE_INFO[4] and its columns are untouched, so
 * rows that already completed Stage 4 keep their data and it still shows in
 * the container lookup and its PDF. What changes is that Stage 4 is no longer
 * offered for entry and is skipped when working out which stage a container
 * is currently sitting at.
 *
 * NOTE: the Stage 4 quotation email (_sendOffLeaseQuotationEmail) fired on a
 * Stage 4 save, so retiring the stage stops those client emails.
 */
/**
 * The live workflow, IN ORDER:
 *   1 Intimation -> Approval gate (1A) -> 2 Transportation -> 3 Gate In ->
 *   4 Inspection -> 5 Final Billing -> 6 KAM
 *
 * These are INTERNAL stage numbers and the array order IS the workflow order —
 * it no longer ascends. Internal numbers stay fixed because they select the
 * sheet column range; only the sequence and the displayed number change.
 *
 * Get In (internal 7) and Inspection (internal 3) swapped on 2026-08-12: a
 * container is now inspected AFTER it has been received, not before.
 *
 * Retired: 2 (Lifting / Arrival), 4 (Quotation / Order, whose columns were
 * deleted from the sheet), and 10 (Off-Lease Stage 3 — see below). Their data
 * is preserved and still reported.
 *
 * STAGE 10 REMOVED 2026-09-22 (explicit request): a real internal stage 10
 * ("LR & Return Transportation", displayed as "Stage 3" between
 * Transportation and Gate In) was added 2026-09-18, then taken back out
 * entirely — its LR reference and Invoice fields are gone, not moved
 * anywhere. Its own status quad (332-335) and column data (317-325, except
 * the Return Transportation PO fields still owned by Stage 1 — see
 * OL_RETURN_PO_COLS) are simply never read again; 10 moved to
 * OL_RETIRED_STAGES so a container that already has data there before this
 * change still reports it, same treatment as 2 and 4. Gate In/Inspection/
 * Billing/KAM's displayed numbers shift back down by one each, undoing the
 * 2026-09-18 shift.
 *
 * SD REFUNDS ADDED 2026-10-01 (explicit request): internal stage 11 inserted
 * before 8, displaying as the new "Stage 6" — FMS Closed (still internal 8)
 * shifts from display 6 to display 7. Must stay in sync with WORKFLOW in
 * frontend/src/constants/stages.js. */
export const OL_ACTIVE_STAGE_NUMS = [1, 6, 7, 3, 5, 11, 8, 12];
const OL_RETIRED_STAGES = new Set([2, 4, 10]);

/* Internal numbers for the two stages the STAGE-10 hand-off moves between:
   the tab shown as "Stage 2 (Transportation)" and the one shown as
   "Stage 3 (Gate In)". Named because the display numbers are not the internal
   ones and reading `6` or `7` inline invites the wrong assumption. */
export const OL_STAGE2_INTERNAL = 6;
export const OL_STAGE3_INTERNAL = 7;

/** Container key for cross-sheet lookups — upper-cased alphanumerics only, so
 *  spacing and punctuation differences between sheets cannot miss. Must stay
 *  identical to normContainer() in stage8.service.js. */
const _containerKey = (v) => safeStr(v).toUpperCase().replace(/[^A-Z0-9]/g, '');

/**
 * Stage numbers shown to users, so the workflow reads 1..7 with no gap where
 * a retired stage used to be. Billing Reconciliation is internally stage 5
 * and displays as "Stage 4".
 *
 * DISPLAY ONLY. The internal number is the stage's identity — it selects the
 * column range in OL_STAGE_INFO, the offlease1..8 permission key and the API
 * route. Renumbering those would write data into another stage's columns.
 * Never map a display number back to a column.
 *
 * A retired stage has no display number: it is not part of the sequence, and
 * reusing its old number would collide with whichever stage now occupies that
 * position.
 */
/**
 * The stage that must be completed before `stage` can be worked — the nearest
 * ACTIVE stage before it, skipping retired ones. Returns null for the first
 * stage. Never use `stage - 1` for this: a retired stage's status column can
 * never be filled, so anything gated on it would stay empty forever.
 */
function _prevActiveStage(stage) {
  /* By POSITION in the workflow, not by numeric value — the sequence is
     1 -> 6 -> 7 -> 3 -> 5 -> 8, so "the previous stage" is the element
     before this one, which numeric comparison would get wrong. */
  const i = OL_ACTIVE_STAGE_NUMS.indexOf(Number(stage));
  if (i > 0) return OL_ACTIVE_STAGE_NUMS[i - 1];
  if (i === 0) return null;
  // A retired stage: gate on whatever precedes it in workflow order.
  return null;
}

/* Captions for the three SUB-stages — gates that sit inside the numbering
   rather than stages of their own, so they have no entry in
   OL_ACTIVE_STAGE_NUMS and stageCaption() cannot produce them. Written
   once here, in the same "Stage N · Label" shape the pipeline, the TAT
   page and the Move History already show. */
const OL_CAPTION_INSPECTION_APPROVAL = 'Stage 4A · Inspection Approval';
const OL_CAPTION_FINAL_CONFIRMATION = 'Stage 4.5 · Final Confirmation';

const OL_STAGE_DISPLAY = new Map(OL_ACTIVE_STAGE_NUMS.map((s, i) => [s, i + 1]));
const displayStageNum = (s) => OL_STAGE_DISPLAY.get(s) ?? null;
/** "Stage 4 · Gate In", or "Quotation / Order (retired)". */
const stageCaption = (s) => {
  const d = displayStageNum(s);
  return d ? `Stage ${d} · ${OL_STAGE_LABELS[s]}` : `${OL_STAGE_LABELS[s]} (retired)`;
};

// RENAMED 2026-09-18 (explicit request): 5 'Billing Reconciliation' -> 'Final
// Billing', 8 'FMS Closure' -> 'KAM'. RENAMED AGAIN 2026-09-29 (explicit
// request): 8 'KAM' -> 'FMS Closed'. RENAMED AGAIN 2026-10-03 (explicit
// request): 8 'FMS Closed' -> 'Payment Status' (see OL_STAGE_INFO[8]'s own
// doc comment). Must stay in step with ALL_STAGES in
// frontend/src/constants/stages.js.
const OL_STAGE_LABELS = {
  1: 'Off-Lease Intimation', 2: 'Lifting / Arrival', 3: 'Inspection Checklist',
  4: 'Quotation / Order', 5: 'Final Billing', 6: 'Transportation', 7: 'Gate In',
  8: 'Payment Status', 10: 'LR & Return Transportation', 11: 'SD Refunds',
  // ADDED 2026-11-19 — BUG FOUND AND FIXED (live report "stage 8 mai ...
  // undefined", confirmed via a direct getOffLeaseDashboardData call:
  // currentStage came back "Stage 8 · undefined"): this is a THIRD,
  // independent copy of the stage-label map (alongside OL_STAGE_INFO[12]'s
  // own `.label` and frontend's ALL_STAGES), missed when Stage 12 was
  // added. Must stay in step with both of those — see OL_STAGE_INFO[12]'s
  // own doc comment.
  12: 'Payment Done'
};

/* The real home of Order No and Client Name is "New Lease" only (see LMS.js
   comment: scanning "New lease reff"/"Operation sheet" too caused a wrong
   Order No to be picked for a reused container number). */
const OL_ORDER_SHEETS = [SHEETS.NEW_LEASE];

/* =============================================
   SMALL LOCAL HELPERS
============================================= */
function pad2(n) { return String(n).padStart(2, '0'); }
/** "dd/MM/yyyy HH:mm:ss" — matches verify.service.js's dmyTime() convention for Timestamp-type fields. */
function dmyTime(d) {
  return `${safeStr(d)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}
/** "dd-MM-yyyy HH:mm" — the exact format the original used for the rejection remark line. */
function fmtDMYHM(d) {
  return `${pad2(d.getDate())}-${pad2(d.getMonth() + 1)}-${d.getFullYear()} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
/** Substitutes for the original's `val instanceof Date ? Utilities.formatDate(val,...) : safeStr(val)` — see DATE HANDLING note above. */
function fmtCell(val) {
  const d = parseDate(val);
  return d ? formatDateVal(d) : safeStr(val);
}
/**
 * For money and quantity cells. These must NEVER go through fmtCell():
 * parseDate() treats a bare number as a date, so an estimate of 10000 came
 * back as "01-01-10000". Returns the number as plain text, or the raw string
 * if it isn't numeric.
 */
function fmtNumCell(val) {
  const s = safeStr(val).trim();
  if (s === '') return '';
  const n = Number(s.replace(/,/g, ''));
  return Number.isFinite(n) ? String(n) : s;
}
/** An estimate/amount cell as a NUMBER or nothing at all.
 *
 *  Unlike fmtNumCell above, which deliberately passes unparseable text
 *  through unchanged (right for a general display cell), a money column has
 *  no sensible non-numeric value — so anything that isn't a number is
 *  dropped rather than shown as if it were a figure.
 *
 *  BUG FOUND AND FIXED 2026-12-07 (explicit report: Stage 4A showed
 *  "Marked" in both Original Estimate and Final Amount for CICU4881946's
 *  "Inside and Outside Doors" line). That point's estimate lives at column
 *  EK/140, whose header still reads "Marked (legacy, unused)" — it was a
 *  "Marked" flag column before the Aug-2026 manual column deletions shifted
 *  the inspection block onto it, and the old text was never cleared. 21 of
 *  112 container rows still carry it. The sheet data is the real defect, but
 *  a money field must never render arbitrary leftover text regardless, and
 *  without this the junk would be stored into finalAmount and mailed out as
 *  a cost. */
function _olEstimateCell(val) {
  const s = safeStr(val).trim();
  if (s === '') return '';
  const n = Number(s.replace(/,/g, ''));
  return Number.isFinite(n) ? String(n) : '';
}
/** Frontend date inputs send "yyyy-MM-dd"; build via local Y/M/D components rather than
 *  `new Date(string)` (UTC parse -> possible day-roll). Falls back to a raw Date parse,
 *  then to null (caller keeps the raw string) if nothing parses. */
function parseFormDate(val) {
  const parts = String(val).split('-');
  if (parts.length === 3) {
    const y = parseInt(parts[0], 10), m = parseInt(parts[1], 10) - 1, d = parseInt(parts[2], 10);
    const dt = new Date(y, m, d);
    if (!isNaN(dt.getTime())) return dt;
  }
  const dt2 = new Date(val);
  return isNaN(dt2.getTime()) ? null : dt2;
}
function padWidth(arr, width) {
  const out = (arr || []).slice(0, width);
  while (out.length < width) out.push('');
  return out;
}
function trimTrailingBlanks(arr) {
  let end = arr.length;
  while (end > 0 && (arr[end - 1] === '' || arr[end - 1] == null)) end--;
  return arr.slice(0, end);
}

/** Raw formula read (no equivalent in googleSheets.service.js's wrapper functions,
 *  which all use UNFORMATTED_VALUE). Returns null if the sheet/range can't be read. */
async function getFormulasRange(sheetName, a1Range, ssId = env.googleSheetId) {
  try {
    const sheets = getSheetsClient();
    const res = await sheets.spreadsheets.values.get({
      spreadsheetId: ssId,
      range: `'${sheetName}'!${a1Range}`,
      valueRenderOption: 'FORMULA'
    });
    return res.data.values || [];
  } catch (e) {
    return null;
  }
}

/* =============================================
   TRACKING SHEET BOOTSTRAP / DYNAMIC COLUMN FINDER
============================================= */

/** Adapted from the original's (sheet, headerName) signature to (headers, headerName) —
 *  callers already have `headers` in hand from getSheetData, so no extra round trip per lookup. */
export function _findOlColumn(headers, headerName) {
  for (let h = 0; h < headers.length; h++) {
    if (headers[h] && String(headers[h]).trim().toLowerCase() === headerName) return h;
  }
  return -1;
}

export function _findOlColumnMulti(headers, names) {
  for (const n of names) {
    const col = _findOlColumn(headers, n);
    if (col >= 0) return col;
  }
  return -1;
}

/** Locates a row by container number (col A) rather than a client-cached row
 *  number, so a stale/differently-ordered list read (e.g. from the Mongo
 *  mirror) can never cause a write to land on the wrong row — see
 *  splendid-rolling-candy.md Phase 1a. Returns the 1-based sheet row number,
 *  or -1 if not found. Internal to _resolveOlRow's no-knownRow branch —
 *  every real caller goes through that, not this directly, so the ambiguous-
 *  duplicate case below is never bypassed. */
function _findOlRowByContainer(rows, containerNo) {
  const want = normKey(containerNo);
  if (!want) return -1;
  for (let i = 0; i < rows.length; i++) {
    if (normKey(rows[i][0]) === want) return i + 2;
  }
  return -1;
}

/**
 * Resolves the exact Off-Lease Tracking row for a read or write, preferring
 * a caller-supplied row number (validated against containerNo) over blind
 * first-match. Container No is NOT unique in this sheet — a container
 * re-leased after an earlier cycle keeps its old row alongside the new one
 * — confirmed live 2026-08-31: TRIU6681671 has both LEASE0027/Hetero Labs
 * Limited/Kolar AND LEASE0038/63Ideas Infolabs Pvt Ltd/Krishnagiri as
 * separate rows. Every one of getOffLeaseStageDetail/saveOffLeaseStage(Fast)
 * and the whole Hold/Move-To-Stage/Send-Back/Approval family used
 * first-match-by-container alone until this fix, which is how opening a
 * specific list row's "Open" button could silently show (and a submit could
 * silently WRITE) a completely different lease's data for the same
 * container — the exact bug class already fixed for the Deployed sheet, New
 * Lease and Verify Lease earlier this session, now closed here too.
 *
 * `knownRow` is the 1-based sheet row (item._rowNum from getOffLeaseData/
 * getOffLeaseApprovalData/getOffLeaseDashboardData — whichever list the
 * caller actually clicked a row in) the caller actually acted on. Throws a
 * clear "may have changed" error if it no longer matches rather than
 * silently falling through to a different row.
 *
 * HARDENED 2026-08-31 (user directive: this class of error must never
 * recur): omitting knownRow is safe ONLY when the container genuinely has
 * one row — first-match-by-container is used in that case exactly as
 * before. The moment a SECOND row for the same container exists, silently
 * picking "whichever comes first" is exactly the bug this whole fix closes,
 * so that case now throws a clear, actionable error instead of guessing —
 * every real call site already has a row number to pass (threaded through
 * on the frontend this same day); a caller that doesn't is a bug to fix at
 * the call site, not a case to silently paper over here. */
function _resolveOlRow(rows, containerNo, knownRow) {
  if (knownRow != null) {
    const row = rows[knownRow - 2];
    if (row && normKey(row[0]) === normKey(containerNo)) return knownRow;
    // ROW-DRIFT RECOVERY (2026-12-05) — knownRow is captured once (at the
    // original interactive write, or at Fast-path Mongo-write time for a
    // background outbox replay — see outbox.service.js's doc comment) and
    // can go stale by the time this runs against the CURRENT live sheet: a
    // manual row insert/delete in the live spreadsheet, or just the normal
    // lag between the Mongo-first write and its replay, shifts every row
    // below the edit. Confirmed symptom: a Fast-path Stage-1 write landed in
    // Mongo (the app shows it) but its queued replay kept throwing this same
    // "no longer matches" error against the drifted live row, so the live
    // Sheet never got the write — e.g. TRIU6616871/OF0123 (Celon
    // Laboratories). The 2026-08-31 hardening this touches was about never
    // silently guessing when a container is ambiguous (two real rows, e.g.
    // TRIU6681671) — it was never meant to fail on simple drift when the
    // container is still genuinely unique. So: re-locate by container number
    // first, and only still throw if that comes back ambiguous (>1) or
    // missing (0) — the exact cases the original hardening cared about.
    const recovered = _findOlRowByContainer(rows, containerNo);
    if (recovered !== -1) {
      let dupCount = 0;
      const want = normKey(containerNo);
      for (let i = 0; i < rows.length; i++) if (normKey(rows[i][0]) === want) dupCount++;
      if (dupCount === 1) {
        logger.warn(`[OL-ROW-DRIFT] ${containerNo}: knownRow ${knownRow} no longer matched, recovered at row ${recovered} (unambiguous) — row position drifted since this write was queued.`);
        return recovered;
      }
    }
    throw new AppError(`Row ${knownRow} no longer matches ${containerNo} — it may have changed. Refresh and try again.`);
  }
  const want = normKey(containerNo);
  if (!want) return -1;
  let first = -1, count = 0;
  for (let i = 0; i < rows.length; i++) {
    if (normKey(rows[i][0]) !== want) continue;
    count++;
    if (first === -1) first = i + 2;
  }
  if (count > 1) {
    throw new AppError(
      `${containerNo} has ${count} Off-Lease Tracking records — open it from its own list row (not by container number alone) so the exact one can be targeted.`
    );
  }
  return first;
}

/** Mongo-first equivalent of _resolveOlRow — same reasoning (including the
 *  2026-08-31 hardening: an unspecified row is only safe when the container
 *  is genuinely unique), resolves against getMongoRowsWithKeys' row_<n>-
 *  keyed docs (OL_SHEET's mirror is fullRefresh/position-keyed, precisely
 *  because container numbers here are not unique) instead of a live-Sheets
 *  row array. Returns the matched { key, row } doc, or undefined if
 *  genuinely not found — callers already check for that. */
function _resolveOlMongoDoc(docs, containerNo, knownRow) {
  if (knownRow != null) {
    const doc = docs.find((d) => d.key === `row_${knownRow - 2}`);
    if (!doc || normKey(doc.row[0]) !== normKey(containerNo)) {
      throw new AppError(`Row ${knownRow} no longer matches ${containerNo} — it may have changed. Refresh and try again.`);
    }
    return doc;
  }
  const want = normKey(containerNo);
  const allMatches = docs.filter((d) => normKey(d.row[0]) === want);
  if (allMatches.length > 1) {
    throw new AppError(
      `${containerNo} has ${allMatches.length} Off-Lease Tracking records — open it from its own list row (not by container number alone) so the exact one can be targeted.`
    );
  }
  return allMatches[0]; // undefined when genuinely not found — callers already check for that
}

let sheetEnsured = false;
/** Ensures the Off-Lease Tracking sheet exists with (at least) OL_HEADERS.length
 *  header columns, growing the header row if OL_HEADERS has grown since the
 *  sheet was created — mirrors the original's _ensureOffLeaseSheet(). Cached
 *  per-process after the first successful check (OL_HEADERS is a fixed
 *  constant for the life of a deployment, so re-checking every call is
 *  wasted round trips). */
export async function _ensureOffLeaseSheet() {
  if (sheetEnsured) return;
  await insertSheetIfMissing(OL_SHEET, OL_HEADERS);
  const wide = (await getRange(OL_SHEET, `A1:${colLetter(OL_HEADERS.length + 50)}1`))[0] || [];
  if (wide.length < OL_HEADERS.length) {
    const toWrite = [];
    for (let c = wide.length; c < OL_HEADERS.length; c++) toWrite.push(OL_HEADERS[c] || `Col ${c + 1}`);
    if (toWrite.length) {
      /* The grid has to be wide enough first — values.update cannot write past
         the sheet's existing column count, it fails with "exceeds grid
         limits" rather than growing the sheet. */
      await ensureColumnCount(OL_SHEET, OL_HEADERS.length);
      await updateRange(OL_SHEET, `${colLetter(wide.length)}1:${colLetter(OL_HEADERS.length - 1)}1`, [toWrite]);
    }
  }
  sheetEnsured = true;
}

/* ==================== ADMIN / DIAGNOSTIC / ONE-TIME MAINTENANCE TOOLS ====================
   All exposed as admin-only endpoints (ROLES_ADMIN_EMAILS gate, enforced in
   the controller) rather than dropped, per porting instructions — these were
   meant to be run once from the Apps Script editor, but are real tools that
   may be needed again. */

export async function restoreOffLeaseHeaderRowFromLatestBackup() {
  const sheets = getSheetsClient();
  const meta = await sheets.spreadsheets.get({ spreadsheetId: env.googleSheetId });
  const allSheets = meta.data.sheets || [];
  const mainMeta = allSheets.find((s) => s.properties.title === OL_SHEET);
  if (!mainMeta) return `No '${OL_SHEET}' sheet found.`;

  let backupName = null;
  for (let i = allSheets.length - 1; i >= 0; i--) {
    if (allSheets[i].properties.title.indexOf('Off-Lease Tracking BACKUP ') === 0) { backupName = allSheets[i].properties.title; break; }
  }
  if (!backupName) return "No sheet named 'Off-Lease Tracking BACKUP ...' found — nothing to restore from.";

  const wideBackup = (await getRange(backupName, 'A1:ZZZ1'))[0] || [];
  const headerRow = trimTrailingBlanks(wideBackup);
  await updateRange(OL_SHEET, `A1:${colLetter(Math.max(headerRow.length - 1, 0))}1`, [headerRow]);

  const wideMain = (await getRange(OL_SHEET, 'A1:ZZZ1'))[0] || [];
  const mainW = wideMain.length;
  if (mainW > headerRow.length) {
    await updateRange(OL_SHEET, `${colLetter(headerRow.length)}1:${colLetter(mainW - 1)}1`, [new Array(mainW - headerRow.length).fill('')]);
  }

  return `Restored header row from '${backupName}' (${headerRow.length} columns). ` +
    "Data rows were never touched by the failed run, so they're untouched and fine. " +
    'Next: run dumpOffLeaseTrackingHeaders() and send its full output before trying the reorder again.';
}

export async function dumpOffLeaseTrackingHeaders() {
  const wide = (await getRange(OL_SHEET, 'A1:ZZZ1'))[0] || [];
  const out = wide.map((h, i) => `${i}: ${h == null ? '' : String(h).trim()}`);
  const msg = out.join('\n');
  console.log('[OL-HEADERS-DUMP]', msg);
  return msg;
}

export async function fixQuotationEmailMarkedCollision() {
  const { rows } = await getSheetData(OL_SHEET);
  if (!rows.length) return 'No data rows.';

  const SCAN_FROM_1BASED = 168;
  const SCAN_TO_1BASED = OL_MARKED_COL_1BASED - 1; // 249
  const fromIdx0 = SCAN_FROM_1BASED - 1;
  const toIdx0 = SCAN_TO_1BASED - 1;

  let fixedRows = 0, cellsCleared = 0;
  const updates = [];
  for (let i = 0; i < rows.length; i++) {
    const rn = i + 2;
    let foundInRow = false;
    for (let c = fromIdx0; c <= toIdx0; c++) {
      const v = String(rows[i][c] == null ? '' : rows[i][c]).trim();
      if (v.toLowerCase() !== 'marked') continue;
      updates.push({ range: `'${OL_SHEET}'!${colLetter(c)}${rn}`, values: [['']] });
      cellsCleared++;
      foundInRow = true;
    }
    if (foundInRow) {
      updates.push({ range: `'${OL_SHEET}'!${colLetter(OL_MARKED_COL_1BASED - 1)}${rn}`, values: [['Marked']] });
      fixedRows++;
    }
  }
  if (updates.length) await batchUpdateValues(updates);
  const msg = `Scanned columns ${SCAN_FROM_1BASED}-${SCAN_TO_1BASED}. Fixed ${fixedRows} row(s), cleared ${cellsCleared} stray 'Marked' cell(s), consolidated to column ${OL_MARKED_COL_1BASED}.`;
  console.log('[OL-EMAIL-COLLISION-FIX]', msg);
  return msg;
}

export async function fixOffLeaseStageHeaders() {
  await _ensureOffLeaseSheet();
  await updateRange(OL_SHEET, `A1:${colLetter(OL_HEADERS.length - 1)}1`, [OL_HEADERS]);
  return `OK — header row updated (${OL_HEADERS.length} columns).`;
}

/** ONE-TIME MIGRATION — physically reorders every column of the Off-Lease
 *  Tracking sheet to Stage1->Stage8->Approval order. See LMS.js's long
 *  comment on the original for the full behavioral spec. Idempotent (guard
 *  at the top) and makes a full hidden backup copy before writing anything. */
export async function reorderOffLeaseTrackingColumns() {
  const sheets = getSheetsClient();
  const meta = await sheets.spreadsheets.get({ spreadsheetId: env.googleSheetId });
  const sheetMeta = (meta.data.sheets || []).find((s) => s.properties.title === OL_SHEET);
  if (!sheetMeta) return `No '${OL_SHEET}' sheet found — nothing to migrate.`;
  const sheetId = sheetMeta.properties.sheetId;

  const wideHeader = (await getRange(OL_SHEET, 'A1:ZZZ1'))[0] || [];
  const curHeaders = trimTrailingBlanks(wideHeader.map((h) => String(h == null ? '' : h).trim()));

  const { rows: dataRows } = await getSheetData(OL_SHEET, undefined, 'A1:ZZZ');
  const lastRow = dataRows.length + 1;
  const lastCol = Math.max(curHeaders.length, 1, ...dataRows.map((r) => r.length));
  if (lastRow < 1 || lastCol < 1) return 'Sheet is empty — nothing to migrate.';

  if (curHeaders.length > 163 && curHeaders[52] === 'Quotation Created?' && curHeaders[163] === 'Intimation Approval Status') {
    return 'Already in the new column order (checked columns 53 and 164) — nothing to do.';
  }

  const hasStage4Extras = curHeaders.length >= 167 &&
    curHeaders[164] === 'Quotation Created?' && curHeaders[165] === 'Quotation File' && curHeaders[166] === 'Quotation Amount';
  if (curHeaders.length > 164 && !hasStage4Extras) {
    return `ABORTED — the sheet has ${curHeaders.length} columns but they don't match the expected ` +
      "Stage 4 extra headers at 165-167 ('Quotation Created?'/'Quotation File'/'Quotation Amount'). " +
      'This migration doesn\'t recognize this layout, so nothing was changed. Header row logged for review.';
  }
  const oldWidth = hasStage4Extras ? 167 : 164;

  const anchors = {
    0: 'Container No', 24: 'Container Received Date', 59: 'Quotation Number',
    66: 'User', 122: 'Billing & Filing', 129: 'Intimation Approval Status',
    141: 'Stage 3 Photo: Container Close Up', 142: 'Gate Status'
  };
  for (const a of Object.keys(anchors)) {
    const ai = parseInt(a, 10);
    if (ai >= curHeaders.length || curHeaders[ai] !== anchors[a]) {
      console.log('[OL-REORDER] Current header row:', JSON.stringify(curHeaders));
      return `ABORTED — header mismatch at column ${ai + 1}: expected '${anchors[a]}', found '${curHeaders[ai] || '(blank)'}'. Nothing was changed — see server log for the full header row.`;
    }
  }
  console.log('[OL-REORDER] Current header row (pre-migration):', JSON.stringify(curHeaders));

  const map = {};
  function block(oldStart, oldEnd, newStart) { for (let o = oldStart; o <= oldEnd; o++) map[o] = newStart + (o - oldStart); }
  for (let b0 = 0; b0 <= 38; b0++) map[b0] = b0;
  block(39, 42, 48);
  block(43, 58, 62);
  map[59] = 53; map[60] = 54; map[61] = 57;
  block(62, 65, 58);
  block(66, 121, 78);
  block(122, 128, 156);
  block(129, 132, 163);
  // index 133 is the Marked-flag / Stage-3-photo collision cell — handled per-row below.
  block(134, 141, 40);
  block(142, 163, 134);
  if (hasStage4Extras) { map[164] = 52; map[165] = 55; map[166] = 56; }

  const newWidth = OL_HEADERS.length;

  // ---- Safety backup — full copy of the sheet before any write ----
  const stamp = new Date().toISOString().replace('T', ' ').replace(/\..+/, '').replace(/:/g, '-');
  const copyRes = await sheets.spreadsheets.sheets.copyTo({
    spreadsheetId: env.googleSheetId,
    sheetId,
    requestBody: { destinationSpreadsheetId: env.googleSheetId }
  });
  const backupSheetId = copyRes.data.sheetId;
  const backupName = `Off-Lease Tracking BACKUP ${stamp}`.substring(0, 100);
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId: env.googleSheetId,
    requestBody: {
      requests: [{ updateSheetProperties: { properties: { sheetId: backupSheetId, title: backupName, hidden: true }, fields: 'title,hidden' } }]
    }
  });
  clearSheetIdCache();
  console.log(`[OL-REORDER] Backup created: ${backupName}`);

  const readWidth = Math.max(lastCol, oldWidth);
  const oldRows = dataRows.map((r) => padWidth(r, readWidth));

  let markedRecovered = 0, photoKept = 0;
  const markedFlags = [];
  const newRows = oldRows.map((oldRow) => {
    const out = new Array(newWidth).fill('');
    let marked = '';
    for (let oi = 0; oi < oldRow.length; oi++) {
      const val = oldRow[oi];
      if (oi === 133) {
        if (String(val == null ? '' : val).trim().toLowerCase() === 'marked') {
          marked = 'Marked';
          markedRecovered++;
        } else if (val !== '' && val != null) {
          out[39] = val; // Stage 3 Photo: Left Side, new position
          photoKept++;
        }
        continue;
      }
      const ni = map[oi];
      if (ni === undefined) continue;
      out[ni] = val;
    }
    markedFlags.push([marked]);
    return out;
  });

  // ---- Write: new header row, then every row at its new position ----
  await updateRange(OL_SHEET, `A1:${colLetter(newWidth - 1)}1`, [OL_HEADERS]);
  if (newRows.length) {
    await updateRange(OL_SHEET, `A2:${colLetter(newWidth - 1)}${newRows.length + 1}`, newRows);
    await updateRange(OL_SHEET, `${colLetter(OL_MARKED_COL_1BASED - 1)}2:${colLetter(OL_MARKED_COL_1BASED - 1)}${markedFlags.length + 1}`, markedFlags);
  }

  // If the old sheet was somehow wider than the new layout, blank the leftover columns.
  if (lastCol > newWidth) {
    const blankRow = new Array(lastCol - newWidth).fill('');
    const blankRows = new Array(Math.max(lastRow, 1)).fill(blankRow);
    await updateRange(OL_SHEET, `${colLetter(newWidth)}1:${colLetter(lastCol - 1)}${Math.max(lastRow, 1)}`, blankRows);
  }

  const msg = `OL-REORDER DONE. Rows migrated: ${newRows.length} | Marked-flag recovered to column ${OL_MARKED_COL_1BASED}: ${markedRecovered} | ` +
    `Stage 3 Photo: Left Side data kept: ${photoKept} | Backup sheet: '${backupName}' (hidden — unhide via the Sheets UI to inspect; delete once verified).`;
  console.log('[OL-REORDER]', msg);
  return msg;
}

/* =============================================
   ORDER NO / CLIENT LOOKUP HELPERS
============================================= */

function _orderScanCols(headers) {
  let contCol = -1, ordCol = -1;
  /* BUG FOUND AND FIXED 2026-10-01: a loose "contains 'container'" scan picked
     New Lease's "Basic Amount(Rent per Container)" (a money column) over the
     real "Container No." column further right, since it comes first and also
     contains "container" — so _scanSheetForLeaseInfo never matched ANY
     container against New Lease, and Order No always came back blank. An
     exact "container no[.]" match is tried first; only when nothing matches
     exactly does this fall back to the old loose scan below (sheets whose
     real header isn't an exact "Container No." still need something). */
  for (let h = 0; h < headers.length; h++) {
    const hd = String(headers[h] || '').trim().toLowerCase();
    if (contCol === -1 && /^container\s*no\.?$/.test(hd)) contCol = h;
  }
  for (let h = 0; h < headers.length; h++) {
    const hd = String(headers[h] || '').trim().toLowerCase();
    if (contCol === -1 && hd.indexOf('container') !== -1 && hd.indexOf('no. of') === -1 && hd.indexOf('no of') === -1 && hd.indexOf('link') === -1) contCol = h;
    if (ordCol === -1 && hd.indexOf('order') !== -1 && hd.indexOf('no') !== -1) ordCol = h;
  }
  return {
    contCol: contCol === -1 ? 0 : contCol,
    ordCol: ordCol === -1 ? 3 : ordCol,
    contFallback: contCol === -1,
    ordFallback: ordCol === -1
  };
}

/** Multi-container cell split — comma/semicolon/slash/newline, NEVER space
 *  ("Site Cabin 73" is a single name). Genuinely differs from
 *  utils/normalize.js's splitContainers (no slash there), so kept as its
 *  own local helper per porting instructions. */
function _splitContainersLoose(raw) {
  return (raw == null ? '' : raw).toString().split(/[,;/\n]+/);
}

async function _scanSheetForLeaseInfo(sheetName, want) {
  const info = { orders: [], clientCode: '', clientName: '' };
  const seen = {};
  try {
    // Read-only lookup, no write follows — also on the regular container-
    // detail path (getOffLeaseContainerDetail -> _findLeaseInfoForContainer),
    // not just the admin diagnostics below. Safe for the Mongo mirror.
    //
    // PERF FIX 2026-10-28 ("very much time to loading" / "20-25s to 2s
    // max"): New Lease and (especially) Operation sheet (1732 rows, ~15s
    // full read — confirmed live) used to be read fresh on every single
    // container-detail load. getSheetDataFromMongo now carries its own 60s
    // cache (raised from 8s the same day, see that file's own doc comment)
    // — a dedicated wrapper cache here would just be a second layer on top
    // of that one, so this now calls it directly.
    const { headers, rows } = await getSheetDataFromMongo(sheetName);
    if (!rows.length) return info;
    const cols = _orderScanCols(headers);

    let ccCol = -1, cnCol = -1;
    for (let h = 0; h < headers.length; h++) {
      const hd = String(headers[h] || '').trim().toLowerCase();
      if (ccCol === -1 && hd.indexOf('client') !== -1 && hd.indexOf('code') !== -1) ccCol = h;
      if (cnCol === -1 && hd.indexOf('client') !== -1 && hd.indexOf('name') !== -1) cnCol = h;
    }
    if (ccCol === -1) ccCol = 1;
    if (cnCol === -1) cnCol = 2;

    for (const row of rows) {
      const raw = row[cols.contCol];
      if (!raw || String(raw).trim() === '') continue;
      const parts = _splitContainersLoose(raw);
      let hit = false;
      for (const p of parts) { if (normKey(p) === want) { hit = true; break; } }
      if (!hit) continue;

      const o = safeStr(row[cols.ordCol]).trim();
      if (o && !seen[o]) { seen[o] = true; info.orders.push(o); }
      if (!info.clientCode) info.clientCode = safeStr(row[ccCol]).trim();
      if (!info.clientName) info.clientName = safeStr(row[cnCol]).trim();
    }
  } catch (e) { console.error(`[OL-LOOKUP] lease scan ${sheetName}:`, e?.message || e); }
  return info;
}

async function _findLeaseInfoForContainer(want) {
  const info = { orders: [], clientCode: '', clientName: '' };
  const seen = {};

  for (const sheetName of OL_ORDER_SHEETS) {
    const r1 = await _scanSheetForLeaseInfo(sheetName, want);
    for (const o of r1.orders) if (!seen[o]) { seen[o] = true; info.orders.push(o); }
    if (!info.clientCode) info.clientCode = r1.clientCode;
    if (!info.clientName) info.clientName = r1.clientName;
  }

  /* Safety-net fallback: only fires when Operation sheet gives EXACTLY ONE
     distinct Order No for this container — any ambiguity, stay blank (see
     original's SZLU9901527 comment for why). */
  if (!info.orders.length) {
    const fb = await _scanSheetForLeaseInfo(SHEETS.OPERATION, want);
    if (fb.orders.length === 1) {
      info.orders = fb.orders;
      if (!info.clientCode) info.clientCode = fb.clientCode;
      if (!info.clientName) info.clientName = fb.clientName;
    }
  }
  return info;
}

async function _findOrderNosForContainer(want) {
  return (await _findLeaseInfoForContainer(want)).orders;
}

/** Every distinct "Order Received Number" the external FMS dispatch sheet
 *  (STAGE-9) carries for this container — see getOffLeaseStageDetail's doc
 *  comment on why this is now preferred over the lease-level lookup above.
 *  Matched by plain substring containment on the raw "Container Number"
 *  cell, not a strict split: that column's real data mixes commas, dashes
 *  and stray spaces as separators inconsistently (confirmed live), so an
 *  exact tokenizer would miss real matches more often than a loose
 *  containment check would false-positive on fixed-format container codes.
 *
 *  `clientName` disambiguates a reused container number — explicit request
 *  2026-10-01 ("match the Customer Name"), found live: SZLU9181535 has 3
 *  STAGE-9 rows, and without a client filter an unrelated customer's order
 *  on the same container number could get mixed in with Chemplast Sanmar
 *  Limited's own OR443. Reuses clientMatches (stage8.service.js) — the same
 *  tolerant-but-not-alias-fooled comparison every other FMS lookup in this
 *  file already uses, same "prefer client-matched, fall back to
 *  container-only if that filters out everything" rescue as matchByContainer. */
/** `rawPromise`, optional (PERF FIX 2026-10-28, "very much time to loading"):
 *  the STAGE-9 sheet read itself never depends on `clientName` — only the
 *  filtering below does — so getOffLeaseContainerDetail can kick this read
 *  off the moment it knows the container, in parallel with
 *  _findLeaseInfoForContainer, instead of waiting for leaseInfo to resolve
 *  first and only then starting a cold ~17-24s STAGE-9 read. Defaults to
 *  starting the read itself so the other call site (line ~3092, which
 *  already has nothing else to overlap this with) is unaffected.
 *
 *  `requireClientMatch`, optional (BUG FOUND AND FIXED 2026-10-28,
 *  "coustomwr name is diffrent order no wrong fethc", container
 *  TCKU2842760): the "fall back to every hit for this container number,
 *  regardless of client" rescue below exists for a real client genuinely
 *  spelled differently between systems (see clientMatches' own doc comment,
 *  SZLU9181535) — but it's indiscriminate: given a trustworthy `clientName`
 *  that matches NOTHING because the container number was simply reused by a
 *  DIFFERENT, unrelated past customer, it just as happily returns that
 *  unrelated customer's order. TCKU2842760 is currently Luthra Projects',
 *  but its only STAGE-9 row is an old "Mantra Events And Promotions"
 *  booking of the same box — getOffLeaseContainerDetail's display (where
 *  the client name shown right next to this order is the one the user
 *  actually trusts) must not attribute Mantra Events' order to Luthra.
 *  Default false/unset keeps the existing rescue for the other call site
 *  (getOffLeaseCardEnrichment), which isn't reported broken. */
async function _lookupStage9OrderNos(containerNo, clientName, rawPromise, requireClientMatch = false) {
  const want = normKey(containerNo);
  if (!want) return [];
  // BUG FOUND AND FIXED 2026-10-19 — was a raw getSheetDataFromMongo call,
  // bypassing stage8.service.js's 330s warm FMS cache entirely and paying
  // the full ~17-22s cold STAGE-9 read on most detail-page loads (see
  // readStage9RawRows's own doc comment). Same data, same shape, just cached.
  const { headers, rows } = await (rawPromise || readStage9RawRows());
  const contCol = headers.findIndex((h) => /container number/i.test(String(h || '')));
  const ordCol = headers.findIndex((h) => /order received number/i.test(String(h || '')));
  const custCol = headers.findIndex((h) => /customer name/i.test(String(h || '')));
  if (contCol < 0 || ordCol < 0) return [];
  const hits = rows.filter((r) => normKey(r[contCol]).includes(want));
  const picked = clientName && custCol >= 0
    ? hits.filter((r) => clientMatches(safeStr(r[custCol]), clientName))
    : [];
  const chosen = picked.length ? picked : (requireClientMatch && clientName ? [] : hits);
  const seen = new Set();
  const orders = [];
  for (const r of chosen) {
    const o = safeStr(r[ordCol]).trim();
    if (o && !seen.has(o)) { seen.add(o); orders.push(o); }
  }
  return orders;
}

/* ==================== DIAGNOSTICS (admin-only) ==================== */

export async function debugOrderNosForContainer(containerNo) {
  const want = normKey(containerNo);
  if (!want) return 'Enter a container number.';
  const out = [`Container: '${safeStr(containerNo)}'   (normalized: '${want}')`, ''];

  for (const name of OL_ORDER_SHEETS) {
    let headers, rows;
    try { ({ headers, rows } = await getSheetDataFromMongo(name)); } catch (e) { out.push(`${name}: SHEET NOT FOUND`); out.push(''); continue; }
    if (!rows.length) { out.push(`${name}: empty`); out.push(''); continue; }

    const cols = _orderScanCols(headers);
    out.push(`${name}:`);
    out.push(`   container col = ${colLetter(cols.contCol)}  header '${safeStr(headers[cols.contCol])}'${cols.contFallback ? '   â† FALLBACK, header not found!' : ''}`);
    out.push(`   order col     = ${colLetter(cols.ordCol)}  header '${safeStr(headers[cols.ordCol])}'${cols.ordFallback ? '   â† FALLBACK, header not found!' : ''}`);

    let hits = 0;
    const hitLines = [];
    for (let r = 0; r < rows.length; r++) {
      const raw = rows[r][cols.contCol];
      if (!raw || String(raw).trim() === '') continue;
      const parts = _splitContainersLoose(raw);
      let hit = false;
      for (const p of parts) if (normKey(p) === want) { hit = true; break; }
      if (!hit) continue;
      hits++;
      if (hits <= 25) hitLines.push(`   row ${r + 2}  order='${safeStr(rows[r][cols.ordCol])}'   containerCell='${safeStr(raw)}'`);
    }
    out.push(...hitLines);
    if (hits === 0) out.push('   no matching row');
    else if (hits > 25) out.push(`   ... +${hits - 25} more matching rows`);
    out.push('');
  }

  out.push(`Lookup card would show: ${(await _findOrderNosForContainer(want)).join(', ') || '(none)'}`);
  const msg = out.join('\n');
  console.log('[OL-DEBUG]', msg);
  return msg;
}

export async function traceOrderNo(containerNo) {
  const want = normKey(containerNo);
  if (!want) return 'Enter a container number.';
  const out = [`Container: '${safeStr(containerNo)}'`, ''];

  async function scan(name) {
    let headers, rows;
    try { ({ headers, rows } = await getSheetDataFromMongo(name)); } catch (e) { out.push(`${name}: NOT FOUND`); return; }
    if (!rows.length) { out.push(`${name}: empty`); return; }
    const cols = _orderScanCols(headers);
    const hits = [];
    for (let r = 0; r < rows.length; r++) {
      const raw = rows[r][cols.contCol];
      if (!raw || String(raw).trim() === '') continue;
      const parts = _splitContainersLoose(raw);
      let hit = false;
      for (const p of parts) if (normKey(p) === want) { hit = true; break; }
      if (!hit) continue;
      const ord = safeStr(rows[r][cols.ordCol]).trim();
      hits.push(`row ${r + 2}  order=${ord || '(BLANK)'}`);
    }
    out.push(`${name}  [container col ${colLetter(cols.contCol)}, order col ${colLetter(cols.ordCol)}]: ${hits.length ? `${hits.length} row(s)` : 'no match'}`);
    for (let h = 0; h < hits.length && h < 40; h++) out.push(`   ${hits[h]}`);
  }

  await scan('New lease reff'); out.push('');
  await scan(SHEETS.NEW_LEASE); out.push('');
  await scan(SHEETS.OPERATION); out.push('');
  out.push('SOURCE CHAIN:');
  out.push('  New lease reff (col D) --splitContainerRows--> New Lease (col D)');
  out.push('  New Lease (col D) --moveApprovednewleaseData--> Operation sheet (col D)');
  out.push('  generateMonthlyInvoice ALSO appends Operation-sheet rows, but from the');
  out.push('  Deployed sheet which has NO Order No -> those rows are BLANK by design.');

  const msg = out.join('\n');
  console.log('[OL-TRACE]', msg);
  return msg;
}

export async function whatFeedsNewLeaseReff() {
  const names = ['New lease reff', 'New Lease reff', 'New lease ref', 'New Lease Reff'];
  let used = '', block = null;
  for (const n of names) {
    const f = await getFormulasRange(n, 'A1:Z2');
    if (f !== null) { used = n; block = f; break; }
  }
  if (block === null) return 'New lease reff sheet not found.';

  const { rows } = await getSheetData(used).catch(() => ({ rows: [] }));
  const lr = rows.length + 1;
  const lc = Math.max((rows[0] || []).length, (block[0] || []).length, 1);
  const out = [`Sheet: '${used}'   (${lr} rows, ${lc} cols)`, ''];

  let anyFormula = false;
  const importRanges = [];
  out.push('Formulas found (anchor cell holds the QUERY/IMPORTRANGE; spilled cells are blank):');
  for (let rr = 0; rr < block.length; rr++) {
    for (let c = 0; c < block[rr].length; c++) {
      const f = String(block[rr][c] || '').trim();
      if (f !== '') {
        anyFormula = true;
        out.push(`  ${colLetter(c)}${rr + 1}  =  ${f.length > 400 ? `${f.substring(0, 400)} ...` : f}`);
        const im = f.match(/importrange\s*\(\s*"([^"]+)"/i);
        if (im) importRanges.push(im[1]);
      }
    }
  }

  out.push('');
  if (!anyFormula) {
    out.push('=> NO formulas in row 2. The data is TYPED / PASTED directly into this');
    out.push('   sheet (static). It is NOT pulled from another sheet automatically.');
  } else {
    out.push('=> The formula(s) above are the source of the data.');
    if (importRanges.length) {
      out.push('   IMPORTRANGE found -> data comes from ANOTHER spreadsheet:');
      importRanges.forEach((r) => out.push(`      ${r}`));
    } else {
      out.push('   No IMPORTRANGE -> likely QUERY/FILTER from another TAB in THIS file;');
      out.push('   the source range is written inside the formula above.');
    }
  }

  const msg = out.join('\n');
  console.log('[OL-DIAG]', msg);
  return msg;
}

export async function whatFeedsAllSheets() {
  const names = ['New lease reff', SHEETS.NEW_LEASE, SHEETS.OPERATION, SHEETS.DEPLOYED, SHEETS.BILLING_SALES, SHEETS.RECEIVABLES];
  const out = [];
  for (const name of names) {
    const block = await getFormulasRange(name, 'A1:Z2');
    if (block === null) { out.push(`${name}: NOT FOUND`); out.push(''); continue; }
    const { rows } = await getSheetData(name).catch(() => ({ rows: [] }));
    const lr = rows.length + 1;
    const lc = Math.max((rows[0] || []).length, (block[0] || []).length, 1);
    out.push(`${name}   (${lr} rows, ${lc} cols)`);
    if (lr < 1) { out.push('   empty'); out.push(''); continue; }

    let found = false;
    for (let rr = 0; rr < block.length; rr++) {
      for (let c = 0; c < block[rr].length; c++) {
        const f = String(block[rr][c] || '').trim();
        if (f !== '') { found = true; out.push(`   ${colLetter(c)}${rr + 1}  =  ${f.length > 220 ? `${f.substring(0, 220)} ...` : f}`); }
      }
    }
    out.push(found
      ? '   ^^ LIVE MIRROR -> recalculates from the source in the formula above.'
      : '   NO formula -> STATIC rows (script-written or typed). Filling another sheet will NOT flow here.');
    out.push('');
  }
  const msg = out.join('\n');
  console.log('[OL-DIAG]', msg);
  return msg;
}

/* =============================================
   ADD CONTAINER TO OFF-LEASE TRACKING
============================================= */
/**
 * Deployed-sheet lookup shared by addToOffLeaseTracking and the FMS
 * auto-create path (_autoCreateOffLeaseFromFmsRow) — factored out 2026-08-28
 * so the new path can reuse the exact same, already-correct column-detection
 * and row-matching logic instead of a second copy that could drift from it.
 *
 * `preFetched`: an already-fetched {headers, rows}, so a caller resolving
 * MANY containers in one pass (autoCreateOffLeaseFromFms's dry-run scan)
 * reads Deployed ONCE instead of once per candidate — added 2026-08-28,
 * same "read once, share across every row" fix as getOffLeaseData's
 * opts.sheetData. Omit it (both real write-path callers do) to force a
 * fresh LIVE read, correctly, right before the write that targets
 * `targetRow` depends on it.
 */
/**
 * `targetRow` (1-based sheet row, header = row 1): when given, addresses
 * that EXACT row directly instead of searching — the container number is
 * NOT unique on this sheet (GRMU3707464, TRIU6681671 and others each have
 * more than one row — a returned lease's old row is left in place, not
 * deleted, when the container goes out again under a new client), so a
 * plain "first row matching this container number" search can silently
 * grab a stale, already-superseded row instead of the one the caller
 * actually means. Confirmed 2026-08-29: off-leasing GRMU3707464 from its
 * Lease Expiry detail page (customer "Bengaluru Co.op. Milk Union
 * Ltd.(BAMUL)", the current, active deployment) created the Off-Lease
 * Tracking row under "DR reddy CTO 6" instead — an OLDER row for the same
 * container, sitting earlier in the sheet, that the search reached first.
 * Every caller that has a specific row in hand (the Lease Expiry page,
 * which is built by reading this exact sheet) should pass it.
 *
 * `clientNameHint`: for the one caller that has NO specific row to point at
 * (the FMS auto-create path — a Stage 8 movement row only carries a
 * container number and client name, never a Deployed row reference) — used
 * as a second-best safety net, same principle as `targetRow` but weaker.
 * When given, a row matching BOTH container AND client (via the same
 * fuzzy clientMatches() stage8.service.js already uses for FMS matching)
 * is preferred over a blind first-match; falls through to the plain
 * first-match search if no row satisfies both, so an unrecognized/aliased
 * client name never turns into a hard failure. */
async function _lookupDeployedForOffLease(containerNo, preFetched, targetRow, clientNameHint) {
  const { headers: dHeaders, rows: dRows } = preFetched || await getSheetData(SHEETS.DEPLOYED);
  if (!dRows.length) throw new AppError('No data in Deployed sheet');

  const colMap = {};
  for (let h = 0; h < dHeaders.length; h++) {
    const hdr = String(dHeaders[h] || '').trim().toLowerCase();
    if (hdr === '') continue;
    if (hdr.indexOf('container') !== -1 && colMap.container === undefined) colMap.container = h;
    else if ((hdr.indexOf('customer name') !== -1 || hdr.indexOf('client name') !== -1) && colMap.clientName === undefined) colMap.clientName = h;
    else if ((hdr.indexOf('client code') !== -1 || hdr.indexOf('customer code') !== -1) && colMap.clientCode === undefined) colMap.clientCode = h;
    else if (hdr.indexOf('size') !== -1 && colMap.size === undefined) colMap.size = h;
    else if (hdr.indexOf('type') !== -1 && colMap.type === undefined) colMap.type = h;
    else if (hdr.indexOf('location') !== -1 && colMap.location === undefined) colMap.location = h;
    else if (hdr.indexOf('deployed') !== -1 && hdr.indexOf('date') !== -1 && colMap.deployedDate === undefined) colMap.deployedDate = h;
    else if ((hdr.indexOf('valid') !== -1 || hdr.indexOf('agreement') !== -1) && (hdr.indexOf('upto') !== -1 || hdr.indexOf('till') !== -1 || hdr.indexOf('date') !== -1) && colMap.validUpto === undefined) colMap.validUpto = h;
    else if (hdr.indexOf('rate') !== -1 && colMap.rate === undefined) colMap.rate = h;
    else if (hdr === 'emails' && colMap.emails === undefined) colMap.emails = h; // client addresses, for the Off-Lease decision notice
  }
  if (colMap.container === undefined) colMap.container = 0;
  if (colMap.clientName === undefined) colMap.clientName = 0;
  if (colMap.clientCode === undefined) colMap.clientCode = 1;
  if (colMap.size === undefined) colMap.size = 2;
  if (colMap.type === undefined) colMap.type = 3;
  if (colMap.location === undefined) colMap.location = 4;
  if (colMap.deployedDate === undefined) colMap.deployedDate = 6;
  if (colMap.validUpto === undefined) colMap.validUpto = 7;
  if (colMap.rate === undefined) colMap.rate = 13;

  if (targetRow != null) {
    const j = targetRow - 2;
    const row = dRows[j];
    // Still verified against the container number — a stale/out-of-range
    // row reference (the sheet changed shape since the caller last read it)
    // must fail loudly, never silently write under the wrong container.
    if (!row || !row[colMap.container] || String(row[colMap.container]).trim() != containerNo) { // eslint-disable-line eqeqeq
      throw new AppError(`Deployed sheet row ${targetRow} no longer matches ${containerNo} — it may have changed. Refresh and try again.`);
    }
    return { found: row, colMap, targetRow };
  }

  if (clientNameHint) {
    for (let j = 0; j < dRows.length; j++) {
      const row = dRows[j];
      if (!row[colMap.container] || String(row[colMap.container]).trim() != containerNo) continue; // eslint-disable-line eqeqeq
      if (clientMatches(row[colMap.clientName], clientNameHint)) return { found: row, colMap, targetRow: j + 2 };
    }
    // No container+client match — fall through to the plain search below
    // rather than fail outright; an aliased/misspelled client name is a
    // known, accepted risk elsewhere in this file (see clientMatches'
    // own doc comment), not grounds to block a container that IS on the
    // Deployed sheet.
  }

  for (let j = 0; j < dRows.length; j++) {
    if (dRows[j][colMap.container] && String(dRows[j][colMap.container]).trim() == containerNo) { // eslint-disable-line eqeqeq
      return { found: dRows[j], colMap, targetRow: j + 2 };
    }
  }
  return { found: null, colMap, targetRow: -1 };
}

/** Appended columns (olHeaders.generated.js), same fixed-literal convention
 *  as Move To Stage (290-299) / Hold (300-302) — picked past the end of
 *  every real sheet column and every other bolt-on feature's own block, so
 *  none can ever collide. Captured once, at Off-Lease creation time, from
 *  the confirmation dialog (OffLeaseModal, frontend) — this row has no
 *  other narrative/free-text field until Stage 1's own form is filled in
 *  later, so without these two there was nowhere to record who initiated
 *  the off-lease or why. */
const OL_TRACKING_REMARKS_COL = 303;
const OL_TRACKING_PERSON_NAME_COL = 304;
/* Explicit request 2026-11-16 ("add the one emails confirmation upload"):
 * the client's email confirming this off-lease, required on the same
 * OffLeaseModal (Lease Expiry) form as Person Name/Remarks above, captured
 * at the same moment. New column — see olHeaders.generated.js's own doc
 * comment on index 398. */
export const OL_EMAIL_CONFIRMATION_COL = 398;
/** Stage 1's own "Email Notification" file cell. Named and exported
 *  2026-12-11 so upload.controller.js can address it without a bare 12
 *  travelling through the browser — same reasoning as
 *  OL_MOVE_PROOF_FILE_COL's own ATTACH_TARGETS entry. */
export const OL_STAGE1_EMAIL_NOTIFICATION_COL = 12;

/** The CLIENT's own email address(es), captured in the Off-Lease Container
 *  modal — explicit request 2026-12-10. Distinct from
 *  OL_EMAIL_CONFIRMATION_COL above, which is an uploaded FILE (the client's
 *  mail confirming the off-lease); this is the address itself, so the client
 *  can be contacted later without digging the file out.
 *
 *  Column 423 (PH): verified free against the live sheet before choosing it
 *  — no header, no data on any row. Deliberately NOT 419-421, which the
 *  Dispute trio claims, and NOT 420, which the sheet now also carries a
 *  hand-added "Billing multiple" header on (see OL_BILLING_MULTIPLE_COL's
 *  own note — that overlap is unresolved and 423 stays clear of it).
 *
 *  Several addresses are allowed, comma-separated, which is why this is one
 *  text column rather than a single-address field. */
const OL_CLIENT_EMAIL_COL = 423;

/** Is an existing Off-Lease Tracking row for the SAME lease cycle as the
 *  Deployed row now being off-leased? Explicit request 2026-12-30: the same
 *  container and the same client can be leased again after an off-lease (new
 *  order no, new deployed date) and must be off-leasable again — HNKU6097218
 *  / MRKU0040856 (SMPP) were off-leased as OF0033 / OF0036, re-leased from
 *  31-08-2026, and the old records blocked the new off-lease as "already
 *  exists". A new cycle always arrives as its own Deployed row with its own
 *  Deployed Date, and Off-Lease Tracking copies that date into col 7, so the
 *  two dates tell the cycles apart. Compared digits-only so 12-03-2026 and
 *  12/03/2026 match. When either date is blank there is nothing to compare,
 *  so it stays a duplicate (the old, safe behaviour). */
export function _isSameOffLeaseCycle(existingDeployedCell, currentDeployedCell) {
  const a = safeStr(existingDeployedCell).replace(/\D/g, '');
  const b = safeStr(currentDeployedCell).replace(/\D/g, '');
  if (!a || !b) return true;
  return a === b;
}

/** `deployedRow`: optional, the specific Deployed sheet row (1-based) to
 *  off-lease — see _lookupDeployedForOffLease's doc comment for why this
 *  matters whenever a container has more than one row there. `remarks` and
 *  `personName` (OffLeaseModal, frontend): personName is who requested/
 *  handled this off-lease; remarks is optional free text. `userEmail`:
 *  the authenticated caller (req.user.email), recorded on the Deployed
 *  sheet's Email ID column — explicit request 2026-10-01, distinct from
 *  `personName` above (free text, not necessarily this caller at all). */
export async function addToOffLeaseTracking(containerNo, deployedRow, remarks = '', personName = '', userEmail = '', emailConfirmationUrl = '') {
  return withSheetLock(OL_SHEET, async () => {
    await _ensureOffLeaseSheet();

    const { found, colMap, targetRow: deployedTargetRow } = await _lookupDeployedForOffLease(containerNo, undefined, deployedRow);
    if (!found) throw new AppError(`Container not found: ${containerNo}`);

    /* Duplicate check, scoped to THIS client's lease — not just this
     * container number ever having appeared in Off-Lease Tracking at all.
     * A container number gets reused across unrelated lease cycles over
     * time (confirmed live 2026-09-10: CRIU4025507 was off-leased once
     * already under OF0024 for Shree Agency, then deployed again and
     * leased to KPN Farm Fresh Pvt Ltd/OR524 — a separate, current, active
     * lease). The old exact-container-match check blocked KPN's genuine
     * off-lease action just because the box's number had been used before,
     * the same "container numbers are not unique" issue already fixed
     * elsewhere in this file for Gate-In matching (pickGateFormForClient)
     * and the Order No join (_resolveOrderNo) — same fix here: only a
     * match on BOTH container AND client counts as a real duplicate. */
    const clientName = safeStr(found[colMap.clientName]);
    const existing = await getRange(OL_SHEET, 'A2:H');
    const deployedCell = fmtCell(found[colMap.deployedDate]);
    for (const r of existing) {
      if (String(r[0]) != containerNo) continue; // eslint-disable-line eqeqeq
      if (clientMatches(safeStr(r[5]), clientName) && _isSameOffLeaseCycle(r[7], deployedCell)) return 'ALREADY_EXISTS';
    }

    console.log(`[OL-ADD] colMap.rate=${colMap.rate}, rateVal=${found[colMap.rate]}`);

    const newRow = new Array(10).fill('');
    newRow[0] = found[colMap.container] || containerNo;
    // Column B (Lease ID) stays blank here — Deployed sheet has no per-row
    // Lease ID to copy from at all (there's no such column; the header
    // search here never matched, so this used to silently fall back to a
    // hardcoded index that happened to land on "Agreement PDF", writing a
    // Drive link into the Lease ID column). saveOffLeaseStage already
    // generates and writes the real LEASE00XX id here itself, but only once
    // Stage 1 completes (see its "STAGE 1 -> assign the Lease ID" block) —
    // that's the single source of truth for this column, by design.
    newRow[2] = safeStr(found[colMap.size]);
    newRow[3] = safeStr(found[colMap.type]);
    newRow[4] = safeStr(found[colMap.clientCode]);
    newRow[5] = safeStr(found[colMap.clientName]);
    newRow[6] = safeStr(found[colMap.location]);
    newRow[7] = fmtCell(found[colMap.deployedDate]);
    newRow[8] = fmtCell(found[colMap.validUpto]);
    const rateVal = found[colMap.rate];
    console.log(`[OL-ADD] Writing rate: index=${colMap.rate}, val=${rateVal}, type=${typeof rateVal}`);
    newRow[9] = typeof rateVal === 'number' ? rateVal : safeStr(rateVal);

    const { rowNum } = await appendRow(OL_SHEET, newRow);

    // Remarks / Person Name (OffLeaseModal) — a separate write, not part of
    // newRow above: newRow is only ever 10 cells wide (appendRow leaves
    // every column past that untouched on the sheet), so a column this far
    // out (303/304) is written the same way the Deployed-sheet mark below is
    // — a targeted cell update against the row appendRow just returned.
    const rmk = safeStr(remarks).trim();
    const person = safeStr(personName).trim();
    const emailConfirmation = safeStr(emailConfirmationUrl).trim();
    if (rowNum) {
      await batchUpdateValues([
        { range: `'${OL_SHEET}'!${colLetter(OL_TRACKING_REMARKS_COL)}${rowNum}`, values: [[rmk]] },
        { range: `'${OL_SHEET}'!${colLetter(OL_TRACKING_PERSON_NAME_COL)}${rowNum}`, values: [[person]] },
        { range: `'${OL_SHEET}'!${colLetter(OL_EMAIL_CONFIRMATION_COL)}${rowNum}`, values: [[emailConfirmation]] }
      ]);
    }

    // Also mark the Deployed sheet — removes it from Pending
    await _ensureDeployedEmailIdHeader();
    const stamp = dmyTime(new Date());
    await batchUpdateValues([
      { range: `'${SHEETS.DEPLOYED}'!V${deployedTargetRow}`, values: [[stamp]] },
      { range: `'${SHEETS.DEPLOYED}'!W${deployedTargetRow}`, values: [['Off-Lease']] },
      { range: `'${SHEETS.DEPLOYED}'!${colLetter(DEPLOYED_EMAIL_ID_COL)}${deployedTargetRow}`, values: [[userEmail || '']] }
    ]);

    /* MIRROR BOTH WRITES INTO MONGO IMMEDIATELY.
     *
     * Every off-lease screen reads the Mongo mirror, but this function wrote
     * only to Sheets — so a container off-leased from Lease Expiry did not
     * appear under Off-Lease until the reconcile job next ran, up to five
     * minutes later. saveOffLeaseStage already does this for the same reason;
     * this path was simply missed.
     *
     * Best-effort: reconcile remains the source of truth, so a failure here
     * must never fail a write that already succeeded on the sheet. */
    try {
      /* Keyed by POSITION. Container numbers are not unique on this sheet
         (TRIU6681671 has two records), so `row_<n>` is the only safe address.
         `rowNum` is 1-based including the header, and data row 2 is row_0. */
      if (rowNum) {
        const mirrorRow = [...newRow];
        mirrorRow[OL_TRACKING_REMARKS_COL] = rmk;
        mirrorRow[OL_TRACKING_PERSON_NAME_COL] = person;
        mirrorRow[OL_EMAIL_CONFIRMATION_COL] = emailConfirmation;
        await getCollection(OL_SHEET).updateOne(
          { key: `row_${rowNum - 2}` },
          { $set: { key: `row_${rowNum - 2}`, row: mirrorRow } },
          { upsert: true }
        );
      }
      /* Deployed's Update (V) and Status (W) too — they drive the Lease Expiry
         list and seed Stage 1's SLA clock. */
      await getCollection(SHEETS.DEPLOYED).updateOne(
        { key: `row_${deployedTargetRow - 2}` },
        { $set: { 'row.21': stamp, 'row.22': 'Off-Lease', [`row.${DEPLOYED_EMAIL_ID_COL}`]: userEmail || '' } }
      );
    } catch (e) {
      console.error('[OL-ADD] mirror update failed (reconcile will correct):', e?.message || e);
    }

    /* Notification email moved to Stage 1 (Off-Lease Intimation) completion,
     * NOT here — a real user correction 2026-09-01: this point only creates
     * the tracking row, and Lease ID isn't assigned until Stage 1 saves (see
     * the "Column B (Lease ID) stays blank here" comment above), so a mail
     * sent from here could never carry a real Lease ID. See
     * saveOffLeaseStage's own notification block for the actual trigger. */

    return 'OK';
  });
}

/**
 * Mongo-first fast path for the Lease Expiry "Off-Lease" button — explicit
 * report 2026-11-05 (live: submitting this exact form hit "Google Sheets API
 * rate limit was hit", blocking the whole action): addToOffLeaseTracking
 * above does its duplicate check AND both its writes live against Sheets
 * before anything lands in Mongo, so a single quota hit loses the submission
 * entirely. This mirrors the same Mongo-first-write-then-outbox-replay
 * pattern already used everywhere else in this codebase (see outbox
 * .service.js's own header comment) — succeeds the instant Mongo is updated,
 * the real Sheets writes (both the new Off-Lease Tracking row AND the
 * Deployed sheet's Off-Lease mark) replay in the background.
 *
 * Reads the DEPLOYED lookup from the Mongo mirror, sorted by each row's own
 * `row_N` key (getMongoRowsWithKeys) rather than getSheetDataFromMongo's
 * plain array — that array's order is NOT guaranteed to match live sheet
 * position (see that function's own header comment), and
 * _lookupDeployedForOffLease indexes into it positionally when a known
 * targetRow is passed, so an unsorted array could resolve the WRONG
 * container here.
 *
 * Duplicate check reads the OL_SHEET mirror instead of a live getRange.
 *
 * The new Off-Lease Tracking row is written to Mongo via
 * appendMongoMirrorRow (its own synthetic row_N key, independent of
 * whatever real row number the live sheet append eventually gets — same
 * reasoning poAgreementHistory.service.js's addPoAgreementHistoryEntry
 * already established: correct by the next 5-minute reconcile cycle either
 * way, never double-inserted since the replay below never touches Mongo
 * again for this row). The Deployed sheet's V/W/Email-ID cells, by
 * contrast, target an ALREADY-KNOWN row (deployedTargetRow, resolved above)
 * — patched directly by that row's own real key, safe to do immediately.
 */
export async function addToOffLeaseTrackingFast(containerNo, deployedRow, remarks = '', personName = '', userEmail = '', emailConfirmationUrl = '', locationChange = false, intimationDate = '', finalBillingDate = '', clientEmailId = '') {
  const [{ headers: dHeaders }, sortedDeployed, { rows: existingOl }] = await Promise.all([
    getSheetDataFromMongo(SHEETS.DEPLOYED),
    getMongoRowsWithKeys(SHEETS.DEPLOYED),
    getSheetDataFromMongo(OL_SHEET)
  ]);
  const dRows = sortedDeployed.map((r) => r.row);
  const { found, colMap, targetRow: deployedTargetRow } = await _lookupDeployedForOffLease(containerNo, { headers: dHeaders, rows: dRows }, deployedRow);
  if (!found) throw new AppError(`Container not found: ${containerNo}`);

  // Same duplicate rule as addToOffLeaseTracking above — only a match on
  // BOTH container AND client counts (see that function's own doc comment).
  const clientName = safeStr(found[colMap.clientName]);
  const deployedCell = fmtCell(found[colMap.deployedDate]);
  for (const r of existingOl) {
    if (String(r[0]) != containerNo) continue; // eslint-disable-line eqeqeq
    if (clientMatches(safeStr(r[5]), clientName) && _isSameOffLeaseCycle(r[7], deployedCell)) return 'ALREADY_EXISTS';
  }

  /* 11 wide, not 10: index 10 is OL Intimation Date, captured in the
     Off-Lease Container modal as of 2026-12-10 (explicit request) so Stage 1
     opens with it already filled instead of having it re-keyed there.
     Written through exactly as the form supplied it, the same as Stage 1's
     own save — nothing in this file reformats a date field; the sheet and
     the next reconcile settle the display format. */
  const newRow = new Array(14).fill('');
  newRow[0] = found[colMap.container] || containerNo;
  /* Off-Lease ID assigned HERE, when the container is off-leased (explicit
     request 2026-12-28 — it used to stay blank until Stage 1). Stage 1 keeps
     an already-valid ID, so nothing downstream re-numbers it. Allocated only
     after the duplicate check above, so a refused request burns no number. */
  const leaseId = _formatLeaseId(await _allocateLeaseIdNumMongo(_leaseIdFloorFromRows(existingOl)));
  newRow[1] = leaseId;
  newRow[2] = safeStr(found[colMap.size]);
  newRow[3] = safeStr(found[colMap.type]);
  newRow[4] = safeStr(found[colMap.clientCode]);
  newRow[5] = safeStr(found[colMap.clientName]);
  newRow[6] = safeStr(found[colMap.location]);
  newRow[7] = fmtCell(found[colMap.deployedDate]);
  newRow[8] = fmtCell(found[colMap.validUpto]);
  const rateVal = found[colMap.rate];
  newRow[9] = typeof rateVal === 'number' ? rateVal : safeStr(rateVal);
  newRow[10] = safeStr(intimationDate).trim();      // OL Intimation Date
  /* col_13 Final Billing Date — captured at creation as of 2026-12-10 with
     a 30-day notice default. Col 11 (OL Date) stays blank and is Stage 1's
     to fill; col 12 (Email Notification) is filled just below from the
     mail uploaded here. Either way the array is 14 wide, not 11. */
  newRow[13] = safeStr(finalBillingDate).trim();    // Final Billing Date

  const rmk = safeStr(remarks).trim();
  const person = safeStr(personName).trim();
  const emailConfirmation = safeStr(emailConfirmationUrl).trim();
  const clientEmail = safeStr(clientEmailId).trim();
  /* Stage 1's own "Email Notification" cell (col 12) gets the SAME file —
     explicit request 2026-12-11 ("ol intimation and last billing and
     attrechemt fethc"). The client's off-lease mail is uploaded once, in
     the Off-Lease Container modal, and Stage 1 was then asking for it a
     second time against an empty upload box. Col 398 keeps its own copy
     as the record of what was attached AT INTIMATION — Stage 1 may later
     replace col 12 with a different file, and that must not rewrite
     history. Written into newRow before mirrorRow is cloned and before
     the replay is queued, so the mirror and the live Sheet get it
     together. */
  newRow[OL_STAGE1_EMAIL_NOTIFICATION_COL] = emailConfirmation;
  const mirrorRow = [...newRow];
  mirrorRow[OL_TRACKING_REMARKS_COL] = rmk;
  mirrorRow[OL_TRACKING_PERSON_NAME_COL] = person;
  mirrorRow[OL_EMAIL_CONFIRMATION_COL] = emailConfirmation;
  mirrorRow[OL_CLIENT_EMAIL_COL] = clientEmail;
  await appendMongoMirrorRow(OL_SHEET, mirrorRow);

  const stamp = dmyTime(new Date());
  await getCollection(SHEETS.DEPLOYED).updateOne(
    { key: `row_${deployedTargetRow - 2}` },
    { $set: { 'row.21': stamp, 'row.22': 'Off-Lease', [`row.${DEPLOYED_EMAIL_ID_COL}`]: userEmail || '' } }
  );

  await enqueueSheetReplay(
    'offlease.addToOffLeaseTrackingSheetWrite',
    [containerNo, newRow, rmk, person, deployedTargetRow, userEmail, stamp, emailConfirmation, clientEmail],
    { actor: userEmail }
  );

  try {
    await _sendOffLeaseCreatedNotification(mirrorRow, rmk, person, emailConfirmation);
  } catch (e) {
    console.error('[OL-ADD-CREATED-EMAIL]', e?.message || e);
  }
  await sendExpiryDecisionNotice({
    decision: 'Off-Lease', container: containerNo, clientName: safeStr(mirrorRow[5]),
    // Emails typed in the Off-Lease form, plus the Deployed sheet's own "Emails" cell.
    clientEmailsText: [clientEmail, safeStr(found[colMap.emails])].filter(Boolean).join('; '),
    actedBy: userEmail,
    fields: [
      ['Off-Lease ID', leaseId],
      ['Location', safeStr(mirrorRow[6])],
      ['Valid Upto', safeStr(mirrorRow[8])],
      ['OL Intimation Date', safeStr(mirrorRow[10])],
      ['Person Name', person],
      ['Remarks', rmk],
      ['Email Confirmation', emailConfirmation]
    ]
  });

  /* Explicit request 2026-11-16 ("location change click check box agar yah
     click karuga tabhi new lease navigatio add karo"): the OLD Deployed row
     is left exactly as the two writes above already leave it (marked
     Off-Lease) — this only queues a reference snapshot for the "New Lease"
     page, never edits anything itself. Best-effort: a queue-insert failure
     must never fail an off-lease that already succeeded. */
  if (locationChange) {
    try {
      await addToNewLeaseQueue(containerNo, {
        clientName: safeStr(found[colMap.clientName]),
        clientCode: safeStr(found[colMap.clientCode]),
        size: safeStr(found[colMap.size]),
        type: safeStr(found[colMap.type]),
        location: safeStr(found[colMap.location]),
        deployedDate: fmtCell(found[colMap.deployedDate]),
        validUpto: fmtCell(found[colMap.validUpto]),
        rate: rateVal
      }, userEmail);
    } catch (e) {
      console.error('[OL-ADD] New Lease queue insert failed (non-fatal):', e?.message || e);
    }
  }

  return `OK:${leaseId}`;
}

/** The outbox replay target for addToOffLeaseTrackingFast above (registered
 *  in jobs/outboxRegistry.js) — the real live-Sheets writes only, both
 *  already-Mongo-saved: appends the new row to Off-Lease Tracking, writes
 *  its Remarks/Person Name, then marks the Deployed sheet's own Off-Lease
 *  cells at the row already known to be correct. Never touches Mongo itself
 *  for the NEW Off-Lease Tracking row — appendMongoMirrorRow above already
 *  did that under its own synthetic key; patching it again here with
 *  whatever real rowNum this live append happens to land on would risk
 *  guessing the wrong Mongo doc if the two have drifted apart (the next
 *  scheduled reconcile cycle is what reliably corrects that, same as
 *  poAgreementHistory.service.js's writeHistoryRowToSheet). */
export async function addToOffLeaseTrackingSheetWrite(containerNo, newRow, remarks, personName, deployedTargetRow, userEmail, stamp, emailConfirmationUrl = '', clientEmailId = '') {
  return withSheetLock(OL_SHEET, async () => {
    await _ensureOffLeaseSheet();
    const { rowNum } = await appendRow(OL_SHEET, newRow);
    if (rowNum) {
      await batchUpdateValues([
        { range: `'${OL_SHEET}'!${colLetter(OL_TRACKING_REMARKS_COL)}${rowNum}`, values: [[remarks]] },
        { range: `'${OL_SHEET}'!${colLetter(OL_TRACKING_PERSON_NAME_COL)}${rowNum}`, values: [[personName]] },
        { range: `'${OL_SHEET}'!${colLetter(OL_EMAIL_CONFIRMATION_COL)}${rowNum}`, values: [[emailConfirmationUrl]] },
        { range: `'${OL_SHEET}'!${colLetter(OL_CLIENT_EMAIL_COL)}${rowNum}`, values: [[clientEmailId]] }
      ]);
    }
    await _ensureDeployedEmailIdHeader();
    await batchUpdateValues([
      { range: `'${SHEETS.DEPLOYED}'!V${deployedTargetRow}`, values: [[stamp]] },
      { range: `'${SHEETS.DEPLOYED}'!W${deployedTargetRow}`, values: [['Off-Lease']] },
      { range: `'${SHEETS.DEPLOYED}'!${colLetter(DEPLOYED_EMAIL_ID_COL)}${deployedTargetRow}`, values: [[userEmail || '']] }
    ]);
  });
}

/** Every base + Stage 1 column, per request 2026-09-01 ("send the all header
 *  data") — widened from the original 9-field + Status spec. `row` is the
 *  row as it stands right after Stage 1 (Off-Lease Intimation) has just
 *  saved — Lease ID is real by this point (saveOffLeaseStage assigns it
 *  before this fires), unlike at the moment the tracking row is first
 *  created (see addToOffLeaseTracking's own comment on why it moved).
 *  row[10..17] (OL Intimation Date through Stage 1 Status) are set by the
 *  caller from the just-submitted payload / this same save's own
 *  Timestamp/User/Status write, not read fresh here — see that call site's
 *  comment. The trailing literal "Status: Off-Lease" line is kept alongside
 *  the real "Stage 1 Status" column (which reads "Completed") — the original
 *  spec asked for it explicitly and a later request to add more columns
 *  didn't say to drop it. */
async function _sendOffLeaseNotification(row) {
  const fields = [
    ['Container No', safeStr(row[0])],
    ['Lease ID', safeStr(row[1])],
    ['Size', safeStr(row[2])],
    ['Type', safeStr(row[3])],
    ['Client Code', safeStr(row[4])],
    ['Client Name', safeStr(row[5])],
    ['Location', safeStr(row[6])],
    ['Deployed Date', safeStr(row[7])],
    ['Valid Upto', safeStr(row[8])],
    // Rate — removed from this email, explicit request 2026-10-30 ("rate
    // nahi jana chahiye hai maild pe"): rate/amount data shouldn't go out
    // in this notification. row[9] itself is untouched — only this one
    // field list entry is gone.
    ['OL Intimation Date', safeStr(row[10])],
    ['OL Date', safeStr(row[11])],
    ['Email Notification URL', safeStr(row[12])],
    ['Final Billing Date', safeStr(row[13])],
    ['Stage 1 Remark', safeStr(row[14])],
    ['Stage 1 Timestamp', safeStr(row[15])],
    ['Stage 1 User', safeStr(row[16])],
    ['Stage 1 Status', safeStr(row[17])],
    ['Status', 'Off-Lease']
  ];

  const subject = `Off-Lease Notification – ${fields[0][1] || 'Unknown Container'}`;

  // Vertical (Field / Value per row), not the earlier horizontal layout —
  // a wide 11-column table clipped in most inboxes' preview pane; a label
  // column reads cleanly at any width.
  const body = fields.map(([label, val]) => `${label}: ${val || '-'}`).join('\n') + '\n';

  const isUrl = (s) => /^https?:\/\//i.test(s);
  const th = (s) => `<td style="padding:8px 12px;border:1px solid #ddd;background:#f4f4f4;font-weight:bold;font-size:13px;white-space:nowrap;">${s}</td>`;
  const td = (s) => `<td style="padding:8px 12px;border:1px solid #ddd;font-size:13px;">${s ? (isUrl(s) ? `<a href="${s}">${s}</a>` : s) : '-'}</td>`;
  const html = `
    <table style="border-collapse:collapse;font-family:Arial,sans-serif;">
      ${fields.map(([label, val]) => `<tr>${th(label)}${td(val)}</tr>`).join('')}
    </table>
  `;

  /* Recipient changed 2026-09-07 (explicit request) from a single fixed
   * support@crystalgroup.in to shivani.dhall@crystalgroup.in, CC
   * pushpa.shetty@crystalgroup.in PLUS whichever sales executive owns this
   * container's client — resolved the same way Lease Expiry resolves "Sale
   * Person" (Sales CRM's assignedTo, keyed by Client Name — read-only, see
   * getSalePersonResolver's own doc comment), then mapped to that
   * executive's login email via emailForSalePerson (the same explicit
   * 6-person map Lease Expiry's own access scoping and daily digest use —
   * salePersonAccess.service.js). A client whose salesperson isn't one of
   * those 6 (or isn't in the CRM at all) simply gets no extra CC — never a
   * reason to fail sending the notification itself. */
  const resolveSalePerson = await getSalePersonResolver();
  const salePersonName = resolveSalePerson(row[5]) || '';
  const salePersonEmail = salePersonName ? emailForSalePerson(salePersonName) : null;
  // CRM + Mansi added 2026-12-05 (explicit request: "mansi crm and sale
  // person") — same 4 standing desks every other Off-Lease/Lease digest
  // already CCs (see e.g. deployedSummaryDigest.service.js's own
  // REPORT_RECIPIENTS), this notification was the one outlier missing them.
  const cc = ['pushpa.shetty@crystalgroup.in', 'crm@crystalgroup.in', 'mansi.agarwal@crystalgroup.in', salePersonEmail].filter(Boolean).join(',');

  await sendMail({ to: 'shivani.dhall@crystalgroup.in', cc, subject, body, html });
  console.log(`[OL-ADD-EMAIL] Off-Lease notification sent for ${fields[0][1]} (sale person: ${salePersonName || 'unresolved'} -> ${salePersonEmail || 'no CC'})`);
}

/**
 * Fired the moment a container actually moves from Lease -> Off-Lease (the
 * "Off-Lease" button on Lease Expiry / addToOffLeaseTrackingFast), NOT at
 * Stage 1 completion — explicit request 2026-12-05 ("lease se offlease pe
 * jata hai na tab jana chahiye hai mail, all data"), kept ADDITIONAL to
 * _sendOffLeaseNotification above (that one still fires separately once
 * Stage 1/Intimation is filled and a real Lease ID exists) rather than
 * replacing it — explicit choice: "dono jagah bhejo" (send at both points).
 *
 * Lease ID is genuinely not assigned yet at this point (saveOffLeaseStage
 * only allocates it once Stage 1 saves — see addToOffLeaseTracking's own
 * "Column B (Lease ID) stays blank here" comment) — this mail simply omits
 * that field rather than showing something that doesn't exist yet. Every
 * other field this exact submission captured is included: the Deployed
 * snapshot copied into the new tracking row, plus the Off-Lease modal's own
 * Person Name / Remarks / Email Confirmation upload. Same recipients as
 * _sendOffLeaseNotification (Shivani To; Pushpa, CRM, Mansi, resolved Sale
 * Person CC). Best-effort: a mail failure must never fail a submission that
 * already succeeded in Mongo. */
/** A date picker hands back yyyy-mm-dd, but every other date in these mails
 *  is dd-mm-yyyy (they come from the sheet, already formatted). This mail is
 *  built BEFORE the sheet or the next reconcile normalise anything, so the
 *  intimation date would otherwise be the one odd-looking row in the table.
 *  Anything that is not a bare yyyy-mm-dd is passed straight through, so a
 *  value already in dd-mm-yyyy (or blank) is left exactly as it is. */
function _dmyFromIso(v) {
  const s = safeStr(v).trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : s;
}

async function _sendOffLeaseCreatedNotification(newRow, remarks, personName, emailConfirmationUrl) {
  const fields = [
    ['Container No', safeStr(newRow[0])],
    ['Off-Lease ID', safeStr(newRow[1])],
    ['Size', safeStr(newRow[2])],
    ['Type', safeStr(newRow[3])],
    ['Client Code', safeStr(newRow[4])],
    ['Client Name', safeStr(newRow[5])],
    ['Location', safeStr(newRow[6])],
    ['Deployed Date', safeStr(newRow[7])],
    ['Valid Upto', safeStr(newRow[8])],
    /* Added 2026-12-10, alongside the Off-Lease Container modal starting to
       capture it: the date is known at creation time now, so the people on
       this mail no longer have to open the record to see when the client
       actually raised the off-lease. newRow[10] is OL Intimation Date
       (header checked against the live sheet — 11 is 'OL Date', a different
       column). Blank for any row created before this shipped, which the
       '-' fallback below already renders. */
    ['OL Intimation Date', _dmyFromIso(newRow[10])],
    ['Final Billing Date', _dmyFromIso(newRow[13])],
    ['Requested By', safeStr(personName)],
    ['Remarks', safeStr(remarks)],
    ['Client Email', safeStr(newRow[OL_CLIENT_EMAIL_COL])],
    ['Email Confirmation', safeStr(emailConfirmationUrl)],
    ['Status', 'Off-Lease (just initiated — Stage 1 Intimation pending)']
  ];

  /* Client name and intimation date joined onto the subject — explicit
     request 2026-12-10. The body always carried them; the subject carried
     only the container, so an inbox could not be scanned without opening
     each mail. Read straight off newRow rather than by index into `fields`
     above: that array just gained a row, and position-based access there
     would silently pick the wrong value the next time it changes.
     filter(Boolean) drops either part when it is blank, so a record with no
     client name or no date still gets a clean subject rather than stray
     separators. */
  const subject = [
    `Off-Lease Initiated – ${safeStr(newRow[0]) || 'Unknown Container'}`,
    safeStr(newRow[5]),
    _dmyFromIso(newRow[10])
  ].filter(Boolean).join(' · ');
  const body = fields.map(([label, val]) => `${label}: ${val || '-'}`).join('\n') + '\n';

  const isUrl = (s) => /^https?:\/\//i.test(s);
  const th = (s) => `<td style="padding:8px 12px;border:1px solid #ddd;background:#f4f4f4;font-weight:bold;font-size:13px;white-space:nowrap;">${s}</td>`;
  const td = (s) => `<td style="padding:8px 12px;border:1px solid #ddd;font-size:13px;">${s ? (isUrl(s) ? `<a href="${s}">${s}</a>` : s) : '-'}</td>`;
  const html = `
    <table style="border-collapse:collapse;font-family:Arial,sans-serif;">
      ${fields.map(([label, val]) => `<tr>${th(label)}${td(val)}</tr>`).join('')}
    </table>
  `;

  const resolveSalePerson = await getSalePersonResolver();
  const salePersonName = resolveSalePerson(newRow[5]) || '';
  const salePersonEmail = salePersonName ? emailForSalePerson(salePersonName) : null;
  const cc = ['pushpa.shetty@crystalgroup.in', 'crm@crystalgroup.in', 'mansi.agarwal@crystalgroup.in', salePersonEmail].filter(Boolean).join(',');

  await sendMail({ to: 'shivani.dhall@crystalgroup.in', cc, subject, body, html });
  console.log(`[OL-ADD-CREATED-EMAIL] Off-Lease Initiated notification sent for ${fields[0][1]} (sale person: ${salePersonName || 'unresolved'} -> ${salePersonEmail || 'no CC'})`);
}

/** Vertical table, same convention as _sendOffLeaseNotification just above —
 *  fired once, from saveOffLeaseRejectAndCancel, right as a rejected
 *  off-lease request is cancelled and the container handed back to Lease
 *  Expiry. `row` is the Off-Lease Tracking row as it stood BEFORE it was
 *  cleared. Explicit request 2026-09-11. */
async function _sendOffLeaseRejectionEmail(row, remarks, userEmail) {
  const fields = [
    ['Container No', safeStr(row[0])],
    ['Lease ID', safeStr(row[1])],
    ['Client Name', safeStr(row[5])],
    ['Location', safeStr(row[6])],
    ['Rejected By', safeStr(userEmail)],
    ['Remarks', safeStr(remarks)]
  ];
  const subject = `Off-Lease Rejected & Cancelled – ${fields[0][1] || 'Unknown Container'}`;
  const body = fields.map(([label, val]) => `${label}: ${val || '-'}`).join('\n') + '\n'
    + '\nThis off-lease request was rejected at Stage 1A (Approval) — the container has been removed from Off-Lease Tracking and handed back to Lease Expiry as a normal active lease.';

  const th = (s) => `<td style="padding:8px 12px;border:1px solid #ddd;background:#f4f4f4;font-weight:bold;font-size:13px;white-space:nowrap;">${s}</td>`;
  const td = (s) => `<td style="padding:8px 12px;border:1px solid #ddd;font-size:13px;">${s || '-'}</td>`;
  const html = `
    <table style="border-collapse:collapse;font-family:Arial,sans-serif;">
      ${fields.map(([label, val]) => `<tr>${th(label)}${td(val)}</tr>`).join('')}
    </table>
    <p style="font-family:Arial,sans-serif;font-size:13px;">This off-lease request was rejected at Stage 1A (Approval) — the container has been removed from Off-Lease Tracking and handed back to Lease Expiry as a normal active lease.</p>
  `;

  await sendMail({ to: 'shivani.dhall@crystalgroup.in', subject, body, html });
  console.log(`[OL-REJECT-EMAIL] Rejection/cancellation notice sent for ${fields[0][1]}`);
}

/* =============================================
   AUTO-CREATE OFF-LEASE STAGE 2 FROM FMS STAGE 8 (2026-08-28)

   Explicit, deliberate workflow change requested by the user: a Stage 8
   (external FMS) row with Movement Type = "Offlease" now creates an
   Off-Lease Tracking row AND completes its Stage 1 (Off-Lease Intimation)
   automatically — attributed to the system ("Auto — FMS Stage 8"), not a
   human. This is DIFFERENT from every other FMS integration in this file
   (getFmsForContainer, enrichWithStage8Movements, getDeliveredKeys), which
   only ever ENRICH a record a person already started via Stage 1 — this is
   the one place Stage 8 data creates a new record by itself.

   SAFETY: dryRun defaults to true. A dry run makes ZERO writes (to Sheets or
   Mongo) — it only reads (Mongo mirror for the dedup set, one live Deployed
   read per candidate, matching the live-read-before-write rule every other
   write path in this file follows) and reports what WOULD happen and why.
   Real writes only happen when a caller explicitly passes dryRun:false —
   this is deliberately NOT wired into the automatic 5-minute FMS refresh
   cron; it must be triggered (and reviewed) explicitly until the user is
   satisfied with dry-run output across real data.
============================================= */

/** "Source DO No" — the last column of OL_HEADERS (olHeaders.generated.js),
 *  a NEW bookkeeping column this feature added, not a live-sheet capture.
 *  Fixed literal, not derived, per this file's established convention for
 *  columns where drift would silently corrupt data (see OL_MARKED_COL_1BASED). */
const OL_SOURCE_DO_COL = 289;

const _normDoLike = (v) => safeStr(v).toUpperCase().replace(/[^A-Z0-9]/g, '');
const OL_AUTO_FMS_MIN_DO_LEN = 5; // same threshold/reasoning as stage8.service.js's MIN_DO_LEN — excludes "NA"-style placeholders

/** Every Source DO already linked to an Off-Lease Tracking row — from the
 *  Mongo mirror (fast), used to skip Stage 8 rows already fetched in (rule:
 *  "no duplicate records"). */
async function _linkedSourceDOs() {
  const { rows } = await getSheetDataFromMongo(OL_SHEET);
  const set = new Set();
  for (const row of rows) {
    const v = _normDoLike(row[OL_SOURCE_DO_COL]);
    if (v) set.add(v);
  }
  return set;
}

/**
 * Scans every Stage 8 "Offlease" movement row (already filtered by
 * readOffleaseRows) and, for each one not yet linked, reports what would
 * happen (dryRun, default) or actually creates the Off-Lease Stage 2 record
 * (dryRun:false).
 *
 * Per-row outcome `status`:
 *   WOULD_CREATE / CREATED   — eligible, everything checks out
 *   ALREADY_LINKED           — this DO is already on an Off-Lease Tracking row
 *   SKIPPED_INVALID          — missing/unusable Container No, Client Name, or DO No
 *   SKIPPED_NOT_IN_DEPLOYED  — container isn't on the Deployed sheet (already
 *                               off-leased elsewhere, or never tracked here) —
 *                               there's no base record (size/type/location/...)
 *                               to seed a tracking row from
 *   ERROR                    — unexpected failure for this one row; never
 *                               aborts the rest of the scan
 */
export async function autoCreateOffLeaseFromFms({ dryRun = true } = {}) {
  const rows = await getAllOffleaseMovementRows();
  const linked = await _linkedSourceDOs();
  // Read once (Mongo mirror — this is a classification pass, not the write
  // itself), shared across every candidate in the scan below, instead of one
  // live Sheets read per row. The actual write, inside
  // _createOffLeaseRecordFromFmsRow, always re-does this lookup fresh and
  // live right before writing regardless of what this snapshot found, so a
  // few minutes of staleness here can only ever produce an overly-cautious
  // SKIPPED_NOT_IN_DEPLOYED at write time, never a wrong write.
  const deployedSnapshot = await getSheetDataFromMongo(SHEETS.DEPLOYED);
  const results = [];

  for (const r of rows) {
    const container = safeStr(r.containerNo).trim();
    const client = safeStr(r.clientName).trim();
    const doRaw = safeStr(r.deliveryOrderNo).trim() || safeStr(r.bookingOrderNo).trim();
    const doNorm = _normDoLike(doRaw);

    const missing = [];
    if (!container) missing.push('Container No');
    if (!client) missing.push('Client Name');
    if (doNorm.length < OL_AUTO_FMS_MIN_DO_LEN) missing.push('DO No');
    if (missing.length) {
      results.push({ container: container || '(blank)', do: doRaw || '(blank)', client, status: 'SKIPPED_INVALID', reason: `Missing/invalid: ${missing.join(', ')}` });
      continue;
    }

    if (linked.has(doNorm)) {
      results.push({ container, do: doRaw, client, status: 'ALREADY_LINKED' });
      continue;
    }

    let deployedInfo;
    try {
      deployedInfo = await _lookupDeployedForOffLease(container, deployedSnapshot, undefined, client);
    } catch (e) {
      results.push({ container, do: doRaw, client, status: 'ERROR', reason: e?.message || String(e) });
      continue;
    }
    if (!deployedInfo.found) {
      results.push({ container, do: doRaw, client, status: 'SKIPPED_NOT_IN_DEPLOYED' });
      continue;
    }

    if (dryRun) {
      results.push({
        container, do: doRaw, client,
        status: 'WOULD_CREATE',
        deployedClientName: safeStr(deployedInfo.found[deployedInfo.colMap.clientName])
      });
      continue;
    }

    try {
      const status = await _createOffLeaseRecordFromFmsRow(container, doRaw, client);
      results.push({ container, do: doRaw, client, status });
    } catch (e) {
      results.push({ container, do: doRaw, client, status: 'ERROR', reason: e?.message || String(e) });
    }
  }

  const summary = results.reduce((acc, x) => { acc[x.status] = (acc[x.status] || 0) + 1; return acc; }, {});
  return { dryRun, scanned: rows.length, summary, results };
}

/** The live-write half of autoCreateOffLeaseFromFms — everything re-checked
 *  fresh inside the lock (dedup set AND the Deployed lookup), never trusting
 *  the caller's dry-run snapshot for the actual write, same as every other
 *  write path in this file. */
async function _createOffLeaseRecordFromFmsRow(containerNo, doRaw, clientNameHint) {
  return withSheetLock(OL_SHEET, async () => {
    await _ensureOffLeaseSheet();

    const linked = await _linkedSourceDOs();
    if (linked.has(_normDoLike(doRaw))) return 'ALREADY_LINKED';

    const { found, colMap, targetRow: deployedTargetRow } = await _lookupDeployedForOffLease(containerNo, undefined, undefined, clientNameHint);
    if (!found) return 'SKIPPED_NOT_IN_DEPLOYED';

    const leaseId = _formatLeaseId(await _peekNextLeaseIdNum());
    const stamp = dmyTime(new Date());
    const s1 = OL_STAGE_INFO[1];

    const newRow = new Array(OL_HEADERS.length).fill('');
    newRow[0] = found[colMap.container] || containerNo;
    newRow[1] = leaseId;
    newRow[2] = safeStr(found[colMap.size]);
    newRow[3] = safeStr(found[colMap.type]);
    newRow[4] = safeStr(found[colMap.clientCode]);
    // Deployed's OWN client name, not the FMS row's — consistent with the
    // rest of the app (access scoping, Sales CRM matching, etc. all key off
    // this sheet's own client-name spelling), and avoids seeding a
    // differently-spelled client name that would itself fail exactly the
    // alias-matching problem this whole feature was built around.
    newRow[5] = safeStr(found[colMap.clientName]);
    newRow[6] = safeStr(found[colMap.location]);
    newRow[7] = fmtCell(found[colMap.deployedDate]);
    newRow[8] = fmtCell(found[colMap.validUpto]);
    const rateVal = found[colMap.rate];
    newRow[9] = typeof rateVal === 'number' ? rateVal : safeStr(rateVal);

    // Stage 1 (Off-Lease Intimation), auto-completed — same status-quad
    // convention saveOffLeaseStage uses (statusCol-2=timestamp,
    // statusCol-1=user, statusCol=status), attributed to the system.
    newRow[s1.startCol] = stamp.split(' ')[0];       // "OL Intimation Date"
    newRow[s1.statusCol - 2] = stamp;                // "Stage 1 Timestamp"
    newRow[s1.statusCol - 1] = 'Auto — FMS Stage 8';  // "Stage 1 User"
    newRow[s1.statusCol] = 'Completed';               // "Stage 1 Status"

    newRow[OL_SOURCE_DO_COL] = doRaw;

    const { rowNum } = await appendRow(OL_SHEET, newRow);

    // 'Auto — FMS Stage 8', same non-human value as "Stage 1 User" above —
    // this record was created by the FMS reconciliation job, not a person,
    // so the Email ID column says so rather than attributing it to nobody.
    await _ensureDeployedEmailIdHeader();
    const dStamp = dmyTime(new Date());
    await batchUpdateValues([
      { range: `'${SHEETS.DEPLOYED}'!V${deployedTargetRow}`, values: [[dStamp]] },
      { range: `'${SHEETS.DEPLOYED}'!W${deployedTargetRow}`, values: [['Off-Lease']] },
      { range: `'${SHEETS.DEPLOYED}'!${colLetter(DEPLOYED_EMAIL_ID_COL)}${deployedTargetRow}`, values: [['Auto — FMS Stage 8']] }
    ]);

    try {
      if (rowNum) {
        await getCollection(OL_SHEET).updateOne(
          { key: `row_${rowNum - 2}` },
          { $set: { key: `row_${rowNum - 2}`, row: newRow } },
          { upsert: true }
        );
      }
      await getCollection(SHEETS.DEPLOYED).updateOne(
        { key: `row_${deployedTargetRow - 2}` },
        { $set: { 'row.21': dStamp, 'row.22': 'Off-Lease', [`row.${DEPLOYED_EMAIL_ID_COL}`]: 'Auto — FMS Stage 8' } }
      );
    } catch (e) {
      console.error('[OL-AUTO-FMS] mirror update failed (reconcile will correct):', e?.message || e);
    }

    console.log(`[OL-AUTO-FMS] Created ${containerNo} / DO ${doRaw} -> ${leaseId} (client: ${newRow[5]})`);
    return 'CREATED';
  });
}

/* =============================================
   STAGE LIST / DETAIL
============================================= */
/**
 * @param opts.deliveredKeys Set of "CONTAINER|client" that have a STAGE-10
 *   site-delivery record. Those containers are treated as finished with
 *   Stage 2 and released to Stage 3 (Gate In).
 *
 *   Stage 2 is read-only and has no form, so its status column can never be
 *   filled — without this, Gate In would gate on a column nothing can write
 *   and no container would ever reach it. STAGE-10 being filled IS the
 *   completion signal for that leg.
 *
 *   Done as a read-time rule rather than by writing "Completed" into the
 *   tracking sheet: that sheet currently has 212 columns where the code
 *   expects 289, so a positional write to a stage status column would land in
 *   the wrong place. This achieves the same movement with no write at all, and
 *   stays correct once the columns are re-synced.
 */
/**
 * When a container was marked Off-Lease on the Deployed sheet — the moment it
 * entered the off-lease workflow, and therefore when Stage 1's clock starts.
 *
 * Read from the "Update" column on the row whose "Status" is Off-Lease. Both
 * are found BY HEADER, not position: this sheet has had columns inserted
 * before, and a positional read would silently return a neighbouring column.
 *
 * Stage 1's SLA previously started from the deployed date, which is when the
 * container went out on lease — often years earlier — so every container
 * looked like a 600-day breach.
 */
export async function getOffLeaseEntryStamp(containerNo, clientName = '') {
  const want = normKey(containerNo);
  if (!want) return '';
  try {
    const { headers, rows } = await getSheetDataFromMongo(SHEETS.DEPLOYED);
    const updCol = _findOlColumnMulti(headers, ['update']);
    const stsCol = _findOlColumnMulti(headers, ['status']);
    const cliCol = _findOlColumnMulti(headers, ['customer name', 'client name']);
    if (updCol < 0) return '';
    // Per container AND client (2026-12-28) — see olEntryStamp.service.js.
    return pickEntryStamp(buildEntryStampMap(rows, { updCol, stsCol, clientCol: cliCol >= 0 ? cliCol : 1 }), containerNo, clientName);
  } catch (e) {
    console.error('[OL-ENTRY-STAMP]', e?.message || e);
  }
  return '';
}

/**
 * Off-Lease's own application of the Sale-Person ownership axis (see
 * salePersonAccess.service.js's header comment for the full picture) —
 * same CRM-resolved owner as Lease Expiry/Renew & Document use, applied to
 * Off-Lease Tracking's Client Name column (row[5] everywhere in this file)
 * instead of Deployed's own "Sale Person" column, which this sheet has no
 * equivalent of.
 *
 * Returns null for an unrestricted caller (admin, or a login with no mapped
 * Sale Person identity) — every read below skips filtering entirely in that
 * case: correct for everyone but the scoped sales logins, and it avoids an
 * unnecessary Sales CRM read on every other call.
 *
 * A company the CRM does not recognise is EXCLUDED for a scoped caller (fail
 * closed) rather than shown — unlike Deployed, this sheet has no sheet-level
 * "Sale Person" value to fall back on, so there is no other signal to trust,
 * and a record with no clear owner is exactly the kind of leak this exists
 * to prevent. See the 2026-08-20 "user-wise client access" request — a
 * Sales login must never see another client's off-lease data through any
 * Off-Lease endpoint, including by guessing a container number.
 */
export async function _offLeaseAccessGate(user) {
  const scope = await salePersonScopeFor(user);
  if (!scope) return null;
  const resolveSalePerson = await getSalePersonResolver();
  return (clientName) => {
    const owner = resolveSalePerson(clientName);
    return !!owner && matchesSalePersonScope(owner, scope);
  };
}

/**
 * Every Client Name Off-Lease Tracking carries for a given container —
 * usually one, occasionally more (the same box off-leased by two different
 * clients at different times, e.g. TRIU6681671 — see getOffLeaseContainerDetail).
 * Falls back to the Deployed sheet when the container has no Off-Lease
 * Tracking row at all (not yet added to the workflow). Used wherever a
 * single container needs an access-gate check without pulling in the full
 * cost of getOffLeaseContainerDetail (stages, FMS, SLA, outstanding, ...) —
 * see getOutstanding's proxy to the Accounts API and offleaseRemarks
 * .service.js's getRemarkThread.
 */
export async function getOffLeaseClientNamesForContainer(containerNo) {
  const want = normKey(containerNo);
  if (!want) return [];
  const names = new Set();
  try {
    const { rows } = await getSheetDataFromMongo(OL_SHEET);
    for (const row of rows) {
      if (normKey(row[0]) !== want) continue;
      const cn = safeStr(row[5]).trim();
      if (cn) names.add(cn);
    }
  } catch (e) { console.error('[OL-ACCESS] tracking scan:', e?.message || e); }
  if (names.size) return [...names];
  try {
    const { rows } = await getSheetDataFromMongo(SHEETS.DEPLOYED);
    for (const row of rows) {
      if (normKey(row[0]) !== want) continue;
      const cn = safeStr(row[1]).trim();
      if (cn) names.add(cn);
    }
  } catch (e) { console.error('[OL-ACCESS] deployed scan:', e?.message || e); }
  return [...names];
}

/** True when `user` is unrestricted, OR the container has at least one
 *  Client Name that resolves to their Sale Person scope. A container with NO
 *  known client name at all (blank sheet cell, nothing in Deployed either)
 *  fails closed for a scoped caller — same reasoning as _offLeaseAccessGate. */
export async function isOffLeaseContainerVisibleToUser(containerNo, user) {
  const gate = await _offLeaseAccessGate(user);
  if (!gate) return true;
  const names = await getOffLeaseClientNamesForContainer(containerNo);
  return names.some((n) => gate(n));
}

/** Internal stage number for "Inspection Checklist" (displays as Stage 4) —
 *  named for the same reason as OL_STAGE2_INTERNAL/OL_STAGE3_INTERNAL above:
 *  the display number is not the internal one, and `3` read inline invites
 *  the wrong assumption. */
const OL_INSPECTION_INTERNAL = 3;
/** Internal stage number for "Billing Reconciliation" (displays as Stage 5). */
const OL_BILLING_INTERNAL = 5;

export async function getOffLeaseData(stage, opts = {}, user) {
  // Display-only list read, no embedded write in this function — safe to
  // serve from the Mongo mirror (Phase 1b), and therefore no
  // _ensureOffLeaseSheet(): see the note in getOffLeaseDashboardData.
  //
  // opts.sheetData: an already-fetched {headers, rows}, so a caller reading
  // every stage's count in one go (getOffLeaseStageCounts) reads the sheet
  // ONCE instead of once per stage — 6 stages read independently, on every
  // 60s poll, from however many browser tabs have the page open, was
  // confirmed 2026-08-26 as the actual cause of repeated
  // "Google Sheets API rate limit" lockouts across the whole app, not just
  // Off-Lease. Every other caller is unaffected: they simply don't pass it,
  // and this reads live as before.
  const { headers, rows } = opts.sheetData || await getSheetDataFromMongo(OL_SHEET);
  const info = OL_STAGE_INFO[stage];
  if (!rows.length || !info) return { headers: [], data: [], stage };

  const gate = await _offLeaseAccessGate(user);
  /* gateFormIndex: the Stage 3 (Gate In) form was removed from the app
     2026-08-24 — a container is gated in the moment the external Google
     Form log ("Stage 3 " tab, read by stage3Form.service.js) shows "Inward
     (Gate-In)" for it, no manual save needed. Repair-not-required rows
     (that SAME form row also marked "Repair Required? = No") skip Stage 4
     (Inspection Checklist) entirely and go straight to Stage 5 (Billing).
     Same "read-time rule, no write" approach as the STAGE-10 delivery
     bypass just above (see its doc comment) and for the identical reason:
     the tracking sheet's own Gate In status column (135) has nothing left
     to write it, exactly like Stage 2's never-fillable column.

     Resolved per-ROW (container + that row's own client), not by container
     number alone — the same box gets reused across different clients over
     its lifetime (GESU9440432: gated in for one client, gated out to
     another, over a year before either one's off-lease cycle), so matching
     by container only risks pulling a different client's stale event. See
     pickGateFormForClient's doc comment in stage3Form.service.js. */
  const { deliveredKeys, gateFormIndex } = opts;
  const displayIndices = [0, 1, 2, 3, 5, 6, 7, 8];
  const displayHeaders = ['Container No', 'Lease ID', 'Size', 'Type', 'Client Name', 'Location', 'Deployed Date', 'Valid Upto'];
  /* The gate is the previous ACTIVE stage, not stage-1: with Stage 4 retired,
     Billing (stage 5) waits on Stage 3, otherwise it would wait forever on a
     status column nothing can ever fill. */
  const prevNum = _prevActiveStage(stage);
  const prevInfo = prevNum ? OL_STAGE_INFO[prevNum] : null;
  /* The Intimation Approval gate sits immediately after Stage 1, so it applies
     to whichever stage FOLLOWS Stage 1 in the workflow — currently internal 6.
     This was keyed on `stage === 2`, the RETIRED Lifting/Arrival stage, so the
     gate never fired: all 6 containers awaiting approval were also listed as
     pending at Transportation, and the tab badges summed to 43 against 37
     active records. */
  const gatedByApproval = prevNum === 1;
  /* Resolved unconditionally (not just when gatedByApproval) — the STAGE-10
     delivery bypass below also needs it, since that bypass walks around the
     gate this column normally enforces. */
  const intApprovalCol = _findOlColumnMulti(headers, ['intimation approval status', 'intimation appt status', 'approval status']);
  /* Stage 1's own Reject tab reads these straight off the SAME columns
     saveOffLeaseApprovalAction(Fast) already writes on Rejected — no new
     sheet columns needed, unlike Hold (which has nothing existing to read). */
  const intApprovalRemarkCol = _findOlColumnMulti(headers, ['intimation approval remark', 'intimation appt remark', 'approval remark']);
  const intApprovalTimestampCol = _findOlColumnMulti(headers, ['intimation approval timestamp', 'intimation appt timestamp']);
  const intApprovalUserCol = _findOlColumnMulti(headers, ['intimation approval user', 'intimation appt user']);

  const finalData = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row[0] || String(row[0]).trim() === '') continue;

    if (gate && !gate(safeStr(row[5]))) continue;

    const containerKey = _containerKey(row[0]);
    // Deployed Date as the cycle boundary — see pickGateFormForClient's own
    // doc comment (BUG FOUND AND FIXED 2026-11-05, MOAU0749105).
    const rowDeployedAtMs = (() => { const d = parseDate(row[7]); return d ? d.getTime() : null; })();
    const gfRow = gateFormIndex ? pickGateFormForClient(gateFormIndex.get(containerKey) || [], row[5], rowDeployedAtMs) : null;
    const gatedIn = isGatedIn(gfRow);
    // Active "Move To Stage" jump (any reason) — computed once, reused
    // below both to skip stages this jump bypassed and to land the row in
    // its chosen destination stage's queue. See _jumpSkipsStage's doc comment.
    const jumpTarget = _jumpTargetInternal(row);

    const statusVal = row[info.statusCol];
    /* BUG FOUND AND FIXED 2026-11-14 ("send back hua hai tho stage 1 mai hi
       dikhe na stage 5 mai kyu dikh raha hai"): saveOffLeaseSendBackFromBilling
       resets BOTH Stage 1's own status AND Stage 5's own status back to
       blank, so a blank Stage 5 status column alone looks identical to
       "never yet submitted" — this row walked right back into Stage 5's own
       pending queue (and every other later stage's) via the ordinary
       statusVal-blank check just below, exactly as if it were a brand new
       container, even though it genuinely belongs back at Stage 1 only. The
       one safe signal that this is a send-back rather than a fresh row:
       Stage 1's own Remark (col_14) is non-empty while Stage 1's own status
       is still blank — that combination is only ever written by a send-back
       (saveOffLeaseSendBackFromApproval/saveOffLeaseSendBackFromBilling),
       never by a container that simply hasn't reached Stage 1 yet. Excluded
       from every stage's queue EXCEPT Stage 1 itself, where it must keep
       showing as pending. */
    const sentBackToStage1 = Number(stage) !== 1
      && safeStr(row[OL_STAGE_INFO[1].statusCol]).trim() === ''
      && safeStr(row[14]).trim() !== '';
    if (sentBackToStage1) continue;
    /* A rejected row's OWN Stage 1 Status stays 'Completed' forever — that
       is a prerequisite for ever having reached Stage 1A/Approval in the
       first place (see getOffLeaseApprovalData's queue-membership check) —
       so without this it could never appear in ITS OWN Reject tab below.
       Bypasses the generic statusVal gate ONLY for a genuinely rejected row
       on Stage 1's Reject view; every other case still gates on it exactly
       as before. */
    const rejected = Number(stage) === 1 && intApprovalCol >= 0
      && String(row[intApprovalCol]).trim().toLowerCase() === 'rejected';
    /* Gate In (internal 7) has no form left to fill its own status column —
       the external form confirming it IS the completion signal, so a
       gated-in container must drop out of this queue exactly as if that
       column had been written.
       CHANGED 2026-09-04, explicit request: Inspection Checklist (internal
       3) no longer drops a repair-not-required container from its queue —
       every gated-in container now waits here for Inspection to actually be
       completed, whether or not the Gate-In form marked Repair Required as
       No. isRepairNotRequired/repairSkip is no longer read in this
       function at all — it remains a real, useful data point elsewhere
       (Container Lookup's own history display still shows what the Gate-In
       form said), just never again as a queue-bypass signal. */
    if (Number(stage) === OL_STAGE3_INTERNAL && gatedIn) continue;
    /* A "Purchased" move is held OUT of Final Billing until Stage 4.5
       (Final Confirmation) has actually been confirmed — explicit request
       2026-12-08 ("stage 4.5 mai jayega stage 5 mai nahi"). The jump target
       column still reads Billing (5), deliberately: Billing IS where the
       record ends up, and target 5 produces exactly the right skip set
       (Gate In and Inspection, via _jumpSkipsStage). Stage 4.5 is a GATE in
       front of Billing, not a separate jump destination — it has no
       OL_STAGE_INFO entry, no column range and no position in
       OL_ACTIVE_STAGE_NUMS, so inventing an internal stage number for it
       here would have to be special-cased by every one of those. Gating
       instead of re-targeting keeps the whole existing jump machinery
       untouched and leaves exactly one new rule to reason about: a sold
       container appears at 4.5 first, then at Billing once confirmed.
       'Sent Back' and blank both hold it; only 'Confirmed' releases it. */
    /* WIDENED 2026-12-10 (live report: "yah stage 5 mai dikh raha haa hai"
       on SZLU9446763/OF0054 and GRMU5181208/OF0055 — both listed in Final
       Billing while Stage 4.5 was still their real position).

       The trigger used to be the move reason ALONE, so only a Purchased /
       Location Change container was ever held back. An ordinary container
       reaches 4.5 by the OTHER route — an Approved Stage 4A inspection —
       and nothing here consulted that, so Billing listed it immediately and
       4.5 was effectively advisory for most of the pipeline.

       The trigger now matches _isPendingFinalConfirmation's own, the
       declared single source of truth for "is this row at 4.5 right now":
       a qualifying move reason OR an Approved inspection approval.

       The RELEASE condition is deliberately NOT taken from that helper.
       It tests for a BLANK status, which would let a 'Sent Back'
       confirmation through into Billing; this gate's original comment is
       explicit that "'Sent Back' and blank both hold it; only 'Confirmed'
       releases it", and that has to survive the widening. So the trigger is
       shared with that helper and the release is not.

       Measured before changing: all 3 rows in Billing's queue today read
       'Confirmed', so nothing moves out on day one — this stops future
       leakage rather than reshuffling the current queue. */
    const needsFinalConfirmation =
      OL_FINAL_CONFIRMATION_MOVE_REASONS.has(safeStr(row[OL_MOVE_REASON_COL]).trim())
      || safeStr(row[OL_INSPECTION_APPROVAL_STATUS_COL]).trim() === 'Approved';
    if (Number(stage) === OL_BILLING_INTERNAL
        && needsFinalConfirmation
        && safeStr(row[OL_FINAL_CONFIRMATION_STATUS_COL]).trim() !== 'Confirmed') continue;
    /* A container still waiting on Stage 4A (Inspection Approval) is NOT
       pending at Final Billing — live report 2026-12-08 ("estimate stage 4A
       pending hai tho stage 5 mai kyu dikh rahe hai"), confirmed: 5 of the
       10 rows in Stage 5's queue were sitting in Stage 4A's queue at the
       same time, MSCU9692143/OF0028 among them. Stage 5's generic gate is
       its previous ACTIVE stage (Inspection, internal 3) being non-blank,
       and 4A is a sub-gate AFTER that with no stage of its own in
       OL_ACTIVE_STAGE_NUMS — so nothing here ever consulted it, exactly
       like the Final Confirmation gap found on 2026-12-05.

       Scoped to rows that genuinely HAVE an estimate, as asked ("jiske
       estimate hai woh dekh ke stage se hatao") — NOT to every blank
       approval. A no-estimate container is auto-approved the moment Stage 4
       is submitted (see autoApproveNoEstimate above), but rows submitted
       BEFORE that auto-approval shipped can sit with a permanently blank
       approval column and no estimate to approve; gating on blankness
       alone would strand those out of Billing forever. Mirrors Stage 4A's
       own queue (getOffLeaseInspectionApprovalData): inspection Completed
       plus a blank approval status, with the estimate test added. */
    if (Number(stage) === OL_BILLING_INTERNAL
        && safeStr(row[OL_STAGE_INFO[OL_INSPECTION_INTERNAL].statusCol]).trim().toLowerCase() === 'completed'
        && safeStr(row[OL_INSPECTION_APPROVAL_STATUS_COL]).trim() === ''
        && _olInspectionEstimateTotal(row) != null) continue;
    /* Stage 7 (Payment Status)'s own Pending/Completed tabs — explicit
       request 2026-10-03. Every other stage/filter combination here only
       ever shows PENDING rows (blank statusVal); this is the one place that
       inverts it, showing only rows this stage's own Save Stage (the UTR
       Number submission) has already completed. */
    if (Number(stage) === 8 && opts.filter === 'completed') {
      if (!statusVal || String(statusVal).trim() === '') continue;
    } else if (!(Number(stage) === 1 && opts.filter === 'reject' && rejected)) {
      if (statusVal && String(statusVal).trim() !== '') continue;
    }
    /* This row was moved directly past `stage` via an active jump — it isn't
       genuinely pending here, it jumped straight to its chosen destination
       stage instead. */
    if (_jumpSkipsStage(jumpTarget, stage)) continue;
    /* BUG FOUND AND FIXED 2026-11-25 (live report, Site Cabin 56/OF0030 —
       "move to stage hua hai tho stage 3 mai kyu dikh raha hai... woh
       stage 5 mai dikhna chahiye"): a jump can land a row exactly ON
       `stage` (jumpLanded below exists for this, forcing it INTO that
       stage's queue) with that stage's own status column never filled —
       by design, since the whole point of a Client Scope/Other-type jump
       is that Crystal never does that stage's own work. That's fine the
       MOMENT it lands. But once some LATER stage in the workflow already
       has real (non-bypass) data — i.e. the record has visibly moved on
       again, same "implied done" backward-pass signal
       getOffLeaseContainerDetail/_classifyOffLeaseStages already use for
       display — this row is no longer genuinely pending here either.
       SCOPED STRICTLY to `stage` being THIS row's own active jump
       destination (not every stage, for every row): a first attempt at
       this fix checked "any later stage has real data" unconditionally
       and broke Stage 1's own queue — 19 genuinely-pending-at-Stage-1
       rows (BMOU9729398/OF0014 and others) still carry a stale
       "Completed" in Inspection Checklist's status column (28) left over
       from an EARLIER off-lease cycle on the same recycled container/box
       (see pickGateFormForClient's own doc comment for this exact reuse
       pattern), which this check wrongly read as "already past Stage 1"
       for a brand new cycle that never touched Inspection at all.
       Limiting it to the jump-landing case keeps it from ever looking at
       a row with no active jump in the first place. */
    if (jumpTarget === Number(stage)) {
      const stageIdx = OL_ACTIVE_STAGE_NUMS.indexOf(Number(stage));
      const laterStageHasRealData = stageIdx >= 0 && OL_ACTIVE_STAGE_NUMS.slice(stageIdx + 1)
        .some((laterStage) => {
          const laterInfo = OL_STAGE_INFO[laterStage];
          return laterInfo && safeStr(row[laterInfo.statusCol]).trim() !== '';
        });
      if (laterStageHasRealData) continue;
    }
    /* Stage 1's Hold / Reject sub-tabs — same row, three queues:
       opts.filter selects which ONE shows; the default (no filter) view
       shows everything else (a held or rejected record disappears from the
       normal pending list the moment it's put on hold or rejected).
       Irrelevant to every other stage, so this only ever branches for
       Stage 1. */
    /* CHANGED 2026-12-08 ("HOLD AND DISPUTE BUTTON DEO SAB KO, WOH HOLD
       WALE STAGE MAI DIKHEGA"): Hold is no longer Stage 1's alone — every
       stage now has a Hold view, and Dispute shares it rather than getting
       a tab of its own. A parked record (held OR disputed) drops out of
       whichever stage's pending queue it was in and appears in that same
       stage's Hold view, same row, no duplicate. Reject stays Stage 1 only:
       it mirrors a Stage 1A approval decision and has no meaning elsewhere. */
    /* CHANGED AGAIN 2026-12-08, same day, explicit correction: "from mai bas
       hold and dispute button and remarks add karna hai — data jo stage mai
       tha wahi stage mai hona chahiye hai".

       Hold and Dispute are ANNOTATIONS, not moves. A flagged record stays
       exactly where it was, in its own stage's normal pending queue; the
       Hold view is a filtered LOOK at that same stage, not a holding pen
       the record is removed into. The first cut of this feature did remove
       them, which is what emptied every queue and showed 112 records "on
       hold" — wrong twice over, since the column collision made every row
       look flagged as well.

       NOTE this also drops Stage 1 Hold's original "disappears from the
       pending list" behaviour, which predates this feature. That follows
       directly from the instruction above, and keeping one rule for all
       three stages beats Stage 1 behaving differently from 2 and 3 — but
       it IS a change to something that worked, so it is called out here
       and in the hand-off rather than slipped in.

       Reject is untouched: it genuinely does remove a record from Stage 1's
       queue, because a rejected intimation is not pending work. */
    if (opts.filter === 'hold') { if (!OL_PARK_STAGES.has(Number(stage)) || !_isParked(row)) continue; }
    else if (Number(stage) === 1 && opts.filter === 'reject') { if (!rejected) continue; }
    else if (Number(stage) === 1 && rejected) continue;
    /* CHANGED 2026-12-28 (explicit request: "hold pe hai tho hold wale stage
       mai dikhe, baki koi stage mai na dikhe"): a record that is On Hold or
       Disputed now shows ONLY in the Hold view, in none of the stage queues —
       the 2026-12-08 "annotation, not a move" rule above is reversed on
       purpose. Nothing is lost: the row never moves, and when the hold ends
       (7-day auto-expiry, or Remove Hold/Dispute) the record is back in its
       own stage's queue exactly where it was. The 2026-12-08 mass-hold
       incident was the column-collision bug described above, not this rule. */
    if (opts.filter !== 'hold' && !opts.includeParked && OL_PARK_STAGES.has(Number(stage)) && _isParked(row)) continue;

    /* Has this container's site delivery been recorded in STAGE-10?
       CHANGED 2026-11-20 (explicit request, live on CICU3876539/OF0110,
       "pending show stage 2 this is not fil stage 8 9 10"): was keyed on
       container alone (see getDeliveredKeys' own doc comment for that
       history, including the MYRU4513729/SZLU9446439/GESU9563904/
       CXRU1037294/CAIU5404270 cases that earlier, STRICTER client-matching
       attempt broke) — a container-only match let a DIFFERENT client's real
       delivery of the same reused box advance this record, even though its
       own Movement/Transport/Site Delivery panel showed nothing. Now uses
       getDeliveredKeysWithClient + isDeliveredSinceForClient, which matches
       via clientMatches (tolerant of spacing/punctuation — the SAME fuzzy
       match getFmsForContainer/matchRow already use elsewhere, not the
       strict equality that caused the earlier regressions), scoped to THIS
       row's own client (row[5]). Passing sinceMs as null keeps the original
       "ever delivered" fallback. */
    const delivered = deliveredKeys ? isDeliveredSinceForClient(deliveredKeys, containerKey, row[5], null) : false;
    /* Manual "Move To Stage" closeout (saveOffLeaseMoveToStage(Fast)) — the
       same completion signal as `delivered`, for containers that never go
       through the FMS-tracked transport chain at all (a direct client-to-
       client transfer, or some other disposition). Read straight off this
       same row, no extra fetch. */
    const movedOut = _isMovedOut(row);

    /* Stage 2 (internal 6) is DONE once STAGE-10 has its delivery, or once
       it's been manually moved — drop it from that queue so it is not shown
       as still awaiting transport. Only once it has actually reached Stage
       2, though: a row still sitting at Stage 1 must stay there. */
    if (Number(stage) === OL_STAGE2_INTERNAL && (delivered || movedOut)
        && safeStr(row[OL_STAGE_INFO[1].statusCol]).trim() !== '') continue;

    if (prevInfo) {
      /* ...and released into the next stage on the same signal, regardless of
         the (unfillable) Stage 2 status column.

         Stage 1 must still be COMPLETE. The delivery signal substitutes for
         the Stage 2 gate only — it is not a licence to skip the rest of the
         chain. Without this check a container whose delivery was recorded but
         whose intimation was never completed appeared in Stage 1 and Stage 3
         at the same time, which is how 7 + 20 + 10 came to 37 against 36
         records. */
      const stage1Done = safeStr(row[OL_STAGE_INFO[1].statusCol]).trim() !== '';
      /* Gate In (internal 7) has no status column of its own that a
         submission ever fills (see OL_STAGE2_INTERNAL's own bypass just
         above) — released instead by the external delivery signal, same
         "progress outran paperwork" shape as the check below. (Internal
         Stage 10 briefly needed this same release 2026-09-18 to 2026-09-22,
         while it sat directly after Transportation in the workflow — removed
         along with the rest of that stage.) */
      const releasedByDelivery = Number(stage) === OL_STAGE3_INTERNAL && (delivered || movedOut) && stage1Done;
      /* Gate In being confirmed says nothing about whether Transportation
         itself was ever completed — the external form only tracks physical
         gate movements, not this app's own Stage 2. A container gated in
         without Transportation done (or delivered) is the SAME "physical
         progress outran paperwork" shape as the intimation-approval check
         below, one stage earlier: MSCU9692143 showed gated in with
         Transportation still blank and no STAGE-10 delivery, and without
         this check it jumped straight into the Inspection queue while
         Transportation's own tab still correctly listed it as pending —
         two queues both claiming the same container. */
      const transportDone = safeStr(row[OL_STAGE_INFO[OL_STAGE2_INTERNAL].statusCol]).trim() !== '' || ((delivered || movedOut) && stage1Done);
      /* Same "released past a column nothing can fill" shape as the
         delivery bypass, one link further down the chain: Inspection's gate
         is normally Gate In's status column (135); a gated-in container
         releases into Inspection instead on the external form's signal —
         CHANGED 2026-09-04: regardless of Repair Required Yes/No now (see
         the identical change on the Stage 4 exclusion above). Billing no
         longer has an equivalent repair-not-required bypass of its own —
         every container must actually pass through Inspection's queue
         first; removed the direct-to-Billing release that used to skip it. */
      const releasedByGateForm = Number(stage) === OL_INSPECTION_INTERNAL && gatedIn && transportDone;
      /* This row's active jump names `stage` as its actual destination — it
         must appear in this queue right now regardless of whatever normally
         gates entry to it (an intermediate stage's own status), which is
         the whole point of a direct jump. See _prepareMoveToStage/
         saveOffLeaseMoveToStage's doc comments. */
      const jumpLanded = jumpTarget != null && Number(stage) === jumpTarget && stage1Done;
      const bypassed = releasedByDelivery || releasedByGateForm || jumpLanded;
      const prevStatus = row[prevInfo.statusCol];
      /* Stage 7 (Payment Status)'s own previous stage (11, SD Refunds) needs
         to be fully 'Completed', not merely non-blank, before a container
         lists as pending here — explicit bug report 2026-10-05 ("why show
         stage 7 pending 6A and 6B stage" — a container still awaiting HOD
         was already showing in Stage 7's queue). 11 now also sits at an
         intermediate 'Submitted' value the whole time HOD/CEO review it (see
         markOffLeaseSdRefundSubmitted's own doc comment), which is non-blank
         but must NOT satisfy this gate on its own — only the generic "any
         non-blank previous status" rule every other stage uses is too loose
         for this one specific pair. */
      const prevSatisfied = (Number(stage) === 8 && prevNum === 11)
        ? safeStr(prevStatus).trim() === 'Completed'
        : !!(prevStatus && String(prevStatus).trim() !== '');
      if (!bypassed && !prevSatisfied) continue;

      /* The intimation approval gate sits right after Stage 1 — normally
         only checked here when this stage directly follows Stage 1
         (gatedByApproval). The bypasses above skip straight past a stage
         that directly follows Stage 1 in various ways, walking around that
         gate entirely: a container whose physical progress outran its own
         intimation approval in this app must still wait in Pending
         Approval, not jump the queue. Found 2026-08-20 via CXRU1042578 for
         the original delivery bypass — the same risk applies to gateInKeys/
         repairNotRequiredKeys, both external signals with no idea whether
         this app's own approval step ever happened. */
      if ((gatedByApproval || bypassed) && intApprovalCol >= 0) {
        const intApproval = row[intApprovalCol];
        if (!intApproval || String(intApproval).trim().toLowerCase() !== 'approved') continue;
      }
    }

    const displayRow = displayIndices.map((ci) => safeStr(row[ci]));
    const item = { row: displayRow, _rowNum: i + 2 };

    for (const bCol of displayIndices) item[`col_${bCol}`] = fmtCell(row[bCol]);
    for (let c = info.startCol; c <= info.endCol; c++) item[`col_${c}`] = fmtCell(row[c]);

    /* Hold's and Dispute's own Remarks/Comment — only meaningful on a Hold
       view, but cheap to attach unconditionally for the stages that have
       one, so the fields are there whichever sub-tab reads this list.
       Widened from Stage 1 to OL_PARK_STAGES 2026-12-08, alongside Dispute;
       `onDispute` is what lets that shared view label each row. */
    if (OL_PARK_STAGES.has(Number(stage))) {
      item.holdRemarks = safeStr(row[OL_HOLD_REMARKS_COL]);
      item.holdBy = safeStr(row[OL_HOLD_BY_COL]);
      item.holdTimestamp = safeStr(row[OL_HOLD_TIMESTAMP_COL]);
      item.onHold = _isOnHold(row);
      item.holdExpiresAt = item.onHold ? _holdExpiryIso(row) : '';
      item.onDispute = _isOnDispute(row);
      item.disputeRemarks = safeStr(row[OL_DISPUTE_REMARKS_COL]);
      item.disputeBy = safeStr(row[OL_DISPUTE_BY_COL]);
      item.disputeTimestamp = safeStr(row[OL_DISPUTE_TIMESTAMP_COL]);
    }
    if (Number(stage) === 1) {
      /* Reject's own Remarks — read off the SAME Intimation Approval
         columns saveOffLeaseApprovalAction(Fast) writes on Rejected. */
      item.rejectRemarks = intApprovalRemarkCol >= 0 ? safeStr(row[intApprovalRemarkCol]) : '';
      item.rejectBy = intApprovalUserCol >= 0 ? safeStr(row[intApprovalUserCol]) : '';
      item.rejectTimestamp = intApprovalTimestampCol >= 0 ? safeStr(row[intApprovalTimestampCol]) : '';
    }

    /* "Client to Client" pending-DO draft, on Transportation's own list —
       explicit request 2026-09-24. A row with one of these is NOT yet
       _isMovedOut (that's exactly what keeps it in this queue at all — see
       the intimation-approval/bypass filtering above), so the frontend needs
       this to show "Client to Client — Stage 8 Fetch Pending (DO: ...)"
       instead of the generic "no STAGE-8 record" label (StagePageBase.jsx's
       FmsDots). Same fields as getOffLeaseStageDetail's own _ctcPending. */
    if (Number(stage) === OL_STAGE2_INTERNAL) {
      const ctcPendingDo = safeStr(row[OL_CTC_PENDING_DO_COL]).trim();
      if (ctcPendingDo) {
        item.ctcPending = {
          doNumber: ctcPendingDo,
          newClientName: safeStr(row[OL_CTC_PENDING_NEW_CLIENT_COL]),
          remarks: safeStr(row[OL_CTC_PENDING_REMARKS_COL]),
          date: safeStr(row[OL_CTC_PENDING_DATE_COL])
        };
      }
    }

    finalData.push(item);
  }
  return { headers: displayHeaders, data: finalData, stage, stageLabel: info.label, statusCol: info.statusCol };
}

/**
 * Every active stage's pending count in one call, keyed by INTERNAL stage
 * number (1, 3, 5, 6, 7, 8) plus `approval` — running the exact same queue
 * logic (getOffLeaseData) each tab uses, with the same STAGE-10 delivery /
 * Gate-In / repair-skip bypasses, rather than a separate counting pass that
 * can silently drift from what the queues actually show.
 *
 * The single source of truth for BOTH the Off-Lease tab badges
 * (offlease.controller.js's getStageCounts) and the My Task dashboard
 * (tasks.service.js's getMyTasks) — which used to duplicate this with its
 * own much older, bypass-unaware counter (_olStageCounts, approve.service.js)
 * that walked stages 1..8 in plain NUMERIC order (not the actual workflow
 * order 1->6->7->3->5->8) and had never heard of the Gate-In form, repair
 * skip, or delivery signal. The moment a container's progress depended on
 * any of those — which is now the normal case, not the exception — that
 * counter saw its status column forever blank and stopped it dead, so My
 * Task showed 0 pending at every stage past Intimation while the real
 * queues (and this function) correctly saw 3, 11, 6, 3... (found 2026-08-25
 * comparing the two dashboards side by side).
 */
export async function getOffLeaseStageCounts(user) {
  let deliveredKeys;
  try { deliveredKeys = await getDeliveredKeysWithClient(); } catch (e) { deliveredKeys = undefined; }
  const gfIndex = getGateFormIndexSync();
  // ONE read for all 6 stages + the approval count — see getOffLeaseData's
  // opts.sheetData doc comment for why this used to be 7 separate live
  // reads of the identical sheet on every call.
  const sheetData = await getSheetDataFromMongo(OL_SHEET);

  const counts = {};
  await Promise.all(OL_ACTIVE_STAGE_NUMS.map(async (s) => {
    try {
      const d = await getOffLeaseData(s, { deliveredKeys, gateFormIndex: gfIndex, sheetData }, user);
      counts[s] = d.data.length;
    } catch (e) {
      counts[s] = null;   // null = unknown, so the caller shows no badge at all
    }
  }));

  let approval = null;
  try { approval = (await getOffLeaseApprovalData(user, sheetData)).data.length; } catch (e) { /* leave null */ }

  let inspectionApproval = null;
  try { inspectionApproval = (await getOffLeaseInspectionApprovalData(user, sheetData)).data.length; } catch (e) { /* leave null */ }

  let finalConfirmation = null;
  try { finalConfirmation = (await getOffLeaseFinalConfirmationData(user, sheetData)).data.length; } catch (e) { /* leave null */ }

  return { counts, approval, inspectionApproval, finalConfirmation };
}

/**
 * Later of two Dates, ignoring whichever is null. Null if both are.
 */
function _laterStamp(a, b) {
  if (a && b) return a.getTime() >= b.getTime() ? a : b;
  return a || b || null;
}

/**
 * Stage 2 (Transportation, internal 6) and Gate In (internal 7)'s TAT — special-
 * cased out of the generic attachStageTat below because neither fits its
 * "previous stage's own status column" rule (Stage 2's own status column is
 * essentially never written — see OL_STAGE2_INTERNAL's bypass comments in
 * getOffLeaseData).
 *
 * REDEFINED 2026-09-03 — Transportation TAT's window changed, per an explicit
 * full-pipeline spec that superseded the same-day-earlier "physical transit"
 * definition (STAGE-8/9-fetch -> STAGE-10-fetch, worked example: Stage 8
 * fetched 01-Sep 10:00 AM, Stage 10 fetched 03-Sep 09:00 AM -> 1d 23h). That
 * measurement is intentionally no longer tracked as its own named TAT — the
 * new spec explicitly chose the Stage-2-entry-to-booking-confirmed window
 * over it (asked directly which of the two the metric should be; "switch",
 * not "track both").
 *
 *  - Transportation TAT starts the moment the case ENTERS Stage 2 — i.e. the
 *    Intimation Approval gate is approved (a container isn't actually in
 *    Stage 2 before that; mirrors the same approval-gate convention already
 *    used for the generic per-stage walk elsewhere in this app).
 *  - Transportation TAT ends — frozen permanently, never recomputed against
 *    "now" again — the moment STAGE-8 (movement booked) AND STAGE-9
 *    (transported) BOTH have a matching row for this container (the later of
 *    their own two real timestamps). Do not start Gate In's clock here.
 *  - Not yet approved -> no TAT at all (null), the case hasn't reached Stage 2
 *    yet. Approved but STAGE-8/9 not yet both matched -> still Running, live
 *    duration from approval to now.
 *  - Gate In's own clock is unrelated to any of the above — see below.
 *
 * Matched via getMatchedFmsForContainer — the SAME exact container+client
 * match (matchRow) the Stage 2 grid's own FMS status dots use, not
 * getFmsForContainer/matchByContainer (see that function's own doc comment
 * for why: matchByContainer silently drops the client check entirely when
 * called with no cycle-start bound, which previously produced a false
 * "Completed" from a completely unrelated client's old movement on a reused
 * container number — confirmed 2026-09-02 via CXRU1042578).
 *
 * Recalculates from live FMS/approval data on every call — nothing here is
 * stored, so every existing Transportation/Gate-In record is already
 * computed with this corrected logic the next time it's read; there is no
 * separate migration.
 */
async function _attachTransportGateInTat(result, stageNum, budget) {
  const { headers, rows } = await getSheetDataFromMongo(OL_SHEET);
  const apStatusCol = _findOlColumnMulti(headers, ['intimation approval status', 'intimation appt status', 'approval status']);
  const apTsCol = _findOlColumnMulti(headers, ['intimation approval timestamp', 'intimation appt timestamp']);

  for (const item of result.data) {
    const row = rows[item._rowNum - 2] || [];
    const container = item.row?.[0];
    const client = item.row?.[4];

    let fms = null;
    try { fms = await getMatchedFmsForContainer(container, client); } catch (e) { fms = null; }

    // Transportation's own start: case entered Stage 2 = Intimation Approval
    // approved.
    const apStatus = apStatusCol >= 0 ? safeStr(row[apStatusCol]).trim().toLowerCase() : '';
    const approvedAt = (apStatus === 'approved' && apTsCol >= 0) ? parseStamp(row[apTsCol]) : null;
    // transportation_tat_end: STAGE-8 and STAGE-9 both matched — the later of
    // their own two real timestamps (stable, never Date.now(), so this stays
    // identical across refreshes and re-logins).
    const stage89At = (fms?.movement && fms?.transport)
      ? _laterStamp(parseStamp(fms.movement.timestamp), parseStamp(fms.transport.lastUpdated))
      : null;
    // Gate In's own start: STAGE-10's own real Timestamp column — never
    // borrowed from STAGE-8/9.
    const stage10At = fms?.delivery ? parseStamp(fms.delivery.timestamp) : null;
    // Transportation's own end — normally stage89At, but explicit rule
    // 2026-09-03: "when Stage 10 is fetched, Transportation TAT must already
    // be stopped" / "never run two stage TATs simultaneously". STAGE-10 only
    // ever arrives once a shipment has physically gone through Stage 8/9, so
    // if STAGE-10 somehow matched before STAGE-8/9 did (FMS data landing out
    // of order — the same "paperwork catching up to physical reality"
    // pattern already documented elsewhere in this file), STAGE-10's own
    // timestamp is the best available proof Transportation is over, and
    // using it here is what keeps Transportation and Gate In from ever both
    // reading "running" at once.
    const transportEndAt = stage89At || stage10At;

    if (stageNum === OL_STAGE2_INTERNAL) {
      if (!approvedAt) { item.tat = null; continue; }

      if (transportEndAt) {
        // Frozen at the end instant — not recomputed against "now".
        // BACKDATED CASE: if the end timestamp somehow predates approval
        // (data entered out of order in the external system), clamp to 0
        // rather than show a negative duration, and say so explicitly
        // rather than let "Completed · 0m" read as a bug.
        const rawElapsed = transportEndAt.getTime() - approvedAt.getTime();
        const elapsed = Math.max(0, rawElapsed);
        item.tat = {
          startedAt: approvedAt.toISOString(),
          completedAt: transportEndAt.toISOString(),
          budget: budgetLabel(budget),
          elapsed: humanize(elapsed),
          elapsedMs: elapsed,
          delayed: elapsed > budget,
          overdueBy: elapsed > budget ? humanize(elapsed - budget) : '',
          completed: true,
          backdated: rawElapsed < 0
        };
      } else {
        const elapsed = Date.now() - approvedAt.getTime();
        item.tat = {
          startedAt: approvedAt.toISOString(),
          budget: budgetLabel(budget),
          elapsed: humanize(elapsed),
          elapsedMs: elapsed,
          delayed: elapsed > budget,
          overdueBy: elapsed > budget ? humanize(elapsed - budget) : '',
          completed: false
        };
      }
    } else {
      // Gate In — starts exactly at STAGE-10's own fetch timestamp.
      //
      // FIXED 2026-09-03: this used to have no stop point at all, so a
      // container stayed "running" forever once STAGE-10 was ever matched —
      // even long after it had physically gated in and moved on to
      // Inspection/Billing/FMS Closure, which inflated "currently overdue"
      // far past the real, live Stage 3 queue (confirmed live: 17 shown vs
      // ~5 actually pending). Gate In DOES have a real completion signal —
      // the Stage 3 form's own "Inward (Gate-In)" submission (isGatedIn),
      // the same signal every other bypass check in this app already uses —
      // frozen at that form's own timestamp once it exists.
      if (!stage10At) { item.tat = null; continue; }
      // Deployed Date as the cycle boundary — see pickGateFormForClient's
      // own doc comment (BUG FOUND AND FIXED 2026-11-05, MOAU0749105).
      const rowDeployedAtMs = (() => { const d = parseDate(row[7]); return d ? d.getTime() : null; })();
      const gfRow = getGateFormForContainer(container, client, rowDeployedAtMs);
      const gateInAt = isGatedIn(gfRow) ? parseStamp(gfRow?.timestamp) : null;
      if (gateInAt) {
        const rawElapsed = gateInAt.getTime() - stage10At.getTime();
        const elapsed = Math.max(0, rawElapsed);
        item.tat = {
          startedAt: stage10At.toISOString(),
          completedAt: gateInAt.toISOString(),
          budget: budgetLabel(budget),
          elapsed: humanize(elapsed),
          elapsedMs: elapsed,
          delayed: elapsed > budget,
          overdueBy: elapsed > budget ? humanize(elapsed - budget) : '',
          completed: true,
          backdated: rawElapsed < 0
        };
      } else {
        const elapsed = Date.now() - stage10At.getTime();
        item.tat = {
          startedAt: stage10At.toISOString(),
          budget: budgetLabel(budget),
          elapsed: humanize(elapsed),
          elapsedMs: elapsed,
          delayed: elapsed > budget,
          overdueBy: elapsed > budget ? humanize(elapsed - budget) : '',
          completed: false
        };
      }
    }
  }
  result.tatBudget = budgetLabel(budget);
  return result;
}

/**
 * Attaches a `tat` to every row of a stage list, in place.
 *
 * The clock starts when the stage became actionable, not when the container
 * entered off-lease: for Stage 1 that is the Deployed sheet's Off-Lease stamp,
 * and for every later stage it is the previous stage's completion. Measured
 * against now, because these rows are by definition still pending.
 *
 * Stage 2 (Transportation) and Gate In are handled separately, by
 * _attachTransportGateInTat above — see its doc comment for why the rule
 * below does not fit either of them.
 *
 * The Deployed sheet is read ONCE and indexed, rather than per row — a list of
 * 20 containers would otherwise mean 20 reads of the same data.
 */
export async function attachStageTat(result, stage) {
  const stageNum = Number(stage);
  const budget = SLA_MS[stageNum];
  if (!budget || !result?.data?.length) return result;

  if (stageNum === OL_STAGE2_INTERNAL || stageNum === OL_STAGE3_INTERNAL) {
    return _attachTransportGateInTat(result, stageNum, budget);
  }

  const prevNum = _prevActiveStage(stageNum);
  const prevInfo = prevNum ? OL_STAGE_INFO[prevNum] : null;

  /* The off-lease entry stamp, ALWAYS built — not only for Stage 1.
     It is the fallback whenever the previous stage carries no timestamp, which
     is the normal case for Stage 3: those containers were released by the FMS
     delivery rule, so Stage 2's status column was never written and there is
     no completion time to start the clock from. Without this the TAT column
     rendered a dash on every row. */
  let entryByContainer = new Map();
  {
    const { headers: dh, rows: dr } = await getSheetDataFromMongo(SHEETS.DEPLOYED);
    const updCol = _findOlColumnMulti(dh, ['update']);
    const stsCol = _findOlColumnMulti(dh, ['status']);
    const cliCol = _findOlColumnMulti(dh, ['customer name', 'client name']);
    // Per container AND client (2026-12-28) — see olEntryStamp.service.js.
    entryByContainer = buildEntryStampMap(dr, { updCol, stsCol, clientCol: cliCol >= 0 ? cliCol : 1 });
  }

  const { rows } = await getSheetDataFromMongo(OL_SHEET);

  /* Gate In's own status column is virtually never written — it is released
     by the Stage 3 form's "Inward (Gate-In)" signal, not a status-column
     submission (see OL_STAGE2_INTERNAL's bypass comments in getOffLeaseData).
     A stage whose immediate predecessor IS Gate In needs that real signal
     instead of falling straight back to the off-lease entry date, weeks
     earlier: Inspection (stage 4, prevNum always 7), and Billing (stage 5)
     whenever Inspection itself was skipped via repair-not-required — a row
     can only reach Stage 5's own queue with a blank Inspection column by
     having been bypassed, since a still-pending Inspection wouldn't be here
     yet. BUG FOUND 2026-09-03 via MYRU4513729: Gate In was actually filled
     02-Sep, but Stage 4's TAT read "Started 25-Aug" — its off-lease entry
     date — because Gate In's own status column was blank and the old
     fallback chain had nowhere better to go. */
  const needsGateInFallback = prevNum === OL_STAGE3_INTERNAL || stageNum === 5;
  const gateFormIndex = needsGateInFallback ? getGateFormIndexSync() : null;

  for (const item of result.data) {
    const row = rows[item._rowNum - 2] || [];
    const entry = pickEntryStamp(entryByContainer, item.row?.[0], row[5]) || '';
    /* Previous stage's completion, falling back to Gate In's own real
       completion signal (when applicable) and then the off-lease entry stamp
       when neither is available. */
    let startRaw = (prevInfo ? safeStr(row[prevInfo.statusCol - 2]).trim() : '') || '';
    if (!startRaw && needsGateInFallback) {
      // Deployed Date as the cycle boundary — see pickGateFormForClient's
      // own doc comment (BUG FOUND AND FIXED 2026-11-05, MOAU0749105).
      const rowDeployedAtMs = (() => { const d = parseDate(row[7]); return d ? d.getTime() : null; })();
      const gfRow = pickGateFormForClient(gateFormIndex.get(_containerKey(row[0])) || [], row[5], rowDeployedAtMs);
      if (isGatedIn(gfRow) && gfRow?.timestamp) startRaw = gfRow.timestamp;
    }
    startRaw = startRaw || entry;

    const start = parseStamp(startRaw);
    if (!start) { item.tat = null; continue; }

    const elapsed = Date.now() - start.getTime();
    item.tat = {
      startedAt: startRaw,
      budget: budgetLabel(budget),
      elapsed: humanize(elapsed),
      elapsedMs: elapsed,
      delayed: elapsed > budget,
      overdueBy: elapsed > budget ? humanize(elapsed - budget) : ''
    };
  }
  result.tatBudget = budgetLabel(budget);
  return result;
}

export async function getOffLeaseStageDetail(containerNo, stage, user, knownRow) {
  try {
    /* Served from the Mongo mirror, like the stage lists. It previously read
       live Sheets on every form open, which made the form slow and — once
       the per-minute read quota was exhausted — silently returned an empty
       record, so every field rendered as a dash. saveOffLeaseStage still
       reads live Sheets, because its row numbers DO target writes.

       BUG FOUND AND FIXED 2026-08-27: this comment already claimed the
       Mongo-mirror switch above, but the line below still called the LIVE
       getSheetData — never actually updated when the rest of the file's
       Mongo-first pass happened 2026-08-26. Genuinely switched now.

       BUG FOUND AND FIXED 2026-08-31: this being read-only does NOT make
       first-match-by-container safe — Container No is not unique (see
       _resolveOlRow's doc comment; TRIU6681671 confirmed live with two
       different lease rows), so opening a specific list row's "Open" could
       silently pre-fill a DIFFERENT lease's data for the same container.
       knownRow (item._rowNum from whichever list the caller opened this
       from) is now required to land on the exact row that was clicked. */
    const { headers, rows } = await getSheetDataFromMongo(OL_SHEET);
    const rn = _resolveOlRow(rows, containerNo, knownRow);
    if (rn === -1) throw new AppError(`Not found: ${safeStr(containerNo)}`);
    const info = OL_STAGE_INFO[stage];
    if (!info) throw new AppError(`No such stage: ${safeStr(stage)}`);

    const row = rows[rn - 2] || [];

    // Same "not found" message a missing row gets — a scoped caller must not
    // be able to tell "doesn't exist" from "exists but isn't yours" apart.
    const gate = await _offLeaseAccessGate(user);
    if (gate && !gate(safeStr(row[5]))) throw new AppError(`Not found: ${safeStr(containerNo)}`);

    const result = {};

    const baseCols = { 0: 'Container No', 1: 'Lease ID', 2: 'Size', 3: 'Type', 4: 'Client Code', 5: 'Client Name', 6: 'Location', 7: 'Deployed Date', 8: 'Valid Upto' };
    for (const b of Object.keys(baseCols)) result[`col_${b}`] = fmtCell(row[Number(b)]);

    for (let c = info.startCol; c <= info.endCol; c++) result[`col_${c}`] = fmtCell(row[c]);

    /* Return Transportation PO Required/PO/Amount (col_319/317/318) — Stage
       1's own form, outside its own startCol..endCol range (10-17), so needs
       this explicit read, same reasoning as every other *_EXTRA_COLS stage
       here. See OL_RETURN_PO_COLS's own doc comment for this field's history
       (briefly lived on Stage 10/"Stage 3", which is gone entirely now). */
    if (Number(stage) === 1) {
      const [poUpload, poAmount, poRequired] = OL_RETURN_PO_COLS;
      result[`col_${poUpload}`] = safeStr(row[poUpload]);
      result[`col_${poAmount}`] = fmtNumCell(row[poAmount]);
      result[`col_${poRequired}`] = safeStr(row[poRequired]);
      // safeStr, not fmtCell — a Drive URL, same reasoning as every other
      // upload field in this file.
      result[`col_${OL_CONTAINER_PHOTOS_COL}`] = safeStr(row[OL_CONTAINER_PHOTOS_COL]);
      // Final Billing Remark (col_352) — plain text, same reasoning as the
      // other Stage 1 *_EXTRA_COLS fields above.
      result[`col_${OL_FINAL_BILLING_REMARK_COL}`] = safeStr(row[OL_FINAL_BILLING_REMARK_COL]);
      // SD Amount (col_353) — a number, same reasoning/fmtNumCell as Return
      // Transportation PO Amount (col_318) just above.
      result[`col_${OL_SD_AMOUNT_COL}`] = fmtNumCell(row[OL_SD_AMOUNT_COL]);

      /* "Sent back from Stage 1A" banner — explicit request 2026-10-01. See
         saveOffLeaseSendBackFromApproval's doc comment: Send Back writes
         'Sent Back' into the Intimation Approval Status column (a new VALUE
         there, not a new column), cleared back to blank once Stage 1 is
         resubmitted (saveOffLeaseStage's stage-1 branch) — so this is only
         ever true for a send-back that hasn't been addressed yet. */
      const apStatusCol = _findOlColumnMulti(headers, ['intimation approval status', 'intimation appt status', 'approval status']);
      const apTimestampCol = _findOlColumnMulti(headers, ['intimation approval timestamp', 'intimation appt timestamp']);
      const apUserCol = _findOlColumnMulti(headers, ['intimation approval user', 'intimation appt user']);
      const apRemarkCol = _findOlColumnMulti(headers, ['intimation approval remark', 'intimation appt remark', 'approval remark']);
      const apStatus = apStatusCol >= 0 ? safeStr(row[apStatusCol]).trim() : '';
      if (apStatus.toLowerCase() === 'sent back') {
        result._sentBackFrom1A = {
          active: true,
          remark: apRemarkCol >= 0 ? safeStr(row[apRemarkCol]) : '',
          timestamp: apTimestampCol >= 0 ? safeStr(row[apTimestampCol]) : '',
          by: apUserCol >= 0 ? safeStr(row[apUserCol]) : ''
        };
      }

      /* A send-back note is stored in Stage 1's own Remark cell (col 14), so
         reopening the form used to drop it into the Remark box as if the
         user had typed it (explicit report 2026-12-30: "send back ka remark
         stage ke remarks mai kyu dikh raha hai"). While the record is sitting
         sent back (Stage 1 undone + col 14 non-empty — the same signal the
         queues use), hand the note over separately, with who/when from the
         Move History log, and leave the Remark box empty. Nothing is erased:
         the cell is untouched until Stage 1 is saved again, and the history
         entry keeps the note for good. */
      const sentBackNoteText = safeStr(row[14]).trim();
      if (sentBackNoteText && safeStr(row[OL_STAGE_INFO[1].statusCol]).trim() === '') {
        let latest = null;
        try {
          latest = (await getMoveHistory(safeStr(row[0]), safeStr(row[1]))).find((h) => safeStr(h.event).trim() === 'SENT_BACK') || null;
        } catch (e) { latest = null; }
        result._sentBackNote = { note: sentBackNoteText, at: latest?.timestamp || '', by: latest?.by || '', reason: latest?.reason || '' };
        result.col_14 = '';
      }
    }

    if (Number(stage) === 3) for (const eci of OL_STAGE3_EXTRA_COLS) result[`col_${eci}`] = safeStr(row[eci]);
    /* Stage 4's "Email ID" is filled from the client email typed at off-lease
       (request 2027-01-01: "emails fetch ho jaye inspection form mai"), so
       nobody re-types it. Only while the stage is still open and the field is
       blank or a placeholder ("na"); an address someone already saved stays. */
    if (Number(stage) === 3 && safeStr(row[OL_STAGE_INFO[3].statusCol]).trim() === '') {
      const cur = safeStr(result[`col_${OL_STAGE3_EMAIL_COL}`]).trim();
      const fromClient = parseClientEmails(row[OL_CLIENT_EMAIL_COL]).join(', ');
      if (fromClient && (!cur || /^(n\/?a|na|-)$/i.test(cur))) result[`col_${OL_STAGE3_EMAIL_COL}`] = fromClient;
    }
    if (Number(stage) === 4) for (const eci of OL_STAGE4_EXTRA_COLS) result[`col_${eci}`] = safeStr(row[eci]);

    /* Stage 7 (Payment Status)'s own VR status (col_348) and UTR Number
       (col_351) — outside this stage's own startCol..endCol range (100-106),
       same reasoning as every other *_EXTRA_COLS stage here. See
       OL_VR_STATUS_COL's own doc comment. col_351 (UTR Number) is also a
       real STAGE_FIELDS[8] field, so this is what lets the form pre-fill it
       once already submitted, same as any other stage field. */
    if (Number(stage) === 8) {
      result[`col_${OL_VR_STATUS_COL}`] = safeStr(row[OL_VR_STATUS_COL]);
      result[`col_${OL_VR_TIMESTAMP_COL}`] = fmtCell(row[OL_VR_TIMESTAMP_COL]);
      result[`col_${OL_VR_USER_COL}`] = safeStr(row[OL_VR_USER_COL]);
      result[`col_${OL_UTR_NUMBER_COL}`] = safeStr(row[OL_UTR_NUMBER_COL]);
      result[`col_${OL_VR_NUMBER_COL}`] = safeStr(row[OL_VR_NUMBER_COL]);
      /* Accounts' own "A/C FMS" workbook, explicit request 2026-11-19 —
       * see acFmsVoucher.service.js's own doc comment for the full match
       * logic. Best-effort (never throws); null means Accounts hasn't
       * recorded a voucher there yet for this container, same "say what's
       * known, no more" shape every other external-sheet fetch in this app
       * uses. Exposed regardless of whether VR is already Completed here —
       * StageDetailModal.jsx uses it both to auto-fill the Mark Voucher
       * Raised action AND to show the matching UTR once raised. */
      try {
        result._acFmsVoucher = await getAcFmsVoucherForContainer(containerNo);
      } catch (e) {
        result._acFmsVoucher = null;
      }
    }

    /* Explicit request 2026-09-29: Stage 3's (Inspection Checklist) own
       "Container Received Date" (col_24) is the same real-world event
       STAGE-10 Site Delivery already records as "Vehicle Reached at Site
       Date" — auto-fetch it instead of asking the inspector to look it up
       and type it by hand. Only when col_24 is still blank: this never
       overwrites a value someone already entered, and it is only a
       convenience pre-fill on the read side — nothing is written to the
       sheet until the inspector actually submits the form, same as every
       other auto-populated suggestion in this file. Best-effort: no
       STAGE-10 match yet, or the lookup itself fails, just leaves the field
       blank exactly as before this existed. No cycle-start bound, same
       explicit, twice-confirmed decision as getContainerDetail's own
       identical getFmsForContainer call (see that controller's doc comment). */
    if (Number(stage) === 3 && !safeStr(result.col_24).trim()) {
      try {
        const fms = await getFmsForContainer(containerNo, safeStr(row[5]));
        const vehicleReached = fms?.delivery?.fields?.find(
          ([h]) => String(h || '').trim().toLowerCase() === 'vehicle reached at site date'
        );
        // NOT fmtCell — that renders "DD-MM-YYYY" (fine for display, but
        // this is a type:'date' field, and <input type="date"> only accepts
        // "YYYY-MM-DD"; anything else is silently rejected and shows blank,
        // exactly the bug this auto-fetch exists to fix.
        const d = vehicleReached ? parseDate(vehicleReached[1]) : null;
        if (d) {
          result.col_24 = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        }
      } catch (e) { /* best-effort — form still opens with a blank field */ }
    }

    /* Billing Reconciliation's Cost Reference card: the checklist's own
       itemised Estimate Value total, computed here because only this
       function has the raw row (Billing's own column range, 29..44, never
       reaches the checklist's columns at 136-239). null when no fault point
       has a numeric estimate — the controller falls back to the Gate-In
       form's free-text figure only in that case (see _olInspectionEstimateTotal). */
    if (Number(stage) === 5) {
      // Formatted per its OWN type, not a blanket fmtCell — fmtCell's
      // parseDate() happily "parses" a bare number or a numeric-looking
      // string ("4321" -> "01-01-4321"), which is exactly the bug fmtNumCell
      // exists to avoid for money/quantity cells (see that function's doc
      // comment). Only the 3 genuine date fields get fmtCell; the rest are
      // read as plain text/number to match stageFields.js's own field types.
      const [rentalsBilled, outstanding, dateBilledTill, repairCharges, transportBilled,
        adjustDeposit, depositAmount, lastBillingDate, accruedRental, accruedRentalDate,
        reconcileCycle, remark] = OL_STAGE5_EXTRA_COLS;
      result[`col_${rentalsBilled}`] = safeStr(row[rentalsBilled]);
      result[`col_${outstanding}`] = fmtNumCell(row[outstanding]);
      result[`col_${dateBilledTill}`] = fmtCell(row[dateBilledTill]);
      result[`col_${repairCharges}`] = safeStr(row[repairCharges]);
      result[`col_${transportBilled}`] = safeStr(row[transportBilled]);
      result[`col_${adjustDeposit}`] = safeStr(row[adjustDeposit]);
      result[`col_${depositAmount}`] = fmtNumCell(row[depositAmount]);
      result[`col_${lastBillingDate}`] = fmtCell(row[lastBillingDate]);
      result[`col_${accruedRental}`] = fmtNumCell(row[accruedRental]);
      result[`col_${accruedRentalDate}`] = fmtCell(row[accruedRentalDate]);
      result[`col_${reconcileCycle}`] = safeStr(row[reconcileCycle]);
      result[`col_${remark}`] = safeStr(row[remark]);
      // Drive URL, safeStr not fmtCell — see OL_BILLING_LEDGER_COL's own doc comment.
      result[`col_${OL_BILLING_LEDGER_COL}`] = safeStr(row[OL_BILLING_LEDGER_COL]);
      result[`col_${OL_FINAL_PAYABLE_AMOUNT_COL}`] = fmtNumCell(row[OL_FINAL_PAYABLE_AMOUNT_COL]);
      result[`col_${OL_STAGE5_SD_REFUND_AMOUNT_COL}`] = fmtNumCell(row[OL_STAGE5_SD_REFUND_AMOUNT_COL]);
      // Drive URL, safeStr not fmtCell — same reasoning as OL_BILLING_LEDGER_COL above.
      result[`col_${OL_STAGE5_SD_REFUND_FILE_COL}`] = safeStr(row[OL_STAGE5_SD_REFUND_FILE_COL]);

      /* Stage 4.5's own Final Confirmation table, read-only reference —
         explicit follow-up 2026-12-04 ("idhar hai na same stge 4.5 ka table
         dikhe ... par stage 4.5 rahega na woh fetch hona chahiye"): Billing
         Reconciliation wants to SEE the same cost table Stage 4.5 tracks
         (and edit its PI/Tax Invoice upload from here too — see
         FinalConfirmationTableEditor.jsx on the frontend), without this
         becoming a second source of truth — both surfaces save through the
         exact same saveOffLeaseFinalConfirmationTable(Fast). */
      result._finalConfirmationTable = _readFinalConfirmationTableForRow(row);
      result._finalConfirmationStatus = safeStr(row[OL_FINAL_CONFIRMATION_STATUS_COL]).trim();

      result._inspectionEstimateTotal = _olInspectionEstimateTotal(row);

      /* Technician labour (hours/rate/cost), outside Stage 5's own
       * startCol..endCol range (29-44) — explicit follow-up 2026-11-13
       * ("yah table bhi show karega", pointing at the Cost Reference card's
       * single-figure total and asking for the FULL itemised breakdown
       * table, same "Repair Estimate Summary" shape the Off-Lease Lookup
       * report already builds via lookupModel.js's buildEstimateTotals).
       * Same shape that function reads (`stage3.technician`) and the one
       * getOffLeaseContainerDetail already exposes at line ~6221 below for
       * its own report view — reused here so CostReferencePanel.jsx can
       * build the identical table without a second backend shape to keep in
       * sync. */
      result._technician = {
        hours: fmtNumCell(row[OL_TECHNICIAN_HOURS_COL]),
        rate: OL_TECHNICIAN_RATE_PER_HOUR,
        cost: fmtNumCell(row[OL_TECHNICIAN_COST_COL])
      };

      /* Full Stage 4 Inspection Checklist + Machine Check, read-only, for
         Billing Reconciliation — explicit request 2026-09-18: the estimate
         total above wasn't enough, the reconciler wants to see every point.
         Same readPoints shape getOffLeaseContainerDetail's report view uses
         (safeStr for text so a remark/status is never reinterpreted as a
         date; fmtNumCell for the numeric estimate). Row-only — no bypassDone
         check here, since a container that skipped inspection just has every
         point blank and readPoints' own filter already drops those. */
      /* Akash's per-item amount (Stage 4A) alongside Sitaram's own per-item
         estimate (Stage 4) — explicit follow-up 2026-12-04 ("inspection mai
         stge 4 mai amount dala sitaram ne approval mai akash ka ne amount
         dala tho dono table dikhne chahiye ... sitaram amount and akash
         amount"): both must show side by side, not one replacing the other.
         Keyed by `item` text within its own section — same section labels
         _seedInspectionApprovalItems uses ('Inspection' for
         OL_INSPECTION_POINTS, 'Machine Check' for OL_MACHINE_POINTS) — so an
         identically-named item in the other section can never collide. */
      let approvalItemsForAkash = [];
      try { approvalItemsForAkash = JSON.parse(safeStr(row[OL_INSPECTION_APPROVAL_ITEMS_COL]) || '[]'); } catch (e) { approvalItemsForAkash = []; }
      const akashAmountFor = (section, item) => {
        const found = approvalItemsForAkash.find((it) => it.section === section && it.item === item);
        return found ? safeStr(found.akashAmount).trim() : '';
      };
      const readInspectionPoints = (defs, section) => defs.map((p) => ({
        n: p.n,
        item: p.item,
        status: safeStr(row[p.status]).trim(),
        estimate: fmtNumCell(row[p.estimate]),
        akashAmount: akashAmountFor(section, p.item),
        photo: safeStr(row[p.photo]).trim(),
        remark: safeStr(row[p.remark]).trim()
      })).filter((p) => p.status || p.estimate || p.akashAmount || p.photo || p.remark);
      const inspPoints = readInspectionPoints(OL_INSPECTION_POINTS, 'Inspection');
      result._inspectionPoints = inspPoints.length ? inspPoints : null;
      const machPoints = readInspectionPoints(OL_MACHINE_POINTS, 'Machine Check');
      result._machinePoints = machPoints.length ? machPoints : null;

      /* Stage 1's own intimation record (col_10-13), for reference while
         reconciling — Final Billing Date in particular is the figure Billing
         is meant to reconcile AGAINST, set back at intimation time and never
         re-surfaced on this form since. Stage 5's own column range (29..44)
         never reaches these, same reason the checklist data above needed its
         own explicit read. */
      result._stage1Data = {
        intimationDate: fmtCell(row[10]),
        offLeaseDate: fmtCell(row[11]),
        // safeStr, not fmtCell — this is a Drive URL (Email Notification
        // attachment), and fmtCell's parseDate() misreads digit-bearing
        // strings as dates (the exact bug OL_STAGE5_EXTRA_COLS's read hit).
        emailNotification: safeStr(row[12]),
        finalBillingDate: fmtCell(row[13])
      };
    }

    /* Stage 6 (FMS Closure, internal stage 8): both the read-only Stage 5
       (Billing Reconciliation) reference AND Stage 6's own payment-
       confirmation questions (OL_STAGE8_EXTRA_COLS) — added back together
       2026-09-17 per explicit request, after first shipping only the
       payment questions. _stage5Data mirrors every field on Stage 5's own
       form (stageFields.js); col_312/313/314 (Last Date Of Billing/Accrued
       Rental Amount/Date) stay excluded — removed from Stage 5's own form
       2026-09-16, so they're not "Stage 5 data" any more. Stage 6's column
       range (info.startCol..endCol, 100-106) never reaches Stage 5's
       (29-44/305-316) or the payment columns (326-329), so both need their
       own explicit read, same reasoning as Stage 5's own _stage1Data read
       just above.
       ALSO BUILT for stage 11 (SD Refunds, internal — display Stage 6) —
       explicit request 2026-10-30 ("stage 5 data filed dat shoe stage 6
       show"): the SD Refund reviewer needs the same Billing Reconciliation
       reference the Payment Status step already got, one stage earlier in
       the pipeline (OL_ACTIVE_STAGE_NUMS has 11 immediately after 5, before
       8) — OL_STAGE8_EXTRA_COLS' own read above stays stage-8-only, only
       _stage5Data is shared. */
    if (Number(stage) === 8 || Number(stage) === 11) {
      if (Number(stage) === 8) for (const eci of OL_STAGE8_EXTRA_COLS) result[`col_${eci}`] = safeStr(row[eci]);

      /* Stage 6 (SD Refunds) shows the same Stage 4.5 entry as Stage 5 does
         (explicit request 2026-12-31: "stage 6 mai dikho aur same entry"), so
         the SD Refund reviewer sees the same figures, PI and files. */
      if (Number(stage) === 11) {
        result._finalConfirmationTable = _readFinalConfirmationTableForRow(row);
        result._finalConfirmationStatus = safeStr(row[OL_FINAL_CONFIRMATION_STATUS_COL]).trim();
      }

      const [rentalsBilled, outstanding, dateBilledTill, repairCharges, transportBilled,
        adjustDeposit, depositAmount, , , , reconcileCycle, remark] = OL_STAGE5_EXTRA_COLS;
      result._stage5Data = {
        status: safeStr(row[OL_STAGE_INFO[5].statusCol]),
        rentalsBilledTillDate: safeStr(row[rentalsBilled]),
        outstandingAmount: fmtNumCell(row[outstanding]),
        dateBilledTill: fmtCell(row[dateBilledTill]),
        repairChargesBilled: safeStr(row[repairCharges]),
        transportCostBilled: safeStr(row[transportBilled]),
        adjustSecurityDeposit: safeStr(row[adjustDeposit]),
        securityDepositAmount: fmtNumCell(row[depositAmount]),
        reconcileEntireCycle: safeStr(row[reconcileCycle]),
        remark: safeStr(row[remark]),
        // Added same day as OL_BILLING_LEDGER_COL/OL_FINAL_PAYABLE_AMOUNT_COL.
        ledgerFileUrl: safeStr(row[OL_BILLING_LEDGER_COL]),
        finalPayableAmount: fmtNumCell(row[OL_FINAL_PAYABLE_AMOUNT_COL]),
        // The last two Stage 5 form fields (SD Refund Amount to Pay / SD Refund Document).
        sdRefundAmount: fmtNumCell(row[OL_STAGE5_SD_REFUND_AMOUNT_COL]),
        sdRefundFileUrl: safeStr(row[OL_STAGE5_SD_REFUND_FILE_COL])
      };
    }

    /* Stage 6 (SD Refunds, internal 11) SEND BACK history — request 2026-12-23.
       decideRefundSendBack logs one SENT_BACK move-history event per
       container (reason "SD Refund Send Back (hod|accounts|ceo)", remarks =
       the approver's note). All of them are listed (newest first); the banner
       is "active" only while Stage 6 is still waiting for the corrected bill
       (its status column blank again). */
    if (Number(stage) === 11) {
      try {
        const hist = (await getMoveHistory(containerNo, safeStr(row[1]))).filter((h) => safeStr(h.event).trim() === 'SENT_BACK' && /SD Refund Send Back/i.test(safeStr(h.reason)));
        const list = hist.map((h) => ({
          timestamp: h.timestamp, by: h.by, remarks: h.remarks,
          level: (/\((\w+)\)/.exec(safeStr(h.reason)) || [])[1] || ''
        }));
        result._sdSendBacks = list;
        if (list.length && safeStr(row[OL_STAGE_INFO[11].statusCol]).trim() === '') result._sentBackFromSd = { active: true, ...list[0] };
      } catch (e) { /* history unreadable — the form still opens */ }
    }

    /* REMOVED 2026-09-07 (leftover from before the 2026-09-04 change): this
       used to mark the row `_skipped` — hiding the real checklist behind a
       "Skipped — Repair Not Required" panel — whenever the Gate-In form
       said Repair Required = No. getOffLeaseData's own queue-membership
       logic was updated 2026-09-04 to stop dropping these containers from
       Stage 4's pending list specifically so they get a REAL inspection
       completed, not auto-skipped — but this read path was never updated to
       match, so opening one of those still-pending rows showed the old skip
       screen instead of the fillable form (confirmed live: HNKU6063239,
       50+ days "pending" with nothing actionable behind Open). The Gate-In
       form's own repair verdict is still a real, useful data point — it's
       just never again a reason to hide the checklist; Container Lookup's
       history display still shows it (see isRepairNotRequired's other
       callers). */

    /* Move To Stage / Send Back state — exposed for every stage (cheap, just
       a few more already-fetched columns) so the frontend can show what was
       recorded on Stage 2's own form when reopened, and — for whichever
       stage this row was actively jumped TO — offer Send Back there. */
    const jumpTargetInternal = _jumpTargetInternal(row);
    const moveReason = safeStr(row[OL_MOVE_REASON_COL]);
    /* A "Client to Client" jump may also be sent back from Billing even when
       it originally landed somewhere earlier (Gate In/Inspection) — explicit
       request 2026-09-24, confirmed live on SJKU4000104: its jump targeted
       Inspection, which was then completed normally and let it progress on
       its own all the way to Billing, where its real Transportation data
       (see _populateTransportationFromClientToClientLease) still needed
       fetching. Client Scope/Other are unaffected — they keep the original
       "only at the exact stage the jump landed" rule, since neither has a
       Billing-side re-fetch to offer. */
    const ctcSendBackFromBilling = moveReason === 'Client to Client' && Number(stage) === OL_BILLING_INTERNAL;
    result._move = {
      active: _isMovedOut(row),
      reason: moveReason,
      newClientName: safeStr(row[OL_MOVE_NEW_CLIENT_COL]),
      clientScope: safeStr(row[OL_MOVE_CLIENT_SCOPE_COL]),
      arrivalDate: safeStr(row[OL_MOVE_ARRIVAL_DATE_COL]),
      remarks: safeStr(row[OL_MOVE_REMARKS_COL]),
      commentType: safeStr(row[OL_MOVE_COMMENT_TYPE_COL]),
      date: safeStr(row[OL_MOVE_DATE_COL]),
      newOrderNo: safeStr(row[OL_MOVE_NEW_ORDER_NO_COL]),
      proofFileUrl: safeStr(row[OL_MOVE_PROOF_FILE_COL]),
      jumpTargetInternal,
      jumpTargetDisplay: jumpTargetInternal != null ? displayStageNum(jumpTargetInternal) : null,
      canSendBackHere: (jumpTargetInternal != null && jumpTargetInternal === Number(stage)) || ctcSendBackFromBilling
    };

    /* "Client to Client" pending-DO draft — explicit request 2026-09-24, see
       OL_CTC_PENDING_*_COL's own doc comment in olHeaders.generated.js.
       Exposed the same way _move is: cheap (already-fetched columns), shown
       on Stage 2 so the submitter can see what they entered while waiting on
       checkPendingClientToClientMoves to confirm it. `active` is
       specifically "drafted but not yet finalized" — once
       checkPendingClientToClientMoves finds a STAGE-8 match it fills the
       REAL OL_MOVE_* columns too, which flips _move.active true and makes
       this row disappear from Transportation's own pending queue, so a row
       is never "active" in both objects at once. */
    const ctcPendingDo = safeStr(row[OL_CTC_PENDING_DO_COL]);
    result._ctcPending = {
      active: !result._move.active && ctcPendingDo.trim() !== '',
      doNumber: ctcPendingDo,
      newClientName: safeStr(row[OL_CTC_PENDING_NEW_CLIENT_COL]),
      remarks: safeStr(row[OL_CTC_PENDING_REMARKS_COL]),
      date: safeStr(row[OL_CTC_PENDING_DATE_COL]),
      jumpTargetDisplay: (() => {
        const t = parseInt(safeStr(row[OL_CTC_PENDING_TARGET_COL]), 10);
        return OL_JUMP_TARGET_INTERNALS.includes(t) ? displayStageNum(t) : null;
      })()
    };

    /* Hold state — only ever meaningful on Stage 1 itself, but cheap
       (already-fetched columns) and harmless to include everywhere, same
       reasoning as _move above. */
    result._hold = {
      active: _isOnHold(row),
      timestamp: safeStr(row[OL_HOLD_TIMESTAMP_COL]),
      by: safeStr(row[OL_HOLD_BY_COL]),
      remarks: safeStr(row[OL_HOLD_REMARKS_COL])
    };

    return result;
  } catch (e) {
    /* Rethrow rather than returning {}. Swallowing this turned a transient
       quota error into a form full of dashes with no indication anything had
       failed — the caller now sees a real error and can retry. */
    console.error('[OL-DETAIL] ERROR:', e?.message || e);
    throw e instanceof AppError ? e : new AppError(`Could not load ${safeStr(containerNo)}: ${e?.message || e}`);
  }
}

/**
 * Order No / Agreement PDF / PO PDF / Transportation One Way & Return Way —
 * split out from getOffLeaseStageDetail 2026-10-01. These 3 cross-sheet
 * lookups (SHEETS.DEPLOYED, STAGE-9, SHEETS.STAGE1_ORDER_FORM — each reading
 * a few hundred to ~900 rows) made every stage-detail modal open noticeably
 * slower once added there directly (explicit report: "fetching...is taking
 * a lot of loading to bring the form"). Fetched separately now so the modal
 * opens immediately with the fast base fields, and the caller fills these in
 * afterward once this resolves — same pattern this file already uses for
 * billingDetail/kamLookup on the frontend (StageDetailModal.jsx).
 *
 * Re-resolves the row itself (not handed the caller's), so this is a
 * self-contained, independently-callable lookup with its own access gate —
 * not a trusted extension of a row the caller already fetched.
 */
/**
 * Agreement PDF / PO PDF / Email ID — the fast half of card enrichment,
 * explicit request 2026-10-03 (Pending Approval's own detail view: "pls show
 * agreement pdf and Po pdf", then "same this" for Off-Lease Stage 1's own
 * modal). Split out of getOffLeaseCardEnrichment below rather than reusing it
 * directly: that function ALSO resolves Order No (STAGE-9, with a multi-sheet
 * Operation/New Lease fallback scan when STAGE-9 has no match yet) and the
 * Transportation One Way/Return Way columns (which need Order No first) in
 * the SAME response — all Mongo-backed, but the fallback scan over several
 * thousand-row sheets can still take up to a minute end-to-end, and bundling
 * every field into one response meant these three sat waiting on that slow
 * one too (confirmed live: all showed loading for ~a minute on a container
 * with no STAGE-9 record yet, on both the approval screen and Stage 1's own
 * modal). This does only the single Deployed-sheet lookup these three fields
 * actually need — same _deployedRawValues (Mongo mirror, 30s cache) and
 * _resolveRenewalColumns every other Agreement/PO PDF reader in this app
 * already uses — so it stays fast regardless of the other lookup's cost. No
 * OL_SHEET row resolution or access gate here: every caller (Pending
 * Approval's detail view, StageDetailModal.jsx) only ever passes a
 * containerNo that already came from an access-gated list/fetch.
 */
export async function getOffLeaseAgreementPoPdf(containerNo) {
  try {
    const { values } = await _deployedRawValues();
    const { agrCol, poPdfCol } = _resolveRenewalColumns(values[0] || []);
    const want = normKey(containerNo);
    const dRow = values.slice(1).find((r) => splitContainers(r[0]).some((p) => normKey(p) === want));
    return {
      agreementUrl: dRow ? safeStr(dRow[agrCol]) : '',
      poPdfUrl: dRow ? safeStr(dRow[poPdfCol]) : '',
      // Same field getOffLeaseCardEnrichment resolves as deployedEmailId —
      // see that function's own doc comment for why this is more reliable
      // than OL_SHEET's "Stage 1 User" for "who created this request".
      deployedEmailId: dRow ? safeStr(dRow[DEPLOYED_EMAIL_ID_COL]) : ''
    };
  } catch (e) {
    return { agreementUrl: '', poPdfUrl: '', deployedEmailId: '' };
  }
}

/* ── Gate-Out photos, Stage 1 / Stage 1A ──────────────────────────────────
 *
 * Explicit request 2026-12-07 ("pls add the only show gate out photo pdf
 * fetch ... all photo show gate out, stage 1 and stage 1A form mai dikhega
 * bas"), with the depot form's own response row for CRIU4025261 as the
 * reference: Status "Outward (Gate-Out)", 26-02-2026, ASTEC LIFESCINCE LTD.
 *
 * Nothing is read live here — stage3Form.service.js serves this out of the
 * cache/disk copy its own 5-minute refresh job maintains (see
 * getGateOutFormForContainer), so opening a Stage 1 form costs no Sheets
 * quota. Gate-IN is deliberately not included: the ask was gate-out only.
 */

/** The nine photo questions the depot's Gate Entry Google Form asks, in the
 *  form's own order, keyed to stage3Form.service.js's `photos` object. */
const GATE_OUT_PHOTO_FIELDS = [
  ['left', 'Left Side'],
  ['right', 'Right Side'],
  ['back', 'Back View'],
  ['insideFront', 'Inside – Front'],
  ['insideRear', 'Inside – Rear'],
  ['roof', 'Roof'],
  ['floor', 'Floor'],
  ['doorLock', 'Door Lock'],
  ['closeup', 'Container Number (Close-up)']
];

/** This row's own client, used to pick the right Gate-Out movement when a
 *  container number has been reused across clients (see
 *  pickGateFormForClient). Degrades to '' rather than throwing: an ambiguous
 *  or missing Off-Lease row must not take down a read-only photo panel, and
 *  '' simply falls back to the latest Gate-Out for that container. */
async function _gateOutClientName(containerNo, knownRow) {
  try {
    const { rows } = await getSheetDataFromMongo(OL_SHEET);
    const rn = _resolveOlRow(rows, containerNo, knownRow);
    return rn === -1 ? '' : safeStr((rows[rn - 2] || [])[5]);
  } catch (e) {
    return '';
  }
}

/** Gate-Out metadata + the list of photos for one container.
 *
 *  Each photo carries BOTH its Drive fileId and the form's original Drive
 *  URL. The fileId is what the frontend renders inline, by fetching the bytes
 *  through getOffLeaseGateOutFile below on its own authenticated API client
 *  — a drive.google.com <img src> cannot work, the browser has no Drive
 *  session for these files.
 *
 *  The URL is the fallback, and right now it is doing real work: VERIFIED
 *  2026-12-07 against CRIU4025261's own nine photos, the service account
 *  (lms-vishal@nikunj-1687684581951.iam.gserviceaccount.com) gets Drive 404
 *  "File not found" for every one of them — Google Form uploads land in the
 *  FORM OWNER's Drive, and that folder has never been shared with this app.
 *  Until someone shares the form's "(File responses)" folder with the
 *  service account, inline thumbnails cannot render for anybody, so the
 *  panel falls back to a Drive link that opens under the VIEWER's own Google
 *  account — which does have access. Same class of problem, and same
 *  one-line admin fix, as the STAGE-8/9/10 workbook 403 resolved 2026-08-27.
 */
export async function getOffLeaseGateOutPhotos(containerNo, knownRow) {
  const clientName = await _gateOutClientName(containerNo, knownRow);
  const gf = getGateOutFormForContainer(containerNo, clientName);
  if (!gf) return { found: false, photos: [] };

  const photos = GATE_OUT_PHOTO_FIELDS
    .map(([key, label]) => {
      const url = safeStr(gf.photos?.[key]).trim();
      return { key, label, url, fileId: extractFileId(url) };
    })
    .filter((p) => p.fileId);

  const mergedPdf = safeStr(gf.photos?.mergedPdf).trim();

  return {
    found: true,
    date: gf.date,
    customer: gf.customer,
    location: gf.location,
    transporterName: gf.transporterName,
    vehicleNumber: gf.vehicleNumber,
    remarks: gf.remarks,
    mergedPdfUrl: mergedPdf,
    mergedPdfFileId: extractFileId(mergedPdf) || '',
    photos
  };
}

/** Raw bytes of ONE file belonging to this container's Gate-Out record.
 *
 *  The fileId is checked against that record's own photo/PDF ids before
 *  anything is fetched. Without that check this route would be a general
 *  "read any Drive file the service account can see" endpoint for every
 *  logged-in employee, which is a far wider grant than "show me this
 *  container's gate-out photos". */
export async function getOffLeaseGateOutFile(containerNo, knownRow, fileId) {
  const meta = await getOffLeaseGateOutPhotos(containerNo, knownRow);
  const allowed = new Set(meta.photos.map((p) => p.fileId));
  if (meta.mergedPdfFileId) allowed.add(meta.mergedPdfFileId);
  if (!fileId || !allowed.has(fileId)) {
    throw new AppError(`That file is not part of ${safeStr(containerNo)}'s Gate-Out record.`, 404);
  }
  const buffer = await downloadFromDrive(fileId);
  if (!buffer) throw new AppError('That file could not be read from Drive — it may have been moved or deleted.', 502);
  return buffer;
}

export async function getOffLeaseCardEnrichment(containerNo, user, knownRow) {
  const { rows } = await getSheetDataFromMongo(OL_SHEET);
  const rn = _resolveOlRow(rows, containerNo, knownRow);
  if (rn === -1) throw new AppError(`Not found: ${safeStr(containerNo)}`);
  const row = rows[rn - 2] || [];

  const gate = await _offLeaseAccessGate(user);
  if (gate && !gate(safeStr(row[5]))) throw new AppError(`Not found: ${safeStr(containerNo)}`);

  const result = {};

  /* Agreement/PO PDF — explicit request 2026-10-01 ("show agreement pdf
     and po pdf offlease"). These live on SHEETS.DEPLOYED, not OL_SHEET
     (this sheet has no such columns), resolved by header text via the
     same _resolveRenewalColumns the Lease Expiry / Renew & Document pages
     already use for this exact sheet — see its own doc comment.
     Best-effort: the card must still show the rest even if this fails, or
     if the container already left the Deployed sheet. */
  try {
    const { values } = await _deployedRawValues();
    const { agrCol, poPdfCol } = _resolveRenewalColumns(values[0] || []);
    const want = normKey(containerNo);
    const dRow = values.slice(1).find((r) => splitContainers(r[0]).some((p) => normKey(p) === want));
    result.agreementUrl = dRow ? safeStr(dRow[agrCol]) : '';
    result.poPdfUrl = dRow ? safeStr(dRow[poPdfCol]) : '';
    // Explicit request 2026-10-01 ("this email fetch the stage 1") — the
    // Deployed sheet's own Email ID column (49, see expiry.service.js's
    // DEPLOYED_EMAIL_ID_COL), captured at the moment this container was
    // actually marked Off-Lease/Renewed from Lease Expiry. More reliable
    // than OL_SHEET's own "Stage 1 User" (only set once Stage 1's FORM is
    // submitted, a separate later step) for "who created this request".
    // Same dRow already resolved above, no extra lookup.
    result.deployedEmailId = dRow ? safeStr(dRow[DEPLOYED_EMAIL_ID_COL]) : '';
  } catch (e) {
    result.agreementUrl = '';
    result.poPdfUrl = '';
    result.deployedEmailId = '';
  }

  /* Order No — explicit request 2026-10-01 ("show order no offlease").
     OL_SHEET has no Order No column either.
     SOURCE, decided explicitly 2026-10-01 after a direct conflict was found
     live (CRIU4025493: New Lease/Off-Lease's own lookup resolved "OR443",
     but the external FMS dispatch sheet (STAGE-9) carries this exact
     container's REAL transportation order, "OR496") — user chose the FMS
     sheet over the lease-level one. Primary: _lookupStage9OrderNos (STAGE-9,
     matched directly by Container Number — the actual dispatch/transport
     order this container moved under). Falls back to the old lease-level
     _findLeaseInfoForContainer (New Lease / Operation sheet) only when
     STAGE-9 has no record at all for this container, so a container not yet
     in FMS still shows SOMETHING rather than nothing. A container can
     legitimately carry more than one order across different shipments
     (confirmed live: CRIU4025493 has both OR443 and OR496 in STAGE-9 itself)
     — every distinct one found is kept and joined, not just the first.
     Kept outside the try below so the Transportation lookup (which needs
     these same order numbers) still runs even if it itself fails. */
  let leaseOrders = [];
  try {
    leaseOrders = await _lookupStage9OrderNos(containerNo, safeStr(row[5]));
    if (!leaseOrders.length) leaseOrders = (await _findLeaseInfoForContainer(normKey(containerNo))).orders;
    result.orderNos = leaseOrders.join(', ');
  } catch (e) {
    result.orderNos = '';
  }

  /* Explicit request 2026-10-01: "fetch order no wise stage 1 sheet...
     Transportation One Way, Transportation Return Way", widened the same day
     to every stage ("all stage fetch the transportation one way and retrun
     way") — these two columns describe the container's one shipment, not a
     per-stage fact. SHEETS.STAGE1_ORDER_FORM is the original sales
     order-intake form (~137 cols) these two columns live on, joined here by
     Order No (its "Order Received Number" column uses the same OR### numbering
     resolved above). Header-resolved, not hardcoded indices, same reasoning
     as every other cross-sheet lookup here. Best-effort/blank on no match. */
  try {
    const { headers: s1Headers, rows: s1Rows } = await getSheetDataFromMongo(SHEETS.STAGE1_ORDER_FORM);
    const orderRecvCol = s1Headers.findIndex((h) => /order received number/i.test(String(h || '')));
    const oneWayCol = s1Headers.findIndex((h) => /transportation one way/i.test(String(h || '')));
    const returnWayCol = s1Headers.findIndex((h) => /transportation return way/i.test(String(h || '')));
    const wantOrders = new Set(leaseOrders.map((o) => safeStr(o).trim().toUpperCase()));
    const s1Row = orderRecvCol >= 0 && wantOrders.size
      ? s1Rows.find((r) => wantOrders.has(safeStr(r[orderRecvCol]).trim().toUpperCase()))
      : null;
    result.transportOneWay = s1Row && oneWayCol >= 0 ? fmtNumCell(s1Row[oneWayCol]) : '';
    result.transportReturnWay = s1Row && returnWayCol >= 0 ? fmtNumCell(s1Row[returnWayCol]) : '';
  } catch (e) {
    result.transportOneWay = '';
    result.transportReturnWay = '';
  }

  return result;
}

/* =============================================
   AUTO LEASE ID — LEASE0028, LEASE0029, ...
============================================= */
function _formatLeaseId(n) {
  let s = String(n);
  while (s.length < OL_LEASE_ID_PAD) s = `0${s}`;
  return OL_LEASE_ID_PREFIX + s;
}

async function _peekNextLeaseIdNum() {
  let maxN = OL_LEASE_ID_START - 1;
  const col = await getRange(OL_SHEET, 'B2:B');
  for (const r of col) {
    const v = safeStr(r[0]).trim();
    if (!v) continue;
    // Matches "LEASE0055" AND "OF0062" — the counter has to see every
    // existing ID regardless of which prefix it was minted under, or it
    // would silently restart from OL_LEASE_ID_START the moment the prefix
    // switched and hand out an OF-number that collides with an old LEASE row.
    const m = v.match(/^\s*(?:lease|of)\s*[-_ ]?\s*0*(\d+)\s*$/i);
    if (!m) continue;
    const n = parseInt(m[1], 10);
    if (!isNaN(n) && n > maxN) maxN = n;
  }
  return maxN + 1;
}

/** Mongo-first Lease ID counter — explicit request 2026-12-04 ("alag abhi
 *  bhi koi phele sheet pe jta hai woh bhi mongo karo"): Stage 1 used to be
 *  the one save in this whole file that still hit live Sheets synchronously
 *  (via _peekNextLeaseIdNum, a live getRange call) and so was the one save
 *  that could still throw the raw "Google Sheets API rate limit" error
 *  straight at the user. This atomic Mongo counter removes that live Sheets
 *  dependency from the request path entirely — $inc is atomic across
 *  concurrent callers, same guarantee _peekNextLeaseIdNum gave by reading
 *  the live column fresh every time, with no risk of two submissions ever
 *  racing to the same number. Seeded once (see the one-off backfill this
 *  shipped with) from the live sheet's own max at the time; every
 *  allocation after that is Mongo-only. */
async function _allocateLeaseIdNumMongo(floor = 0) {
  /* `floor` (2026-12-28): the highest OF/LEASE number already present in the
     sheet mirror. An ID typed straight into the sheet by hand (it happens —
     see OL_LEASE_ID_PREFIX's note) can sit above the counter; without the
     floor the next allocation would collide with it. Pipeline-style update so
     the max-then-add stays ONE atomic step across concurrent callers. */
  const doc = await getCollection('counters').findOneAndUpdate(
    { _id: 'offLeaseLeaseId' },
    [{ $set: { seq: { $add: [{ $max: [{ $ifNull: ['$seq', 0] }, Number(floor) || 0] }, 1] } } }],
    { upsert: true, returnDocument: 'after' }
  );
  return doc.seq;
}

/** Highest OF/LEASE number in column B of already-read Off-Lease Tracking rows. */
function _leaseIdFloorFromRows(rows) {
  let maxN = 0;
  for (const r of rows || []) {
    const m = safeStr(r?.[1]).trim().match(/^\s*(?:lease|of)\s*[-_ ]?\s*0*(\d+)\s*$/i);
    if (m) maxN = Math.max(maxN, parseInt(m[1], 10) || 0);
  }
  return maxN;
}

export async function getNextLeaseId() {
  try {
    /* Mongo-only preview (2026-12-28) — shown when the Off-Lease Container
       form OPENS, so it must never touch live Sheets (quota). Read-only: the
       counter is NOT advanced here, only at submit, so opening and cancelling
       the form never burns a number. */
    const [counter, { rows }] = await Promise.all([
      getCollection('counters').findOne({ _id: 'offLeaseLeaseId' }),
      getSheetDataFromMongo(OL_SHEET)
    ]);
    const next = Math.max(Number(counter?.seq) || 0, _leaseIdFloorFromRows(rows), OL_LEASE_ID_START - 1) + 1;
    return _formatLeaseId(next);
  } catch (e) {
    console.error('[LEASE-ID] preview fail:', e?.message || e);
    return '';
  }
}

/* =============================================
   SAVE A STAGE
============================================= */
/**
 * Stage-level Remark/Remarks fields upgraded to the same rich-text editor the
 * off-lease dashboard's own comment thread already uses (offleaseRemarks.
 * service.js's RichTextEditor + sanitizeRemarkHtml) — col_14 (Stage 1),
 * col_118 (Stage 6/Transportation), col_316 (Stage 5/Billing Reconciliation),
 * col_125 (Stage 8/FMS Closure). Sanitized on the way in exactly like that
 * thread, since these are rendered back out as HTML too and a stored
 * <script>/onerror would otherwise execute in every viewer who opens this
 * stage. Gate In (internal 7) has no form fields at all today and Inspection
 * Checklist (internal 3) only has PER-ITEM remarks, not a stage-level one —
 * neither is in this set.
 */
const OL_RICHTEXT_COLS = new Set([14, 118, 316, 125]);
function _sanitizeRichTextPayload(payload) {
  for (const col of OL_RICHTEXT_COLS) {
    const key = `col_${col}`;
    if (Object.prototype.hasOwnProperty.call(payload, key) && payload[key] != null) {
      payload[key] = sanitizeRemarkHtml(payload[key]);
    }
  }
}

/**
 * Marks Stage 6 (SD Refunds, internal 11) "Submitted" for this container —
 * explicit request 2026-10-05 ("this is not sho stage 6 this pending sho
 * stage 6A stage"): a container with an SD Refund already raised, now
 * awaiting HOD/CEO, was staying listed as PENDING in Stage 6's own queue the
 * whole time (statusCol only ever went from blank to 'Completed'), so it sat
 * in both Stage 6's list AND Stage 6A/6B's at once — confusing, and unlike
 * every other stage->sub-stage handoff in this app (Stage 1 drops out of its
 * own queue the moment it moves to 1A). Called from refunds.service.js's
 * addRefundEntry right after a successful submission. Same best-effort,
 * match-every-currently-blank-row shape as markOffLeaseSdRefundApproved
 * below — a container can have more than one off-lease row for the same
 * number (TRIU6681671-style reuse), and this has no row reference from the
 * submit form to disambiguate with, only the container number text.
 */
export async function markOffLeaseSdRefundSubmitted(containerNo, offLeaseId) {
  const info = OL_STAGE_INFO[11];
  try {
    await withSheetLock(OL_SHEET, async () => {
      const { rows } = await getSheetData(OL_SHEET);
      const want = normKey(containerNo);
      const stamp = dmyTime(new Date());
      const updates = [];
      const mirrorOps = [];
      // BUG FOUND AND FIXED 2026-11-04 (explicit report, live on
      // TRIU6617353 — confirmed real data corruption: OF0048/Kirloskar's
      // own Stage 6 status column was wrongly written "Submitted" by
      // OF0090/Zenfold's refund submission). The original doc comment's
      // premise ("this has no row reference from the submit form to
      // disambiguate with") is now outdated — addRefundEntry's payload
      // already carries offLeaseId (RefundSubmitForm's lockedOffLeaseId).
      // When more than one row shares this container number, an exact
      // Lease ID match is now required; a single-row container still
      // matches on container number alone (nothing to disambiguate).
      const matchingRowCount = rows.filter((r) => normKey(r[0]) === want).length;
      const wantLease = offLeaseId ? normKey(offLeaseId) : '';
      rows.forEach((row, i) => {
        if (normKey(row[0]) !== want) return;
        if (wantLease && matchingRowCount > 1 && normKey(row[1]) !== wantLease) return;
        if (safeStr(row[info.statusCol]).trim() !== '') return; // already submitted or completed
        const rn = i + 2;
        updates.push(
          { range: `'${OL_SHEET}'!${colLetter(info.statusCol - 2)}${rn}`, values: [[stamp]] },
          { range: `'${OL_SHEET}'!${colLetter(info.statusCol - 1)}${rn}`, values: [['System (SD Refund Submitted)']] },
          { range: `'${OL_SHEET}'!${colLetter(info.statusCol)}${rn}`, values: [['Submitted']] }
        );
        mirrorOps.push({ key: `row_${i}`, patch: { [`row.${info.statusCol - 2}`]: stamp, [`row.${info.statusCol - 1}`]: 'System (SD Refund Submitted)', [`row.${info.statusCol}`]: 'Submitted' } });
      });
      if (!updates.length) return;
      await batchUpdateValues(updates);
      for (const op of mirrorOps) {
        await getCollection(OL_SHEET).updateOne({ key: op.key }, { $set: { ...op.patch, updatedAt: new Date() } }).catch((e) => {
          console.error('[OL-SD-REFUND] mirror patch failed (reconcile will correct):', e?.message || e);
        });
      }
      // BUG FOUND AND FIXED 2026-10-05: this patches the mirror collection
      // directly (not via patchMongoMirrorRow, which busts this on its own)
      // but never invalidated getSheetDataFromMongo's own 8s cache
      // (mongo_raw_v1:<sheet>) — a caller reading the Off-Lease list right
      // after this (e.g. the Stage 6/Stage 7 queues) could see the pre-write
      // snapshot for up to 8 more seconds despite the write having already
      // succeeded. Confirmed live while testing the Stage 6/6A/6B/7 handoff.
      cacheRemove(`mongo_raw_v1:${OL_SHEET}`);
    });
  } catch (e) {
    // Best-effort — a failure here must never fail the refund submission
    // that triggered it; worst case the container stays listed as pending
    // in Stage 6's own queue too until this is retried.
    console.error('[OL-SD-REFUND] Could not mark stage 11 submitted for', containerNo, ':', e?.message || e);
  }
}

/**
 * Marks Stage 6 (SD Refunds, internal 11) Completed for this container —
 * explicit request 2026-10-01. Called from refunds.service.js's
 * decideRefundApproval the moment a linked SD Refund entry's CEO stage is
 * approved; nothing in the UI writes this directly (see OL_STAGE_INFO[11]'s
 * own doc comment). Best-effort by design: a container can have more than one
 * off-lease row for the same number (TRIU6681671-style reuse — see
 * _resolveOlRow's doc comment), so this updates EVERY row currently at
 * 'Submitted' for this container rather than guessing which one the refund
 * belongs to; a refund approved against a container with no row sitting at
 * 'Submitted' is a no-op.
 *
 * Checks `!== 'Completed'` now, not `!== ''` — markOffLeaseSdRefundSubmitted
 * above already moved a normal row from blank to 'Submitted' long before
 * this ever runs, so a blank-only check would make this a permanent no-op.
 */
/**
 * Which Off-Lease Tracking rows still need their Stage 6 (SD Refunds) stamped
 * 'Completed' for this container. Returns row INDEXES into `rows`.
 *
 * Lease ID scoping fix (same as markOffLeaseSdRefundSubmitted): a container
 * number can have several rows (TRIU6681671-style reuse), so when one bill
 * names its lease and more than one row matches, only that lease's row counts.
 *
 * Pure, and shared by the Mongo-mirror fast path and the live write path of
 * markOffLeaseSdRefundApproved, so the two can never disagree about which
 * rows need healing.
 */
export function sdRefundRowsToComplete(rows, containerNo, offLeaseId, statusCol) {
  const want = normKey(containerNo);
  const wantLease = offLeaseId ? normKey(offLeaseId) : '';
  const matchingRowCount = rows.filter((r) => normKey(r[0]) === want).length;
  const out = [];
  rows.forEach((row, i) => {
    if (normKey(row[0]) !== want) return;
    if (wantLease && matchingRowCount > 1 && normKey(row[1]) !== wantLease) return;
    if (safeStr(row[statusCol]).trim() === 'Completed') return; // already done
    out.push(i);
  });
  return out;
}

export async function markOffLeaseSdRefundApproved(containerNo, note, offLeaseId, opts = {}) {
  const info = OL_STAGE_INFO[11];
  /* FAST PATH for the read-time self-heals (opts.fastCheck) — 2026-12-16.
   *
   * refunds.service.js calls this for every container of every fully-approved
   * bill on EVERY GET /api/refunds, i.e. every dashboard load and refresh. Each
   * call used to start with a live read of the whole Off-Lease Tracking sheet,
   * only to find - nearly always - that Stage 6 is already 'Completed' and
   * return. Measured on the VPS: 1,406 live reads of that one sheet in ten
   * minutes, in bursts of up to 325 a minute against Google's limit of 60.
   * That burst is what kept tripping the quota lock, which in turn delayed
   * every Mongo -> Sheets write and every Sheets -> Mongo refresh.
   *
   * So ask the Mongo mirror first. If nothing needs healing - the steady state
   * - return without touching Google. Only a row the mirror says is not yet
   * Completed goes on to the live read below, which still re-verifies before
   * it writes. A mirror up to a few minutes stale can therefore only cause the
   * same live read that used to happen every time, never a wrong write.
   *
   * Opt-in, so the approval path (decideRefundApproval) keeps its original
   * behaviour: a one-off write must look at live data. If the mirror cannot
   * be read, fall through to the live path rather than skip a heal. */
  if (opts.fastCheck) {
    try {
      const { rows: mirrorRows } = await getSheetDataFromMongo(OL_SHEET);
      if (!sdRefundRowsToComplete(mirrorRows, containerNo, offLeaseId, info.statusCol).length) return;
    } catch (e) { /* mirror unreadable — use the live path */ }
  }
  try {
    await withSheetLock(OL_SHEET, async () => {
      const { rows } = await getSheetData(OL_SHEET);
      const stamp = dmyTime(new Date());
      const updates = [];
      const mirrorOps = [];
      const toComplete = new Set(sdRefundRowsToComplete(rows, containerNo, offLeaseId, info.statusCol));
      rows.forEach((row, i) => {
        if (!toComplete.has(i)) return;
        const rn = i + 2;
        updates.push(
          { range: `'${OL_SHEET}'!${colLetter(info.statusCol - 2)}${rn}`, values: [[stamp]] },
          { range: `'${OL_SHEET}'!${colLetter(info.statusCol - 1)}${rn}`, values: [[note || 'System (SD Refund Approved)']] },
          { range: `'${OL_SHEET}'!${colLetter(info.statusCol)}${rn}`, values: [['Completed']] }
        );
        mirrorOps.push({ key: `row_${i}`, patch: { [`row.${info.statusCol - 2}`]: stamp, [`row.${info.statusCol - 1}`]: note || 'System (SD Refund Approved)', [`row.${info.statusCol}`]: 'Completed' } });
      });
      if (!updates.length) return;
      await batchUpdateValues(updates);
      for (const op of mirrorOps) {
        await getCollection(OL_SHEET).updateOne({ key: op.key }, { $set: { ...op.patch, updatedAt: new Date() } }).catch((e) => {
          console.error('[OL-SD-REFUND] mirror patch failed (reconcile will correct):', e?.message || e);
        });
      }
      // See markOffLeaseSdRefundSubmitted's identical fix above for why this
      // is needed — same direct-mirror-patch-without-cache-bust gap.
      cacheRemove(`mongo_raw_v1:${OL_SHEET}`);
    });
  } catch (e) {
    // Best-effort — a failure here must never fail the refund approval that
    // triggered it; the container's Stage 6 just stays blocked until this is
    // retried (re-approving isn't possible once CEO-approved, so this would
    // need a manual sheet fix if it ever genuinely fails).
    console.error('[OL-SD-REFUND] Could not mark stage 11 complete for', containerNo, ':', e?.message || e);
  }
}

/**
 * Resets Stage 6 (SD Refunds, internal 11) back to BLANK for this container
 * — explicit request 2026-11-13 ("reject and send back karenge na tho na
 * stage 6 pe pending dikhe", confirmed live on TRIU6681671/OF0038: HOD
 * rejected the SD Refund, but the Off-Lease Tracking row's own Stage 6
 * status stayed 'Submitted' forever, so the container never came back into
 * Stage 6's own pending queue (getOffLeaseData(11, ...) only lists blank-
 * status rows — see that function's own stage-11 branch) for a corrected
 * bill to be resubmitted. Called from refunds.service.js's
 * decideRefundApproval the moment a linked SD Refund entry is REJECTED at
 * any stage (HOD/Accounts/CEO), mirroring markOffLeaseSdRefundApproved's own
 * call site and offLeaseId-scoping logic exactly.
 *
 * ALSO called from decideRefundSendBack (explicit request 2026-11-13,
 * "Send Back" — a separate action from Reject, see that function's own doc
 * comment) — Reject deliberately does NOT reset Stage 6 (a rejected bill
 * stays closed, no resubmission), Send Back does. Despite the name, this
 * function's own job is just "release Stage 6 back to pending because this
 * bill is done and won't be revisited" — both callers want exactly that.
 *
 * Only resets a row sitting at 'Submitted' — never 'Completed' (an already
 * fully-approved refund can't later be "rejected"; nothing in the decision
 * chain allows that) and never blank (nothing to reset). Best-effort, same
 * reasoning as the two functions above: a failure here must never fail the
 * rejection itself.
 */
export async function markOffLeaseSdRefundRejected(containerNo, offLeaseId) {
  const info = OL_STAGE_INFO[11];
  try {
    await withSheetLock(OL_SHEET, async () => {
      const { rows } = await getSheetData(OL_SHEET);
      const want = normKey(containerNo);
      const updates = [];
      const mirrorOps = [];
      // Same Lease ID scoping fix as markOffLeaseSdRefundSubmitted/Approved
      // above — see markOffLeaseSdRefundSubmitted's own doc comment.
      const matchingRowCount = rows.filter((r) => normKey(r[0]) === want).length;
      const wantLease = offLeaseId ? normKey(offLeaseId) : '';
      rows.forEach((row, i) => {
        if (normKey(row[0]) !== want) return;
        if (wantLease && matchingRowCount > 1 && normKey(row[1]) !== wantLease) return;
        if (safeStr(row[info.statusCol]).trim() !== 'Submitted') return; // blank (nothing to reset) or Completed (never reject after approved)
        const rn = i + 2;
        updates.push(
          { range: `'${OL_SHEET}'!${colLetter(info.statusCol - 2)}${rn}`, values: [['']] },
          { range: `'${OL_SHEET}'!${colLetter(info.statusCol - 1)}${rn}`, values: [['']] },
          { range: `'${OL_SHEET}'!${colLetter(info.statusCol)}${rn}`, values: [['']] }
        );
        mirrorOps.push({ key: `row_${i}`, patch: { [`row.${info.statusCol - 2}`]: '', [`row.${info.statusCol - 1}`]: '', [`row.${info.statusCol}`]: '' } });
      });
      if (!updates.length) return;
      await batchUpdateValues(updates);
      for (const op of mirrorOps) {
        await getCollection(OL_SHEET).updateOne({ key: op.key }, { $set: { ...op.patch, updatedAt: new Date() } }).catch((e) => {
          console.error('[OL-SD-REFUND] mirror patch failed (reconcile will correct):', e?.message || e);
        });
      }
      // Same cache-bust gap as markOffLeaseSdRefundSubmitted/Approved above.
      cacheRemove(`mongo_raw_v1:${OL_SHEET}`);
    });
  } catch (e) {
    console.error('[OL-SD-REFUND] Could not reset stage 11 after rejection for', containerNo, ':', e?.message || e);
  }
}

export async function saveOffLeaseStage(containerNo, stage, data, userEmail, knownRow, preAssignedLeaseId, preReviewLink) {
  const stageNum = parseInt(stage, 10);
  // AUTO_VR_UTR_ACTOR bypasses the normal per-user check — see its own doc
  // comment: this is a system-initiated write (the VR/UTR auto-fetch
  // feature), not a real logged-in user, so there is no per-user
  // permission to check in the first place.
  if (userEmail !== AUTO_VR_UTR_ACTOR) await checkActionPermission(`offlease${stageNum}`, userEmail); // per-stage access: offlease1..offlease8

  return withSheetLock(OL_SHEET, async () => {
    if (!containerNo || String(containerNo).trim() === '') throw new AppError('Container number is required');
    await _ensureOffLeaseSheet();
    const { headers, rows } = await getSheetData(OL_SHEET);
    const rn = _resolveOlRow(rows, containerNo, knownRow);
    if (rn === -1) throw new AppError(`Not found: ${containerNo}`);
    const info = OL_STAGE_INFO[stage];
    if (!info) throw new AppError('Invalid stage');

    const row = rows[rn - 2] || [];
    const curStatus = row[info.statusCol];
    if (curStatus && String(curStatus).trim() !== '') return 'ALREADY_PROCESSED';

    /* Stage 7 (Payment Status, internal 8) blocks on Stage 6 (SD Refunds,
       internal 11) being Completed — explicit request 2026-10-01, confirmed
       as a hard block, not just a queue-visibility thing (see
       OL_STAGE_INFO[11]'s own doc comment for why 11's status is never
       user-submitted here, only ever set by markOffLeaseSdRefundApproved).
       This is the first genuine "previous stage must be done" WRITE-time
       guard in this function — every other stage here only ever checks its
       OWN status column, never a prior one.
       EXTENDED 2026-10-03: also blocks on VR (Voucher Raised) being done —
       the payment pipeline's own second step, before this (the UTR Number
       submission) can be its third/final one. See OL_VR_STATUS_COL's own
       doc comment. */
    if (stageNum === 8) {
      if (safeStr(row[OL_STAGE_INFO[11].statusCol]).trim() !== 'Completed') {
        throw new AppError('Stage 6 (SD Refunds) must be CEO-approved before Payment Status can be completed.');
      }
      if (safeStr(row[OL_VR_STATUS_COL]).trim() !== 'Completed') {
        throw new AppError('Voucher must be raised before Payment Status can be completed.');
      }
    }

    /* STAGE 1 -> assign the Lease ID here (inside the lock = no clash). If the
       row already holds a valid Lease ID, keep it. col_1 sent by the form is
       always ignored, so nobody can force a wrong ID. */
    let assignedLeaseId = '';
    const payload = { ...(data || {}) };
    _sanitizeRichTextPayload(payload);
    if (stageNum === 1) {
      if (Object.prototype.hasOwnProperty.call(payload, 'col_1')) delete payload.col_1;
      const curLid = safeStr(row[1]).trim(); // B
      if (curLid && /^\s*(?:lease|of)\s*[-_ ]?\s*0*\d+\s*$/i.test(curLid)) {
        assignedLeaseId = curLid;
      } else if (preAssignedLeaseId) {
        // Mongo-first Fast path already allocated this via the atomic Mongo
        // counter and returned it to the user instantly — this live replay
        // just has to stamp the SAME id onto the sheet, never re-derive one
        // (re-deriving here would risk a second, different ID on retry).
        assignedLeaseId = preAssignedLeaseId;
        await updateCell(OL_SHEET, rn, 1, assignedLeaseId); // col B
      } else {
        assignedLeaseId = _formatLeaseId(await _peekNextLeaseIdNum());
        await updateCell(OL_SHEET, rn, 1, assignedLeaseId); // col B
      }
      console.log(`[LEASE-ID] row ${rn} -> ${assignedLeaseId}${curLid ? ` (was: ${curLid})` : ''}`);
    }

    /* Technician cost is derived, never taken from the client — hours x the
       fixed rate. Recomputed on every Stage 3 save so the two columns cannot
       drift apart, and cleared when hours are blank. */
    if (stageNum === 3) {
      const hoursRaw = payload[`col_${OL_TECHNICIAN_HOURS_COL}`];
      const hours = Number(String(hoursRaw ?? '').trim());
      payload[`col_${OL_TECHNICIAN_COST_COL}`] = (hoursRaw != null && String(hoursRaw).trim() !== '' && !Number.isNaN(hours))
        ? hours * OL_TECHNICIAN_RATE_PER_HOUR
        : '';
    }

    /* Auto-approve Stage 4A (Inspection Approval) when Stage 3 completes
       with NOTHING for Akash to actually review — explicit request
       2026-12-04 ("jo inspection mai ek bhi inspection estimate nahi hai
       woh sab auto approval hona chahiye... technical cost bhi yah bhi na
       approval lagega uska"), tightened the same day ("abhi bhi dikhe rahe
       hai jiska estimate nahi hai woh bhi" — a container with every point
       marked e.g. "Good" but zero rupee estimate anywhere was still
       showing up, because _seedInspectionApprovalItems lists a line for
       ANY point with a status at all, not just a costed one). Reuses
       _olInspectionEstimateTotal — the SAME "Repair Estimate" total this
       app already shows everywhere else (Stage 5 Cost Reference, the
       Off-Lease Lookup report) — null means no faulted point has a rupee
       figure AND no technician cost either, i.e. genuinely nothing to
       approve. Computed off the MERGED row (pre-save `row` + this
       submission's own payload) — the columns it reads are all part of
       THIS submission, not yet reflected in `row`. */
    let autoApproveNoEstimate = false;
    if (stageNum === 3) {
      const mergedRowForSeed = [...row];
      for (const key of Object.keys(payload)) {
        if (key.indexOf('col_') !== 0) continue;
        mergedRowForSeed[parseInt(key.replace('col_', ''), 10)] = payload[key];
      }
      autoApproveNoEstimate = _olInspectionEstimateTotal(mergedRowForSeed) == null;
    }

    // Write stage data
    const cellUpdates = [];
    for (const key of Object.keys(payload)) {
      if (key.indexOf('col_') !== 0) continue;
      const colIdx = parseInt(key.replace('col_', ''), 10);
      const val = payload[key];
      if (val === '' || val === undefined || val === null) continue;
      const colName = OL_HEADERS[colIdx] || '';
      if (colName.toLowerCase().indexOf('date') !== -1 && val && typeof val === 'string' && val.length > 0) {
        const dt = parseFormDate(val);
        cellUpdates.push({ range: `'${OL_SHEET}'!${colLetter(colIdx)}${rn}`, values: [[dt ? safeStr(dt) : val]] });
      } else {
        cellUpdates.push({ range: `'${OL_SHEET}'!${colLetter(colIdx)}${rn}`, values: [[val]] });
      }
    }
    // Status + Timestamp + User: (0-based) [statusCol-2]=Timestamp, [statusCol-1]=User, [statusCol]=Status
    const stamp = dmyTime(new Date());
    cellUpdates.push({ range: `'${OL_SHEET}'!${colLetter(info.statusCol)}${rn}`, values: [['Completed']] });
    cellUpdates.push({ range: `'${OL_SHEET}'!${colLetter(info.statusCol - 2)}${rn}`, values: [[stamp]] });
    cellUpdates.push({ range: `'${OL_SHEET}'!${colLetter(info.statusCol - 1)}${rn}`, values: [[userEmail || '']] });

    /* Clear any "Sent Back" marker left on the Intimation Approval columns —
       see saveOffLeaseSendBackFromApproval's doc comment: resubmitting Stage
       1 is exactly what it means to have "addressed" a send-back, so the
       banner stops showing and Pushpa's queue can decide on this fresh
       submission again (the ALREADY_PROCESSED guard in
       saveOffLeaseApprovalAction(Fast) needs this column blank to allow
       that). A no-op for a brand-new intimation, where these are already
       blank.
       BUG FOUND AND FIXED 2026-11-23 (live report: a record sent back from
       Stage 5/Final Billing to Stage 1 ("4.5 Billing Send Back") was
       resubmitted via Stage 1's form and landed back in Stage 1A/Approval
       Pending instead of continuing on to Stage 5 — "wapas approval stage
       1a mai nahi jana chhaiye hai stage 5 mai move hona chaiye hai"): this
       clear used to run on EVERY Stage 1 resubmission, not just one
       addressing an actual approval send-back. Billing's own send-back
       (saveOffLeaseSendBackFromBilling) never touches this column at all —
       it leaves whatever approval decision the record already has (almost
       always 'Approved', since reaching Stage 5 requires having passed
       approval) — so blanking it here forced getOffLeaseApprovalData's
       `apprStatus === ''` gate to re-admit an already-approved record into
       the 1A queue purely because Stage 1 was resubmitted. Scoped to only
       fire when the column currently reads 'Sent Back' — the one state this
       clear is actually meant to resolve. */
    let apStatusCol = -1, apTimestampCol = -1, apUserCol = -1, apRemarkCol = -1;
    if (stageNum === 1) {
      apStatusCol = _findOlColumnMulti(headers, ['intimation approval status', 'intimation appt status', 'approval status']);
      apTimestampCol = _findOlColumnMulti(headers, ['intimation approval timestamp', 'intimation appt timestamp']);
      apUserCol = _findOlColumnMulti(headers, ['intimation approval user', 'intimation appt user']);
      apRemarkCol = _findOlColumnMulti(headers, ['intimation approval remark', 'intimation appt remark', 'approval remark']);
      const wasSentBack = apStatusCol >= 0 && safeStr(row[apStatusCol]).trim() === 'Sent Back';
      if (!wasSentBack) { apStatusCol = apTimestampCol = apUserCol = apRemarkCol = -1; }
      for (const c of [apStatusCol, apTimestampCol, apUserCol, apRemarkCol]) {
        if (c >= 0) cellUpdates.push({ range: `'${OL_SHEET}'!${colLetter(c)}${rn}`, values: [['']] });
      }
    }
    /* Same clear-on-resubmit shape as Stage 1's own block just above, for
       Stage 4A (Inspection Approval) instead — explicit request 2026-12-02.
       Must exist here too, not just in saveOffLeaseStageFast's own Mongo
       patch: this live function is exactly what that Fast path's enqueued
       replay calls, so without this the live Sheet would never actually
       clear these 4 cells — Mongo and Sheets would permanently disagree
       until the next reconcile cycle copied the live (uncleared) Sheet
       value back over Mongo's already-correct one. */
    if (stageNum === 3 && safeStr(row[OL_INSPECTION_APPROVAL_STATUS_COL]).trim() === 'Sent Back') {
      for (const c of [OL_INSPECTION_APPROVAL_STATUS_COL, OL_INSPECTION_APPROVAL_TIMESTAMP_COL, OL_INSPECTION_APPROVAL_USER_COL, OL_INSPECTION_APPROVAL_REMARK_COL]) {
        cellUpdates.push({ range: `'${OL_SHEET}'!${colLetter(c)}${rn}`, values: [['']] });
      }
    }
    /* Auto-approve Stage 4A — see autoApproveNoEstimate's own doc comment
       above. Pushed AFTER the Sent-Back-clear block just above (same
       column range) so this is the value that actually lands when both
       apply (a resubmission after rejection that still has no estimate). */
    const autoApprovalStamp = dmyTime(new Date());
    let reviewLink = '';
    if (stageNum === 3 && autoApproveNoEstimate) {
      cellUpdates.push(
        { range: `'${OL_SHEET}'!${colLetter(OL_INSPECTION_APPROVAL_STATUS_COL)}${rn}`, values: [['Approved']] },
        { range: `'${OL_SHEET}'!${colLetter(OL_INSPECTION_APPROVAL_TIMESTAMP_COL)}${rn}`, values: [[autoApprovalStamp]] },
        { range: `'${OL_SHEET}'!${colLetter(OL_INSPECTION_APPROVAL_USER_COL)}${rn}`, values: [['Auto — No Estimate/Technician Cost']] },
        { range: `'${OL_SHEET}'!${colLetter(OL_INSPECTION_APPROVAL_REMARK_COL)}${rn}`, values: [['Auto-approved: no inspection estimate or technician cost recorded.']] },
        { range: `'${OL_SHEET}'!${colLetter(OL_INSPECTION_APPROVAL_ITEMS_COL)}${rn}`, values: [['[]']] },
        // Never was genuinely pending, but explicit request 2026-12-04 ("jo
        // approval hua hai woh bhi approved dikhne chhaiye hai") wants this
        // status column to always show the real outcome, not go blank — so
        // 'Approved' lands here instead of ''. The link clears since there's
        // nothing left to review via it.
        { range: `'${OL_SHEET}'!${colLetter(OL_INSPECTION_APPROVAL_PENDING_LABEL_COL)}${rn}`, values: [['Approved']] },
        { range: `'${OL_SHEET}'!${colLetter(OL_INSPECTION_APPROVAL_REVIEW_LINK_COL)}${rn}`, values: [['']] }
      );
    } else if (stageNum === 3) {
      // Genuinely pending Akash's review — explicit request 2026-12-04:
      // literal "Pending" label + the no-login review link, both written
      // right into the sheet for staff scanning it directly (see
      // olHeaders.generated.js's own doc comment at these 2 indices).
      //
      // BUG FOUND AND FIXED 2026-12-05 (explicit report: "the approval link
      // that is being generated is incorrect in sheet"): preReviewLink, when
      // the Mongo-first Fast path's enqueued replay is what's calling this
      // (saveOffLeaseStageFast's own 7th enqueueSheetReplay arg), is REUSED
      // here instead of minting a brand-new token — same "stamp the SAME
      // value onto the sheet, never re-derive it" rule preAssignedLeaseId
      // just above already follows. Before this fix, the Fast path minted
      // one token into the Mongo mirror (shown instantly in the app/"Copy
      // Review Link"), then THIS function, replaying moments later, minted a
      // SECOND, different token into the live Sheet cell, and the mirror
      // patch below minted a THIRD for Mongo again — three independently
      // self-signed tokens for the same row, each only as reliable as
      // whichever one happened to be re-read last. Computed ONCE here and
      // reused for the mirror patch below too, so every surface (Mongo,
      // Sheet, the UI) agrees on the exact same link.
      reviewLink = preReviewLink || _mintInspectionApprovalReviewLink(rn, containerNo) || '';
      cellUpdates.push(
        { range: `'${OL_SHEET}'!${colLetter(OL_INSPECTION_APPROVAL_PENDING_LABEL_COL)}${rn}`, values: [['Pending']] },
        { range: `'${OL_SHEET}'!${colLetter(OL_INSPECTION_APPROVAL_REVIEW_LINK_COL)}${rn}`, values: [[reviewLink]] }
      );
    }
    await batchUpdateValues(cellUpdates);

    /* Mirror the same cells into Mongo immediately.
     *
     * The stage lists (getOffLeaseData) read the Mongo mirror, but the write
     * above goes only to Sheets — so without this, a container that finished
     * Stage 3 stayed invisible on the next stage until the reconcile job ran,
     * up to 5 minutes later. Applying the same values here makes it appear at
     * once; reconcile then re-reads the sheet and agrees.
     *
     * Best-effort: reconcile is still the source of truth, so a failure here
     * must never fail a save that already succeeded on the sheet. */
    try {
      const mirrored = {};
      for (const key of Object.keys(payload)) {
        if (key.indexOf('col_') !== 0) continue;
        const ci = parseInt(key.replace('col_', ''), 10);
        const v = payload[key];
        if (v === '' || v === undefined || v === null) continue;
        mirrored[`row.${ci}`] = v;
      }
      mirrored[`row.${info.statusCol}`] = 'Completed';
      mirrored[`row.${info.statusCol - 2}`] = stamp;
      mirrored[`row.${info.statusCol - 1}`] = userEmail || '';
      if (assignedLeaseId) mirrored['row.1'] = assignedLeaseId;
      for (const c of [apStatusCol, apTimestampCol, apUserCol, apRemarkCol]) {
        if (c >= 0) mirrored[`row.${c}`] = '';
      }
      if (stageNum === 3 && autoApproveNoEstimate) {
        mirrored[`row.${OL_INSPECTION_APPROVAL_STATUS_COL}`] = 'Approved';
        mirrored[`row.${OL_INSPECTION_APPROVAL_TIMESTAMP_COL}`] = autoApprovalStamp;
        mirrored[`row.${OL_INSPECTION_APPROVAL_USER_COL}`] = 'Auto — No Estimate/Technician Cost';
        mirrored[`row.${OL_INSPECTION_APPROVAL_REMARK_COL}`] = 'Auto-approved: no inspection estimate or technician cost recorded.';
        mirrored[`row.${OL_INSPECTION_APPROVAL_ITEMS_COL}`] = '[]';
        mirrored[`row.${OL_INSPECTION_APPROVAL_PENDING_LABEL_COL}`] = 'Approved';
        mirrored[`row.${OL_INSPECTION_APPROVAL_REVIEW_LINK_COL}`] = '';
      } else if (stageNum === 3) {
        mirrored[`row.${OL_INSPECTION_APPROVAL_PENDING_LABEL_COL}`] = 'Pending';
        // Reuses the SAME reviewLink already computed and written to the
        // Sheet above — see that block's own 2026-12-05 doc comment. Minting
        // a second, different token here (the old behavior) is exactly what
        // let Mongo and the live Sheet silently disagree on which link was
        // "the" review link for this row.
        mirrored[`row.${OL_INSPECTION_APPROVAL_REVIEW_LINK_COL}`] = reviewLink;
      }

      /* Keyed by POSITION, not container number. This sheet's mirror is
         configured naturalKeyColumn:null / fullRefresh:true precisely because
         container numbers are not unique here (TRIU6681671 has two records) —
         so `row_<n>` is the only safe way to address one row. `rn` is the
         1-based sheet row including the header, and data row 2 is row_0. */
      const r = await getCollection(OL_SHEET).updateOne(
        { key: `row_${rn - 2}` },
        { $set: mirrored }
      );
      if (!r.matchedCount) console.warn(`[OL-STAGE] mirror row_${rn - 2} not found for ${containerNo} — next reconcile will pick it up`);
    } catch (e) {
      console.error('[OL-STAGE] mirror update failed (reconcile will correct):', e?.message || e);
    }

    /* UTR Number (col_351, a real STAGE_FIELDS[8] field) -> the matching
       Refunds sheet row's own "UTR" column — see _writeVrUtrToRefundsSheet's
       own doc comment. `row` is the pre-save snapshot, but its own Lease ID
       (col 1) is unaffected by this save, so it's safe to read here. */
    if (stageNum === 8 && String(payload.col_351 || '').trim()) {
      void _writeVrUtrToRefundsSheet(containerNo, row[1], { utr: String(payload.col_351).trim() });
    }

    /* Stage 4 "Quotation Create? = Yes" -> email the client. Best-effort: a
       failed send must never fail the stage save itself. */
    if (stageNum === 4 && String(payload.col_164 || '').trim().toLowerCase() === 'yes') {
      try { await _sendOffLeaseQuotationEmail(rn, payload, row); }
      catch (e) { console.error('[OL-STAGE4-EMAIL-SEND]', e?.message || e); }
    }

    /* Stage 3 (Inspection Checklist, UI "Stage 4") submission notification —
       explicit request 2026-09-29, to Pushpa Shetty + Shivani Dhall. Fires
       once per genuine first completion (the ALREADY_PROCESSED guard above),
       same shape as the Stage 1 notification below — merge this submission's
       own payload over the pre-save row so the email reflects what was just
       saved, not the stale snapshot read before this write. */
    if (stageNum === 3) {
      try {
        const mergedRow = [...row];
        for (let c = info.startCol; c <= info.endCol; c++) {
          const key = `col_${c}`;
          if (Object.prototype.hasOwnProperty.call(payload, key)) mergedRow[c] = safeStr(payload[key]);
        }
        for (const c of OL_STAGE3_EXTRA_COLS) {
          const key = `col_${c}`;
          if (Object.prototype.hasOwnProperty.call(payload, key)) mergedRow[c] = safeStr(payload[key]);
        }
        /* SWITCHED OFF 2027-01-01 ("stage 4 ke baad ... nahi jana chahiye ... ab
           inspection pdf and final amount ka hi mail"): the mail with Sitaram's
           estimates no longer goes at Stage 4 submission. The only mail now is the
           client report after Stage 4A approval (_sendInspectionReportToClient).
           Set OL_STAGE4_SUBMISSION_EMAIL to true to bring it back. */
        if (OL_STAGE4_SUBMISSION_EMAIL) await _sendOffLeaseInspectionEmail(mergedRow, row);
      } catch (e) {
        console.error('[OL-STAGE3-INSPECTION-EMAIL]', e?.message || e);
      }
    }

    /* Off-Lease notification to support@crystalgroup.in — fires once, right
     * here, the moment Stage 1 (Off-Lease Intimation) is actually filled and
     * saved. Moved here 2026-09-01 (was originally on the "Off-Lease" button
     * click itself, addToOffLeaseTracking) specifically so Lease ID is real:
     * the early ALREADY_PROCESSED return above means this code is only ever
     * reached on Stage 1's genuine FIRST completion for a row, never a
     * resubmit — same duplicate-prevention shape as before, just gated on
     * the stage's own status column instead of the tracking row's existence. */
    if (stageNum === 1) {
      try {
        const notifyRow = [...row];
        notifyRow[1] = assignedLeaseId;
        // Every col_10..col_14 field (OL Intimation Date, OL Date, Email
        // Notification, Final Billing Date, Remark) is uploaded/typed as
        // PART of this same Stage 1 submission — `row` was read BEFORE this
        // save happened, so all five are still blank/stale there. Overlay
        // whatever this submission actually sent; only fall back to the
        // pre-save row for a field this particular submission left out.
        for (let c = info.startCol; c <= info.statusCol - 3; c++) {
          const key = `col_${c}`;
          if (Object.prototype.hasOwnProperty.call(payload, key)) notifyRow[c] = safeStr(payload[key]);
        }
        // The auto-written Timestamp/User/Status trio (statusCol-2/-1/0) —
        // never in payload (saveOffLeaseStage writes these itself, see the
        // cellUpdates block above), so read the same values it just used.
        notifyRow[info.statusCol - 2] = stamp;
        notifyRow[info.statusCol - 1] = userEmail || '';
        notifyRow[info.statusCol] = 'Completed';
        await _sendOffLeaseNotification(notifyRow);
      } catch (e) {
        console.error('[OL-STAGE1-EMAIL]', e?.message || e);
      }
    }

    if (assignedLeaseId) return `OK:${assignedLeaseId}`;
    return 'OK';
  });
}

/**
 * Mongo-first fast path for saveOffLeaseStage — the entry point the
 * controller calls now. Decides against Mongo (already the read source)
 * and patches the Mongo doc directly so every reader sees the change
 * instantly, then enqueues a replay of the ORIGINAL saveOffLeaseStage above
 * to make the same change on the real Google Sheet in the background
 * (env.outboxPollMs later — a few seconds, not instantly). See
 * outbox.service.js's header comment for the full design and the trade-off
 * this was an explicit, informed choice to accept.
 *
 * Stage 1 used to be the one exception that stayed fully live/synchronous,
 * because it assigns the Lease ID from a live Sheets counter
 * (_peekNextLeaseIdNum) — explicit follow-up 2026-12-04 ("alag abhi bhi koi
 * phele sheet pe jta hai woh bhi mongo karo", after a Stage 1 submission hit
 * a raw "Google Sheets API rate limit" error): now allocates the Lease ID
 * from the atomic Mongo counter (_allocateLeaseIdNumMongo) instead, so this
 * is Mongo-first like every other stage — the frontend still gets the real
 * ID back in the response (`OK:LEASE00xx`), just without any live Sheets
 * call in the request path at all.
 */
export async function saveOffLeaseStageFast(containerNo, stage, data, userEmail, knownRow) {
  // DATA_SOURCE=central: no mirror/outbox split — run the authoritative write directly.
  if (isCentral()) return saveOffLeaseStage(containerNo, stage, data, userEmail, knownRow);
  const stageNum = parseInt(stage, 10);
  await checkActionPermission(`offlease${stageNum}`, userEmail);

  if (!containerNo || String(containerNo).trim() === '') throw new AppError('Container number is required');
  const info = OL_STAGE_INFO[stage];
  if (!info) throw new AppError('Invalid stage');

  const docs = await getMongoRowsWithKeys(OL_SHEET);
  const found = _resolveOlMongoDoc(docs, containerNo, knownRow);
  if (!found) throw new AppError(`Not found: ${containerNo}`);

  const curStatus = found.row[info.statusCol];
  if (curStatus && String(curStatus).trim() !== '') return 'ALREADY_PROCESSED';

  /* STAGE 1 -> assign the Lease ID here, Mongo-only (see this function's own
     doc comment above) — same "keep it if already valid" idempotency as the
     live function's identical block, so a retried/duplicate submission never
     burns a second number. */
  let assignedLeaseId = '';
  if (stageNum === 1) {
    const curLid = safeStr(found.row[1]).trim(); // B
    assignedLeaseId = (curLid && /^\s*(?:lease|of)\s*[-_ ]?\s*0*\d+\s*$/i.test(curLid))
      ? curLid
      : _formatLeaseId(await _allocateLeaseIdNumMongo());
  }

  // Same Stage 6 (SD Refunds) + VR block as the live saveOffLeaseStage above
  // — see that function's identical guard for the full doc comment.
  if (stageNum === 8) {
    if (safeStr(found.row[OL_STAGE_INFO[11].statusCol]).trim() !== 'Completed') {
      throw new AppError('Stage 6 (SD Refunds) must be CEO-approved before Payment Status can be completed.');
    }
    if (safeStr(found.row[OL_VR_STATUS_COL]).trim() !== 'Completed') {
      throw new AppError('Voucher must be raised before Payment Status can be completed.');
    }
  }

  // Same technician-cost derivation as the live path — pure arithmetic on
  // the caller's own payload, not a Sheets call, so duplicating it here
  // carries none of the drift risk the rest of this design avoids.
  const payload = { ...(data || {}) };
  // col_1 sent by the form is always ignored for Stage 1 — same guard as
  // the live function's identical block, so nobody can force a wrong ID.
  if (stageNum === 1 && Object.prototype.hasOwnProperty.call(payload, 'col_1')) delete payload.col_1;
  if (stageNum === 3) {
    const hoursRaw = payload[`col_${OL_TECHNICIAN_HOURS_COL}`];
    const hours = Number(String(hoursRaw ?? '').trim());
    payload[`col_${OL_TECHNICIAN_COST_COL}`] = (hoursRaw != null && String(hoursRaw).trim() !== '' && !Number.isNaN(hours))
      ? hours * OL_TECHNICIAN_RATE_PER_HOUR
      : '';
  }

  // Same auto-approve-Stage-4A-when-nothing-to-review check as the live
  // path above — see autoApproveNoEstimate's own doc comment there.
  let autoApproveNoEstimateFast = false;
  if (stageNum === 3) {
    const mergedRowForSeed = [...found.row];
    for (const key of Object.keys(payload)) {
      if (key.indexOf('col_') !== 0) continue;
      mergedRowForSeed[parseInt(key.replace('col_', ''), 10)] = payload[key];
    }
    autoApproveNoEstimateFast = _olInspectionEstimateTotal(mergedRowForSeed) == null;
  }

  const patch = {};
  for (const key of Object.keys(payload)) {
    if (key.indexOf('col_') !== 0) continue;
    const colIdx = parseInt(key.replace('col_', ''), 10);
    const val = payload[key];
    if (val === '' || val === undefined || val === null) continue;
    const colName = OL_HEADERS[colIdx] || '';
    if (colName.toLowerCase().indexOf('date') !== -1 && typeof val === 'string' && val.length > 0) {
      const dt = parseFormDate(val);
      patch[`row.${colIdx}`] = dt ? safeStr(dt) : val;
    } else {
      patch[`row.${colIdx}`] = val;
    }
  }
  const stamp = dmyTime(new Date());
  patch[`row.${info.statusCol}`] = 'Completed';
  patch[`row.${info.statusCol - 2}`] = stamp;
  patch[`row.${info.statusCol - 1}`] = userEmail || '';
  if (stageNum === 1 && assignedLeaseId) patch['row.1'] = assignedLeaseId;

  /* Clear any "Sent Back" marker left on the Inspection Approval columns —
     explicit request 2026-12-02, same shape as saveOffLeaseStage's own
     stageNum===1 clear block for Intimation Approval: resubmitting Stage 4
     is exactly what it means to have addressed a Stage 4A rejection, so the
     banner stops showing and Akash's queue can decide on this fresh
     submission again. Scoped to only fire when the column currently reads
     'Sent Back' — a brand-new Stage 4 submission (never rejected) has this
     blank already, so this is a no-op for the normal case. */
  if (stageNum === 3 && safeStr(found.row[OL_INSPECTION_APPROVAL_STATUS_COL]).trim() === 'Sent Back') {
    patch[`row.${OL_INSPECTION_APPROVAL_STATUS_COL}`] = '';
    patch[`row.${OL_INSPECTION_APPROVAL_TIMESTAMP_COL}`] = '';
    patch[`row.${OL_INSPECTION_APPROVAL_USER_COL}`] = '';
    patch[`row.${OL_INSPECTION_APPROVAL_REMARK_COL}`] = '';
  }
  // knownRow, not the raw caller-supplied one: the replay's own live-Sheets
  // resolution must target the SAME row this Mongo patch just did, not
  // re-derive it by first-match — otherwise the instant Mongo write and the
  // few-seconds-later Sheets write could land on two different rows.
  const resolvedRow = knownRow ?? (parseInt(found.key.replace('row_', ''), 10) + 2);
  if (stageNum === 3 && autoApproveNoEstimateFast) {
    patch[`row.${OL_INSPECTION_APPROVAL_STATUS_COL}`] = 'Approved';
    patch[`row.${OL_INSPECTION_APPROVAL_TIMESTAMP_COL}`] = stamp;
    patch[`row.${OL_INSPECTION_APPROVAL_USER_COL}`] = 'Auto — No Estimate/Technician Cost';
    patch[`row.${OL_INSPECTION_APPROVAL_REMARK_COL}`] = 'Auto-approved: no inspection estimate or technician cost recorded.';
    patch[`row.${OL_INSPECTION_APPROVAL_ITEMS_COL}`] = '[]';
    patch[`row.${OL_INSPECTION_APPROVAL_PENDING_LABEL_COL}`] = 'Approved';
    patch[`row.${OL_INSPECTION_APPROVAL_REVIEW_LINK_COL}`] = '';
  }
  // BUG FOUND AND FIXED 2026-12-05 (explicit report: "the approval link that
  // is being generated is incorrect in sheet") — minted ONCE here, outside
  // the patch block, so the SAME token can be threaded through to the live
  // replay below as its own 7th arg (same "never re-derive it" rule
  // assignedLeaseId already follows via preAssignedLeaseId). Before this
  // fix, this function minted its own token for Mongo, then the replay
  // (saveOffLeaseStage, moments later) minted a SECOND, different one for
  // the live Sheet cell — two independently valid but different links for
  // the same row, with no way to know which one staff were actually looking
  // at in the raw spreadsheet.
  let mintedReviewLink;
  if (stageNum === 3 && !autoApproveNoEstimateFast) {
    mintedReviewLink = _mintInspectionApprovalReviewLink(resolvedRow, containerNo) || '';
    patch[`row.${OL_INSPECTION_APPROVAL_PENDING_LABEL_COL}`] = 'Pending';
    patch[`row.${OL_INSPECTION_APPROVAL_REVIEW_LINK_COL}`] = mintedReviewLink;
  }

  await getCollection(OL_SHEET).updateOne({ key: found.key }, { $set: { ...patch, updatedAt: new Date() } });
  // assignedLeaseId passed through as the replay's 6th arg, mintedReviewLink
  // as its 7th — the live saveOffLeaseStage must stamp these SAME values
  // onto the sheet, never re-derive either (see saveOffLeaseStage's own
  // preAssignedLeaseId doc comment, and its matching preReviewLink one).
  await enqueueSheetReplay('offlease.saveOffLeaseStage', [containerNo, stage, data, userEmail, resolvedRow, assignedLeaseId || undefined, mintedReviewLink || undefined], { actor: userEmail });

  // Same UTR -> Refunds sheet sync as the live saveOffLeaseStage above.
  if (stageNum === 8 && String(payload.col_351 || '').trim()) {
    void _writeVrUtrToRefundsSheet(containerNo, found.row[1], { utr: String(payload.col_351).trim() });
  }

  if (assignedLeaseId) return `OK:${assignedLeaseId}`;
  return 'OK';
}

/* =============================================
   MOVE TO STAGE (Stage 2 — Transportation) + SEND BACK
============================================= */

/** Appended columns (olHeaders.generated.js) — see that file's header comment
 *  for why these are hand-added rather than a live-sheet capture. Fixed
 *  literals, not derived, per this file's established convention (see
 *  OL_SOURCE_DO_COL just above). Deliberately NOT OL_STAGE_INFO[6].statusCol
 *  (99) — that column is "Other Charges [Loading/Crane/Labor]", a real
 *  financial field this action must never overwrite.
 *
 *  These 8 columns hold only the CURRENT live move state — cleared entirely
 *  by Send Back, which is what naturally reverts queue membership back to
 *  Stage 2 (see _isMovedOut/_jumpTargetInternal below). The permanent,
 *  never-cleared audit trail is a separate append-only sheet — see
 *  offleaseMoveHistory.service.js — so Send Back losing the live columns
 *  never loses the history. */
export const OL_MOVE_REASON_COL = 290;
const OL_MOVE_NEW_CLIENT_COL = 291;
const OL_MOVE_REMARKS_COL = 292;
export const OL_MOVE_BY_COL = 293;
export const OL_MOVE_TIMESTAMP_COL = 294;
const OL_MOVE_COMMENT_TYPE_COL = 295;
export const OL_MOVE_DATE_COL = 296;
export const OL_MOVE_JUMP_TARGET_COL = 297;
const OL_MOVE_CLIENT_SCOPE_COL = 298;
const OL_MOVE_ARRIVAL_DATE_COL = 299;
/* Reason = "Purchased" only — explicit request 2026-10-30 ("one profe to
   tyoe new order no and file upload to"): the new Order No the customer's
   purchase was billed under, and a proof document (invoice/sale
   confirmation). Not contiguous with 290-299 above — those ran straight
   into 300-302 (Hold, offlease.service.js's OL_HOLD_*_COL) and 303-304
   (Stage 5 extras) long ago; 354 is the next free column, right after
   OL_SD_AMOUNT_COL (353), same reasoning OL_FINAL_BILLING_REMARK_COL's own
   doc comment gives for landing outside its stage's contiguous range. */
const OL_MOVE_NEW_ORDER_NO_COL = 354;
/* Exported for upload.controller.js's ATTACH_TARGETS, so a proof upload
   deferred to the pending-upload worker names its destination
   ('offleaseMoveProof' / 'proofFile') instead of the frontend carrying a
   raw column index — explicit request 2026-12-08 ("col_355 PLS NAME"). */
export const OL_MOVE_PROOF_FILE_COL = 355;
const OL_MOVE_ALL_COLS = [
  OL_MOVE_REASON_COL, OL_MOVE_NEW_CLIENT_COL, OL_MOVE_REMARKS_COL, OL_MOVE_BY_COL,
  OL_MOVE_TIMESTAMP_COL, OL_MOVE_COMMENT_TYPE_COL, OL_MOVE_DATE_COL, OL_MOVE_JUMP_TARGET_COL,
  OL_MOVE_CLIENT_SCOPE_COL, OL_MOVE_ARRIVAL_DATE_COL, OL_MOVE_NEW_ORDER_NO_COL, OL_MOVE_PROOF_FILE_COL
];

/** Stage 2's "Client to Client" — REDESIGNED 2026-09-24 (explicit request):
 *  submitting it no longer jumps the container out of Transportation
 *  immediately. It only fills these DRAFT columns (a manually-entered DO
 *  Number plus everything else the real move will eventually need) — the
 *  OL_MOVE_* columns above stay blank, so _isMovedOut(row) stays false and
 *  the container keeps showing in Transportation's own pending queue,
 *  labelled "Client to Client — Stage 8 Fetch Pending". A background check
 *  (checkPendingClientToClientMoves) matches this DO Number against STAGE-8
 *  on a cadence; once found, it copies this draft into the real OL_MOVE_*
 *  columns via the exact same _moveColumnValues shape saveOffLeaseMoveToStage
 *  already writes, which is what actually executes the jump. Left in place
 *  (not cleared) once confirmed — a historical record of the original
 *  submission, same "never lose the audit trail" reasoning as
 *  offleaseMoveHistory.service.js. */
const OL_CTC_PENDING_DO_COL = 338;
const OL_CTC_PENDING_NEW_CLIENT_COL = 339;
const OL_CTC_PENDING_REMARKS_COL = 340;
const OL_CTC_PENDING_DATE_COL = 341;
const OL_CTC_PENDING_TARGET_COL = 342;
const OL_CTC_PENDING_BY_COL = 343;
const OL_CTC_PENDING_TIMESTAMP_COL = 344;

/* 'Purchased' added 2026-10-03 (explicit request): the container was bought
 * outright rather than transported onward. No reason-specific field of its
 * own like Client Scope/Other have — just the fields every reason already
 * captures (Remarks, Date, Move To Stage). See _prepareMoveToStage's own
 * branch for the shape this writes. */
/* 'Location Change' added 2026-12-08 (explicit request: "add the location
 * change ... and move stge 4.5"): the container is being relocated rather
 * than returned, and lands at Stage 4.5 (Final Confirmation) — the amounts
 * a relocation still has to settle with the client are the same ones that
 * stage exists for. Carries no reason-specific field of its own: Remarks
 * only, same minimal shape 'Other' was reduced to on 2026-10-30. If the NEW
 * location itself needs recording as structured data, that needs a column
 * of its own — none is reused here, deliberately. */
export const OL_MOVE_REASONS = ['Client to Client', 'Client Scope', 'Other', 'Purchased', 'Location Change'];

/** Reasons that land at Stage 4.5 (Final Confirmation) instead of going
 *  straight to Final Billing. Both still carry jump target 5 (Billing) —
 *  see the Purchased hold in getOffLeaseData for why 4.5 is modelled as a
 *  gate in front of Billing rather than a jump destination of its own.
 *  Shared by getOffLeaseFinalConfirmationData (which admits these rows into
 *  that queue without a Stage 4A approval) and getOffLeaseData (which holds
 *  them out of Billing until the confirmation is made), so the two can
 *  never disagree about which reasons stop at 4.5. */
export const OL_FINAL_CONFIRMATION_MOVE_REASONS = new Set(['Purchased', 'Location Change']);

/**
 * Is this row sitting at Stage 4.5 (Final Confirmation) right now?
 *
 * The single source of truth for that question — live report 2026-12-08
 * ("yah stage 4.5 mai aana chhaiye hai na, yah maine purchase kiya tha"):
 * three Purchased containers (CRIU1025057, CRIU9913354, TRLU5253890) were
 * correctly IN the Final Confirmation queue, yet the record page and the
 * pipeline row both showed them as "Released". Holding them out of Billing
 * left no stage queue claiming them at all, and the dashboard's
 * stage-display fallback reads "no pending stage" as "completed".
 *
 * Two ways to be here, matching getOffLeaseFinalConfirmationData exactly:
 * the normal door (Stage 4A Approved) or an FC-landing move reason, which
 * skips Inspection entirely and so never gets a 4A approval at all.
 * Scoped to a BLANK status — 'Sent Back' is its own tracking tab, and
 * 'Confirmed' means done.
 */
function _isPendingFinalConfirmation(row) {
  if (safeStr(row[OL_STAGE_INFO[5].statusCol]).trim() === 'Completed') return false;
  if (safeStr(row[OL_FINAL_CONFIRMATION_STATUS_COL]).trim() !== '') return false;
  return safeStr(row[OL_INSPECTION_APPROVAL_STATUS_COL]).trim() === 'Approved'
    || OL_FINAL_CONFIRMATION_MOVE_REASONS.has(safeStr(row[OL_MOVE_REASON_COL]).trim());
}

/** DISPLAY stage number (what the UI and this Move To Stage dropdown show,
 *  e.g. 4/5/6) -> INTERNAL stage number (what selects the sheet column
 *  range everywhere else in this file) — the reverse of displayStageNum.
 *  BUG FOUND AND FIXED 2026-09-18: this used to recompute its own `i + 1`
 *  mapping instead of reusing OL_STAGE_DISPLAY, so the 2026-09-18 renumbering
 *  (display 3 reserved for Invoice, everything from Gate In on shifted up
 *  one) updated OL_STAGE_DISPLAY but silently left this one on the OLD
 *  numbers — a submitted jump target of display "4" (meant as Gate In under
 *  the new numbering) would have resolved to Inspection instead. Derived
 *  from OL_STAGE_DISPLAY directly now so the two can never drift apart
 *  again. */
const OL_INTERNAL_BY_DISPLAY = new Map([...OL_STAGE_DISPLAY.entries()].map(([internal, display]) => [display, internal]));

/** The only stages a "Move To Stage" jump may target — Gate In, Inspection,
 *  Final Billing (internal 7/3/5 — display Stage 4/5/6). Intimation (1) and
 *  KAM (8) are not valid jump destinations. */
const OL_JUMP_TARGET_INTERNALS = [OL_STAGE3_INTERNAL, OL_INSPECTION_INTERNAL, OL_BILLING_INTERNAL];

/** True once a row has been moved out of Stage 2 via either Reason — the
 *  Transportation-done completion signal `getOffLeaseData`/
 *  `getOffLeaseDashboardData`/`_classifyOffLeaseStages` all check, exactly
 *  parallel to `delivered` (the STAGE-10 signal) but read directly off the
 *  row with no extra fetch. */
function _isMovedOut(row) {
  return safeStr(row[OL_MOVE_REASON_COL]).trim() !== '';
}

/** The internal stage number this row was jumped directly to via Reason =
 *  "Other", or null if not currently, actively jumped (never moved that
 *  way, moved via "Client to Client" instead, or already Sent Back). */
function _jumpTargetInternal(row) {
  const v = parseInt(safeStr(row[OL_MOVE_JUMP_TARGET_COL]).trim(), 10);
  return OL_JUMP_TARGET_INTERNALS.includes(v) ? v : null;
}

/**
 * Off-Lease Transportation column (45-99, see OL_STAGE_INFO[6]) -> the
 * matching STAGE-8/9 field name (allFields' own [header, value] shape) — the
 * two are almost a field-for-field match by design (Transportation exists to
 * record the same transport-movement details FMS already captures). Used
 * only by _populateTransportationFromClientToClientLease, on a Send Back
 * from Stage 5 to Stage 2 for a "Client to Client" move — see that
 * function's own doc comment and getClientToClientLeaseMovement in
 * stage8.service.js. Hand-written rather than a fuzzy name-matcher: this
 * writes real data into real columns, so an exact, reviewable list beats an
 * automatic joiner that could silently mis-map if either sheet's wording
 * ever drifts. Columns 96-99 (Stage 6 Remark/Timestamp/User/Status) are
 * deliberately absent — set separately as this action's own metadata (96-98)
 * or left alone entirely (99, the completion status — see the calling
 * function's doc comment for why this must never auto-complete Stage 2).
 */
const OL_CTC_TRANSPORT_FIELD_MAP = {
  45: 'Vehicle Placed By',
  46: 'Quotation Number',
  47: 'Order Received Number',
  48: 'DO Number',
  49: 'Vehicle no',
  50: 'Cash Memo Number',
  51: 'Cash Memo Date',
  52: 'Cash Memo Received Date',
  53: 'Vehicle Reached at Pick-up Location (Date)',
  54: 'Loading City',
  55: 'Destination City',
  56: 'Loading Date',
  57: 'Transit Days',
  58: 'Km',
  59: 'Expected Delivery Date',
  60: 'Size',
  61: 'Container Type',
  62: 'Quantity',
  63: 'Vehicle Type',
  64: 'Movement Type',
  65: 'Transportation Type',
  66: 'Container Number',
  67: 'WT',
  68: 'Pick-up Address',
  69: 'Delivery Address',
  70: 'Delivery Pin Code',
  71: 'Customer Name',
  73: 'Payment Type',
  74: 'Payment Terms',
  76: 'Payment Due Date',
  77: 'Other Charges, if any',
  78: 'Detention Charge at Loading Point',
  79: 'Less Late Delivery Amount',
  80: 'Crane / Hydra Charge',
  81: 'Unloading Labour Charge',
  82: 'Cleaning Charge',
  83: 'Collection Memo',
  84: 'LR Scanned Copy',
  85: 'Vehicle Name Plate Photo',
  86: 'Container Photo - (Single) with Container number visible',
  87: 'Door Photo with Seal',
  88: 'Inside full view',
  89: 'Machine Photo with Power Cable and Keypad',
  90: 'Full Video All Sides',
  92: 'Driving Licence',
  93: 'RC Book',
  94: 'Transporter Name',
  95: 'Freight Cost'
};

/** Case-insensitive exact header match against an allFields()-shaped
 *  [header, value][] array, or '' if that header wasn't present/blank. */
function _fmsFieldValue(fields, headerName) {
  if (!Array.isArray(fields)) return '';
  const wanted = headerName.trim().toLowerCase();
  const hit = fields.find(([h]) => safeStr(h).trim().toLowerCase() === wanted);
  return hit ? safeStr(hit[1]) : '';
}

/**
 * Auto-populates Stage 2's Transportation columns (45-98, never 99 — see
 * below) from the "Client to Client" re-lease booking FMS already has for
 * this container's NEW client — explicit request 2026-09-24, confirmed live
 * against SJKU4000104/GRMU5181208 (see getClientToClientLeaseMovement's doc
 * comment for why the ordinary FMS lookups miss this data entirely). Called
 * from saveOffLeaseSendBack when a "Client to Client" move is sent back from
 * Stage 5 to Stage 2, so the record doesn't land back in Transportation with
 * every field blank when its real transport data has been sitting in FMS the
 * whole time.
 *
 * Prefers STAGE-9 (the richer, transport-execution record) for every field
 * it has, falling back to STAGE-8 (the leaner movement/booking record) only
 * for the handful of fields STAGE-9 doesn't carry. Column 99 (Stage 2's own
 * completion status) is deliberately never written here — Stage 2 has no
 * fillable status column of its own by design (see OL_STAGE2_INTERNAL's
 * bypass in getOffLeaseData); it completes itself the same way every other
 * container's does, off the STAGE-10 delivery signal or a future manual
 * move, once one actually happens. Auto-populating the informational fields
 * is not the same as auto-completing the stage.
 *
 * Returns true if a Lease-type movement or transport record was found (and
 * therefore something was written), false if nothing matched yet — the
 * caller still completes the send-back either way (the container must
 * appear in Stage 2 regardless of whether FMS already has the data), and
 * checkPendingClientToClientMoves' own extension picks up the retry later
 * for the false case (see its doc comment).
 */
async function _populateTransportationFromClientToClientLease(rn, row, containerNo, newClientName, userEmail) {
  let fms;
  try {
    fms = await getClientToClientLeaseMovement(containerNo, newClientName);
  } catch (e) {
    console.error('[OL-SEND-BACK-STAGE2] FMS re-fetch failed (non-fatal, will retry via checkPendingClientToClientMoves):', e?.message || e);
    return false;
  }
  if (!fms?.movement && !fms?.transport) return false;

  const values = {};
  for (const [col, header] of Object.entries(OL_CTC_TRANSPORT_FIELD_MAP)) {
    const v = _fmsFieldValue(fms.transport?.fields, header) || _fmsFieldValue(fms.movement?.fields, header);
    if (v) values[col] = v;
  }
  if (!Object.keys(values).length) return false;

  const stamp = dmyTime(new Date());
  values[96] = `Auto-populated from STAGE-8/9 (Client to Client re-fetch) on ${stamp}`;
  values[97] = stamp;
  values[98] = userEmail || '';

  const cellUpdates = Object.entries(values).map(([col, val]) => ({
    range: `'${OL_SHEET}'!${colLetter(Number(col))}${rn}`, values: [[val]]
  }));
  await batchUpdateValues(cellUpdates);

  try {
    const patch = {};
    for (const [col, val] of Object.entries(values)) patch[`row.${col}`] = val;
    await getCollection(OL_SHEET).updateOne({ key: `row_${rn - 2}` }, { $set: { ...patch, updatedAt: new Date() } });
  } catch (e) {
    console.error('[OL-SEND-BACK-STAGE2] mirror patch failed (reconcile will correct):', e?.message || e);
  }
  return true;
}

/** True when stage `s` sits strictly BETWEEN Transportation and an active
 *  jump's target, in workflow order — i.e. a stage this jump skipped over
 *  entirely, so `s`'s own pending queue must never show this row (it isn't
 *  genuinely pending there; it jumped past it). Ordered by POSITION in
 *  OL_ACTIVE_STAGE_NUMS, same reasoning as _prevActiveStage — the workflow
 *  is 1 -> 6 -> 7 -> 3 -> 5 -> 8, not numeric order. */
function _jumpSkipsStage(jumpTargetInternal, s) {
  if (jumpTargetInternal == null) return false;
  const iTransport = OL_ACTIVE_STAGE_NUMS.indexOf(OL_STAGE2_INTERNAL);
  const iTarget = OL_ACTIVE_STAGE_NUMS.indexOf(jumpTargetInternal);
  const iS = OL_ACTIVE_STAGE_NUMS.indexOf(Number(s));
  return iS > iTransport && iS < iTarget;
}

/**
 * Validates + shapes a Move To Stage payload into exactly what gets written,
 * or throws AppError. Pure (no I/O) so the live and fast save paths below
 * can share it rather than hand-duplicating this feature's branching logic
 * twice — unlike the trivial technician-cost arithmetic this file duplicates
 * elsewhere on purpose (see saveOffLeaseStageFast's own comment on why THAT
 * duplication is fine), getting one of these two branches subtly out of
 * sync would silently write inconsistent columns.
 */
/* Shapes the optional proof file for every reason EXCEPT 'Purchased', which
   requires one and keeps its own stricter check below.

   Added 2026-12-09 on explicit request ("sab file mai de do haa yah wala",
   sent with a screenshot of the Purchased proof field): the upload used to
   exist only on Purchased and Location Change, so a Client to Client move
   with a signed handover note, or an "Other" move with a mail approval, had
   nowhere to put it and the paperwork lived outside the system entirely.

   All reasons share OL_MOVE_PROOF_FILE_COL. That is safe, not a shortcut: a
   row carries at most ONE move, so two reasons can never contend for the
   cell — the same argument already made for Location Change below. */
function _optionalMoveProof(proofFileUrl, proofPending) {
  const proof = safeStr(proofFileUrl).trim();
  // `proofPending` only ever arrives with a real file behind it (the browser
  // sets it when Drive was rate-limited and the retry worker took ownership),
  // so honouring it here defers the file rather than losing it.
  return { proofFileUrl: proof, proofPending: !proof && !!proofPending };
}

function _prepareMoveToStage({ reason, newClientName, clientScope, arrivalDate, commentType, remarks, date, moveToStage, newOrderNo, proofFileUrl, proofPending }) {
  const r = safeStr(reason).trim();
  if (!OL_MOVE_REASONS.includes(r)) throw new AppError(`Reason must be one of: ${OL_MOVE_REASONS.join(', ')}`);
  const rmk = safeStr(remarks).trim();

  // Every reason records where the container actually went: a Move To Stage
  // destination (Gate In / Inspection / Billing) — the record appears there
  // directly, see _jumpSkipsStage's doc comment, without being forced through
  // whatever normally sits between Transportation and that stage. Container
  // No, DO No and Movement Type on the original record are untouched either
  // way. Date (the lifting date) is required for every reason except
  // 'Purchased' (explicit request 2026-10-03 — a purchase has no lifting
  // event of its own to date) and 'Other' (explicit request 2026-10-30,
  // "other add the only remaks" — see that reason's own doc comment below).
  const d = safeStr(date).trim();
  // 'Location Change' joins Purchased/Other's exemption (2026-12-08) — it
  // captures Remarks only, so there is no lifting event of its own to date.
  if (r !== 'Purchased' && r !== 'Other' && r !== 'Location Change' && !d) throw new AppError('Date is required');

  // 'Purchased' ALWAYS lands on Billing directly — explicit request
  // 2026-10-30 ("stage to mved stage 5 dircet"): a sold container has no
  // Gate In/Inspection left to do, so unlike the other three reasons this
  // one is never a client-chosen destination. The passed `moveToStage` is
  // ignored entirely (not merely defaulted) — a stale/tampered value here
  // must never land it anywhere except Billing.
  if (r === 'Purchased') {
    const orderNo = safeStr(newOrderNo).trim();
    if (!orderNo) throw new AppError('New Order No is required');
    /* `proofPending` — live report 2026-12-08 ("pls chcek this", three
       attempts in a row): Drive's shared quota was exhausted at submit
       time, so uploadToDrive returned null, the browser received no URL
       and this check rejected the whole move — three times, while the
       background retry worker quietly uploaded all three files to Drive a
       minute later with nowhere to put the URL (attachTo was null). The
       file was never the problem; the timing was.
       The frontend now sets this flag ONLY when it has a real file that
       went into the pending-upload queue, and passes an attach target so
       that worker patches OL_MOVE_PROOF_FILE_COL itself once Drive
       accepts. Proof stays mandatory — "no file chosen" is still refused
       below, because `proofPending` without a file is never sent. What
       changes is that a quota outage now delays the proof instead of
       blocking the sale. */
    const proof = safeStr(proofFileUrl).trim();
    const pending = !proof && !!proofPending;
    if (!proof && !pending) throw new AppError('Proof file is required');
    return {
      reason: r, newClientName: '', clientScope: '', arrivalDate: '',
      remarks: rmk, commentType: '', date: d, jumpTargetInternal: OL_BILLING_INTERNAL,
      newOrderNo: orderNo, proofFileUrl: proof, proofPending: pending
    };
  }

  /* 'Location Change' ALWAYS lands on Stage 4.5 (Final Confirmation) —
     explicit request 2026-12-08. Same treatment as Purchased just above:
     the passed `moveToStage` is ignored entirely rather than defaulted, and
     the jump target stays Billing (5) because 4.5 is a gate in front of
     Billing, not a destination of its own — see the hold in
     getOffLeaseData. Remarks only; no Order No, no proof, no date. */
  if (r === 'Location Change') {
    /* File upload added 2026-12-08 ("ismai hai na file upload ka open deo
       haa ek"). It reuses OL_MOVE_PROOF_FILE_COL rather than taking a
       column of its own: that cell is the Move To Stage proof, not a
       Purchased-specific one, and a row can only ever carry ONE move, so
       the two reasons can never contend for it. OPTIONAL here, unlike
       Purchased — a relocation does not necessarily come with paperwork,
       and nothing was said about requiring it. `proofPending` is honoured
       the same way, so a Drive quota outage defers the file instead of
       blocking the move. Since 2026-12-09 every other reason carries the
       same optional file — see _optionalMoveProof. */
    return {
      reason: r, newClientName: '', clientScope: '', arrivalDate: '',
      remarks: rmk, commentType: '', date: d, jumpTargetInternal: OL_BILLING_INTERNAL,
      newOrderNo: '', ..._optionalMoveProof(proofFileUrl, proofPending)
    };
  }

  /* 'Client Scope' ALWAYS lands on Gate In directly — explicit request
     2026-12-08 ("move stage direct stage 3 not opetion any mire stage").
     Handled HERE, above the generic destination parse, for the same reason
     'Purchased' is just above: the passed `moveToStage` must be ignored
     entirely, not merely defaulted, so a stale or tampered value can never
     land this reason anywhere else. The asymmetry with Purchased is
     deliberate — a sold container skips to Billing because there is nothing
     physical left to do with it, while a Client Scope container is still
     coming back into the depot, so Gate In is exactly where it belongs. */
  if (r === 'Client Scope') {
    const scope = safeStr(clientScope).trim();
    if (!scope) throw new AppError('Scope is required');
    return {
      reason: r, newClientName: '', clientScope: scope, arrivalDate: safeStr(arrivalDate).trim(),
      remarks: rmk, commentType: '', date: d, jumpTargetInternal: OL_STAGE3_INTERNAL,
      newOrderNo: '', ..._optionalMoveProof(proofFileUrl, proofPending)
    };
  }

  const display = parseInt(moveToStage, 10);
  const jumpTargetInternal = OL_INTERNAL_BY_DISPLAY.get(display);
  if (!OL_JUMP_TARGET_INTERNALS.includes(jumpTargetInternal)) {
    throw new AppError('Move To Stage must be one of: Stage 3, Stage 4, Stage 5');
  }

  if (r === 'Client to Client') {
    const clientName = safeStr(newClientName).trim();
    if (!clientName) throw new AppError('New Client Name is required');
    const arrival = safeStr(arrivalDate).trim();
    return {
      reason: r, newClientName: clientName, clientScope: '', arrivalDate: arrival,
      remarks: rmk, commentType: '', date: d, jumpTargetInternal, newOrderNo: '',
      ..._optionalMoveProof(proofFileUrl, proofPending)
    };
  }

  // 'Other' — explicit request 2026-10-30 ("other add the only remaks"):
  // Comment/Type is no longer required (still accepted if given, just
  // optional now), matching Purchased's own exemption from the STAGE-8/DO
  // gate above (see _skipsStage8Gate) — a container moved for some other
  // reason entirely, with nothing on file for it either, can still move
  // with just a Remarks note and a destination.
  const ct = safeStr(commentType).trim();
  return {
    reason: r, newClientName: '', clientScope: '', arrivalDate: '',
    remarks: rmk, commentType: ct, date: d, jumpTargetInternal, newOrderNo: '',
    ..._optionalMoveProof(proofFileUrl, proofPending)
  };
}

function _moveColumnValues(shaped, userEmail, stamp) {
  /* When the proof upload was deferred to the pending-upload worker, this
     move must NOT write the proof cell at all — not even blank. The worker
     patches that exact cell as soon as Drive accepts the file, and the two
     writes race: blanking it here could land AFTER the worker's patch and
     wipe the URL it just recovered. Leaving the key out entirely means the
     cell keeps whatever is there and the worker is the only writer.

     An ABSENT proofFileUrl (undefined, not '') is left alone for the same
     reason. The only caller that shapes a move by hand rather than through
     _prepareMoveToStage is checkPendingClientToClientMoves, finalizing a
     Client to Client draft — and since 2026-12-09 that draft can carry its
     own proof file, written to this very cell at draft time. Writing
     `undefined` there (the old behaviour) would have erased it at the
     moment the move went live. '' still clears, deliberately: that is a
     caller saying "no proof", not a caller saying nothing. */
  const proofCell = (shaped.proofPending || shaped.proofFileUrl === undefined)
    ? {}
    : { [OL_MOVE_PROOF_FILE_COL]: shaped.proofFileUrl };
  return {
    [OL_MOVE_NEW_ORDER_NO_COL]: shaped.newOrderNo,
    ...proofCell,
    [OL_MOVE_REASON_COL]: shaped.reason,
    [OL_MOVE_NEW_CLIENT_COL]: shaped.newClientName,
    [OL_MOVE_CLIENT_SCOPE_COL]: shaped.clientScope,
    [OL_MOVE_ARRIVAL_DATE_COL]: shaped.arrivalDate,
    [OL_MOVE_REMARKS_COL]: shaped.remarks,
    [OL_MOVE_BY_COL]: userEmail || '',
    [OL_MOVE_TIMESTAMP_COL]: stamp,
    [OL_MOVE_COMMENT_TYPE_COL]: shaped.commentType,
    [OL_MOVE_DATE_COL]: shaped.date,
    [OL_MOVE_JUMP_TARGET_COL]: shaped.jumpTargetInternal != null ? String(shaped.jumpTargetInternal) : ''
  };
}

/**
 * Server-side twin of the frontend's `fmsFound` gate (StageDetailModal.jsx's
 * MoveToStageSection) — explicit, twice-confirmed request 2026-09-24: the UI
 * disabling the form is a convenience, not the real check, so the write path
 * itself must refuse a Move To Stage until a real STAGE-8 movement record
 * has actually been found for this container. Same matcher
 * (getMatchedFmsForContainer -> matchRow) the FMS status dots and the
 * frontend gate both already use, so backend and UI can never disagree about
 * "found" vs "not found".
 *
 * Fails CLOSED, not open, on a read error — unlike a typical best-effort FMS
 * read elsewhere in this file, the whole point here is a POSITIVE
 * confirmation gate: "STAGE-8 not checked" and "STAGE-8 read failed" are
 * both just "not confirmed found", so both must block the same as a genuine
 * not-found, never silently let the write through.
 */
async function _assertStage8MovementFound(containerNo, clientName) {
  let fms;
  try {
    fms = await getMatchedFmsForContainer(containerNo, clientName);
  } catch (e) {
    throw new AppError('Could not confirm a STAGE-8 movement record for this container — try again once the FMS check succeeds.');
  }
  if (!fms?.movement) {
    throw new AppError('No STAGE-8 movement record found for this container yet — Move To Stage stays locked until one is fetched.');
  }
}

/**
 * Reason = "Purchased" (the container was sold outright, never transported
 * onward) is exempt from the STAGE-8 gate above — explicit request
 * 2026-10-30 ("sale container... not any condition"). A sold container
 * structurally never gets a real STAGE-8 movement record (there is no
 * transport event to match), so enforcing that gate for this one reason
 * made it unreachable for the exact containers it exists for.
 *
 * Reason = "Other" is ALSO exempt — explicit follow-up request the same
 * day ("other add the only remaks"): a genuinely miscellaneous move, with
 * nothing on file for it either, shouldn't be blocked on a STAGE-8 match
 * that may never come.
 *
 * Reason = "Client Scope" is ALSO exempt — explicit request 2026-12-08
 * ("add the client scope", with a screenshot of the Reason dropdown showing
 * only Purchased/Other on a container with no DO Number). The frontend now
 * offers Client Scope with no DO on file (MoveToStageSection's own
 * reasonOptions), so this gate had to move with it: left in place it would
 * have accepted the selection in the UI and then refused the write here,
 * which is the worst of both. Client to Client is the ONLY reason still
 * gated — and it was never gated on STAGE-8 either (see this function's
 * only caller's own doc comment); what it needs is its DO Number, because
 * that number is what the background job matches against STAGE-8 later to
 * finalize the jump. Client Scope has no such deferred match: it jumps
 * immediately on submit, so there is nothing for a STAGE-8 record to
 * confirm. Note this leaves _skipsStage8Gate true for every reason except
 * Client to Client — kept as a named predicate rather than inverted,
 * because which reasons are exempt is the thing that keeps changing. */
function _skipsStage8Gate(reason) {
  // 'Location Change' added 2026-12-08 — a relocation has no STAGE-8
  // movement of its own to match, same structural reason as Purchased.
  return reason === 'Purchased' || reason === 'Other' || reason === 'Client Scope'
    || reason === 'Location Change';
}

/**
 * Manual alternate-disposition move for Transportation (internal stage 6) —
 * a direct client-to-client transfer, or some other movement type — that
 * needs to skip whatever normally sits between Transportation and its real
 * destination stage.
 *
 * GATED ON STAGE-8 BEING FOUND, not absent — explicit, twice-confirmed
 * request 2026-09-24 (a deliberate reversal of this feature's original
 * framing, which was "for containers with no STAGE-8 record at all"): this
 * function REJECTS the move unless a real STAGE-8 movement record has
 * already been matched for this container+client (see
 * _assertStage8MovementFound just above).
 *
 * REDESIGNED AGAIN THE SAME DAY for Reason = "Client to Client" specifically
 * (explicit follow-up request): that reason no longer submits through this
 * function's instant-jump path at all — see
 * saveOffLeaseMoveToStageClientToClientPending instead, which only records a
 * DRAFT (holding a manually-entered DO Number) and leaves the container
 * genuinely pending in Transportation until a background check matches that
 * DO against STAGE-8, at which point IT calls the exact same
 * _moveColumnValues shape this function writes below to finalize the jump.
 * This function and its Stage-8-found gate remain exactly as before for
 * Reason = "Client Scope" / "Other" — unaffected by the redesign, still
 * instant, still requiring STAGE-8 to already be found.
 *
 * All three reasons record moveToStage (a DISPLAY stage number: 3, 4 or 5) as
 * the container's real destination stage (Gate In / Inspection / Billing)
 * plus a Date, and the record appears there directly — see _jumpSkipsStage's
 * doc comment — without being forced through whatever sits between
 * Transportation and that stage in the normal sequence.
 *
 * Reason = "Client to Client" additionally captures a New Client Name and an
 * optional Arrival Date (when the container reached the new client, separate
 * from Date above, which is when the move itself was decided/recorded).
 * Reason = "Client Scope" additionally captures a free-text Scope. Reason =
 * "Other" additionally captures a free-text Comment / Type.
 *
 * LIVE path — writes the real Google Sheet and logs the audit-trail entry
 * (offleaseMoveHistory.service.js). Called directly by nothing in this app
 * except the outbox replay of the Fast path below; kept as a genuine,
 * independently-callable function (not inlined into the replay registry)
 * for the same reason saveOffLeaseStage is: this IS the source of truth the
 * fast path's Mongo patch is a preview of. The history log is written HERE,
 * not in the fast path, for the same reason saveOffLeaseStage (not its fast
 * path) sends the Stage 4 quotation email — a side effect belongs on the
 * one write the outbox guarantees runs, not on the instant preview.
 */
export async function saveOffLeaseMoveToStage(containerNo, payload = {}, userEmail, knownRow) {
  await checkActionPermission(`offlease${OL_STAGE2_INTERNAL}`, userEmail);
  const shaped = _prepareMoveToStage(payload);

  return withSheetLock(OL_SHEET, async () => {
    if (!containerNo || String(containerNo).trim() === '') throw new AppError('Container number is required');
    await _ensureOffLeaseSheet();
    const { rows } = await getSheetData(OL_SHEET);
    const rn = _resolveOlRow(rows, containerNo, knownRow);
    if (rn === -1) throw new AppError(`Not found: ${containerNo}`);

    const row = rows[rn - 2] || [];
    if (_isMovedOut(row)) return 'ALREADY_PROCESSED';
    if (!_skipsStage8Gate(shaped.reason)) await _assertStage8MovementFound(containerNo, safeStr(row[5]));

    const stamp = dmyTime(new Date());
    const values = _moveColumnValues(shaped, userEmail, stamp);
    const cellUpdates = Object.entries(values).map(([col, val]) => ({
      range: `'${OL_SHEET}'!${colLetter(Number(col))}${rn}`, values: [[val]]
    }));
    await batchUpdateValues(cellUpdates);

    // Mirror into Mongo immediately — same best-effort reasoning as
    // saveOffLeaseStage's own mirror block just above.
    try {
      const patch = {};
      for (const [col, val] of Object.entries(values)) patch[`row.${col}`] = val;
      const r = await getCollection(OL_SHEET).updateOne({ key: `row_${rn - 2}` }, { $set: patch });
      if (!r.matchedCount) console.warn(`[OL-MOVE] mirror row_${rn - 2} not found for ${containerNo} — next reconcile will pick it up`);
    } catch (e) {
      console.error('[OL-MOVE] mirror update failed (reconcile will correct):', e?.message || e);
    }

    try {
      await addMoveHistoryEntry({
        containerNo, leaseId: safeStr(row[1]), clientName: safeStr(row[5]),
        event: 'MOVED', reason: shaped.reason, commentType: shaped.commentType, remarks: shaped.remarks, date: shaped.date,
        fromStage: stageCaption(OL_STAGE2_INTERNAL),
        toStage: stageCaption(shaped.jumpTargetInternal),
        by: userEmail
      });
    } catch (e) {
      console.error('[OL-MOVE] history log failed (non-fatal):', e?.message || e);
    }

    return 'OK';
  });
}

/**
 * Mongo-first fast path — same shape and trade-off as saveOffLeaseStageFast:
 * patches Mongo directly so the container drops out of Stage 2's queue and
 * into its chosen destination stage's queue instantly, then enqueues a
 * replay of the live function above to make the same change
 * on the real Google Sheet a few seconds later. This is the entry point the
 * controller calls. Does not itself log the audit-trail entry — see the live
 * function's doc comment for why.
 */
export async function saveOffLeaseMoveToStageFast(containerNo, payload = {}, userEmail, knownRow) {
  // DATA_SOURCE=central: no mirror/outbox split — run the authoritative write directly.
  if (isCentral()) return saveOffLeaseMoveToStage(containerNo, payload, userEmail, knownRow);
  await checkActionPermission(`offlease${OL_STAGE2_INTERNAL}`, userEmail);
  const shaped = _prepareMoveToStage(payload);
  if (!containerNo || String(containerNo).trim() === '') throw new AppError('Container number is required');

  const docs = await getMongoRowsWithKeys(OL_SHEET);
  const found = _resolveOlMongoDoc(docs, containerNo, knownRow);
  if (!found) throw new AppError(`Not found: ${containerNo}`);
  if (_isMovedOut(found.row)) return 'ALREADY_PROCESSED';
  if (!_skipsStage8Gate(shaped.reason)) await _assertStage8MovementFound(containerNo, safeStr(found.row[5]));

  const stamp = dmyTime(new Date());
  const values = _moveColumnValues(shaped, userEmail, stamp);
  const patch = {};
  for (const [col, val] of Object.entries(values)) patch[`row.${col}`] = val;

  await getCollection(OL_SHEET).updateOne({ key: found.key }, { $set: { ...patch, updatedAt: new Date() } });
  const resolvedRow = knownRow ?? (parseInt(found.key.replace('row_', ''), 10) + 2);
  await enqueueSheetReplay('offlease.saveOffLeaseMoveToStage', [containerNo, payload, userEmail, resolvedRow], { actor: userEmail });

  return 'OK';
}

/** Validates + shapes a "Client to Client" PENDING submission — the new
 *  DO-first flow, explicit request 2026-09-24. Pure (no I/O), same reasoning
 *  as _prepareMoveToStage. `moveToStage` reuses that SAME destination
 *  validation (Stage 3/4/5 — Gate In/Inspection/Final Billing) — the pending
 *  draft already records where this container will actually land once
 *  STAGE-8 confirms it, so checkPendingClientToClientMoves has nothing left
 *  to ask the user for at finalize time. */
function _prepareCtcPending({ doNumber, newClientName, remarks, date, moveToStage, proofFileUrl, proofPending }) {
  const doNo = safeStr(doNumber).trim();
  if (!doNo) throw new AppError('DO Number is required');
  const clientName = safeStr(newClientName).trim();
  if (!clientName) throw new AppError('New Client Name is required');
  const d = safeStr(date).trim();
  if (!d) throw new AppError('Date is required');
  const display = parseInt(moveToStage, 10);
  const jumpTargetInternal = OL_INTERNAL_BY_DISPLAY.get(display);
  if (!OL_JUMP_TARGET_INTERNALS.includes(jumpTargetInternal)) {
    throw new AppError('Move To Stage must be one of: Stage 3, Stage 4, Stage 5');
  }
  /* Optional proof file (2026-12-09, "sab file mai de do haa yah wala").
     Stored straight into OL_MOVE_PROOF_FILE_COL at DRAFT time even though
     the move itself is not live yet — there is no pending-side column for
     it and none is needed: getOffLeaseStageDetail only surfaces that cell
     inside `_move`, which the UI reads only once _move.active is true, so
     an early write stays invisible until the DO matches STAGE-8 and the
     move goes live. _isMovedOut keys off the Reason column alone, so
     filling this one cannot finalize anything by accident. */
  return {
    doNo, clientName, remarks: safeStr(remarks).trim(), date: d, jumpTargetInternal,
    ..._optionalMoveProof(proofFileUrl, proofPending)
  };
}

/**
 * Stage 2's "Client to Client" — the DO-first flow, explicit request
 * 2026-09-24 (see OL_CTC_PENDING_*_COL's own doc comment in
 * olHeaders.generated.js for the full design). Records a DRAFT only: the
 * real OL_MOVE_* columns stay untouched, so _isMovedOut(row) stays false and
 * the container keeps showing in Transportation's own pending queue,
 * labelled "Client to Client — Stage 8 Fetch Pending (DO: ...)" — see
 * FmsDots in StagePageBase.jsx. checkPendingClientToClientMoves (below) is
 * what actually executes the jump, once the DO Number entered here matches a
 * real STAGE-8 movement.
 *
 * Live-only (no separate Fast/Mongo-first path) — same reasoning as
 * saveOffLeaseApprovalClientToClient: a much lower-frequency action than the
 * instant Client Scope/Other jumps, not worth a second code path to keep in
 * sync. Does patch the Mongo mirror immediately below, though, so the
 * submitting user sees their own draft without waiting on the 5-minute
 * reconcile.
 */
export async function saveOffLeaseMoveToStageClientToClientPending(containerNo, payload = {}, userEmail, knownRow) {
  await checkActionPermission(`offlease${OL_STAGE2_INTERNAL}`, userEmail);
  const shaped = _prepareCtcPending(payload);

  return withSheetLock(OL_SHEET, async () => {
    if (!containerNo || String(containerNo).trim() === '') throw new AppError('Container number is required');
    await _ensureOffLeaseSheet();
    const { rows } = await getSheetData(OL_SHEET);
    const rn = _resolveOlRow(rows, containerNo, knownRow);
    if (rn === -1) throw new AppError(`Not found: ${containerNo}`);

    const row = rows[rn - 2] || [];
    if (_isMovedOut(row)) return 'ALREADY_PROCESSED';

    const stamp = dmyTime(new Date());
    const values = {
      [OL_CTC_PENDING_DO_COL]: shaped.doNo,
      [OL_CTC_PENDING_NEW_CLIENT_COL]: shaped.clientName,
      [OL_CTC_PENDING_REMARKS_COL]: shaped.remarks,
      [OL_CTC_PENDING_DATE_COL]: shaped.date,
      [OL_CTC_PENDING_TARGET_COL]: String(shaped.jumpTargetInternal),
      [OL_CTC_PENDING_BY_COL]: userEmail || '',
      [OL_CTC_PENDING_TIMESTAMP_COL]: stamp,
      /* Optional proof file (2026-12-09). Omitted entirely — not blanked —
         when the upload was deferred to the pending-upload worker, because
         that worker owns the cell and this write would race it. Same rule
         as _moveColumnValues. */
      ...(shaped.proofPending ? {} : { [OL_MOVE_PROOF_FILE_COL]: shaped.proofFileUrl })
    };
    const cellUpdates = Object.entries(values).map(([col, val]) => ({
      range: `'${OL_SHEET}'!${colLetter(Number(col))}${rn}`, values: [[val]]
    }));
    await batchUpdateValues(cellUpdates);

    try {
      const patch = {};
      for (const [col, val] of Object.entries(values)) patch[`row.${col}`] = val;
      await getCollection(OL_SHEET).updateOne({ key: `row_${rn - 2}` }, { $set: { ...patch, updatedAt: new Date() } });
    } catch (e) {
      console.error('[OL-CTC-PENDING] mirror patch failed (reconcile will correct):', e?.message || e);
    }

    return 'OK';
  });
}

/** Mongo-first twin of saveOffLeaseMoveToStageClientToClientPending — patches
 * the mirror instantly and queues the real sheet write, so a live Sheets
 * quota hiccup never aborts this form submission. */
export async function saveOffLeaseMoveToStageClientToClientPendingFast(containerNo, payload = {}, userEmail, knownRow) {
  await checkActionPermission(`offlease${OL_STAGE2_INTERNAL}`, userEmail);
  const shaped = _prepareCtcPending(payload);
  if (!containerNo || String(containerNo).trim() === '') throw new AppError('Container number is required');

  const docs = await getMongoRowsWithKeys(OL_SHEET);
  const found = _resolveOlMongoDoc(docs, containerNo, knownRow);
  if (!found) throw new AppError(`Not found: ${containerNo}`);
  if (_isMovedOut(found.row)) return 'ALREADY_PROCESSED';

  const stamp = dmyTime(new Date());
  const values = {
    [OL_CTC_PENDING_DO_COL]: shaped.doNo,
    [OL_CTC_PENDING_NEW_CLIENT_COL]: shaped.clientName,
    [OL_CTC_PENDING_REMARKS_COL]: shaped.remarks,
    [OL_CTC_PENDING_DATE_COL]: shaped.date,
    [OL_CTC_PENDING_TARGET_COL]: String(shaped.jumpTargetInternal),
    [OL_CTC_PENDING_BY_COL]: userEmail || '',
    [OL_CTC_PENDING_TIMESTAMP_COL]: stamp,
    // Mirrors the live twin above, proof cell included — see its comment.
    ...(shaped.proofPending ? {} : { [OL_MOVE_PROOF_FILE_COL]: shaped.proofFileUrl })
  };
  const patch = {};
  for (const [col, val] of Object.entries(values)) patch[`row.${col}`] = val;

  await getCollection(OL_SHEET).updateOne({ key: found.key }, { $set: { ...patch, updatedAt: new Date() } });
  const resolvedRow = knownRow ?? (parseInt(found.key.replace('row_', ''), 10) + 2);
  await enqueueSheetReplay('offlease.saveOffLeaseMoveToStageClientToClientPending', [containerNo, payload, userEmail, resolvedRow], { actor: userEmail });

  return 'OK';
}

/**
 * Background check for Transportation's "Client to Client" pending drafts —
 * explicit request 2026-09-24. Scans every Off-Lease Tracking row with a
 * pending DO Number (OL_CTC_PENDING_DO_COL) and no real move yet
 * (!_isMovedOut), and for each one, checks whether STAGE-8 now has a
 * matching movement (getStage8MovementByDo). Once found, copies the draft
 * into the real OL_MOVE_* columns via the same shape saveOffLeaseMoveToStage
 * itself writes — THIS is what actually executes the jump, removing the
 * container from Transportation's pending queue and landing it on its
 * pre-chosen destination stage (Gate In / Inspection / Final Billing), plus
 * logs the same MOVED audit-trail entry a normal Move To Stage would.
 *
 * Registered on a cron alongside the other STAGE-8/9/10-dependent jobs
 * (jobs/index.js) — same 5-minute cadence as the Sheets<->Mongo reconcile
 * this depends on, since a DO typed in today can only ever match a STAGE-8
 * row that reconcile has already pulled in.
 *
 * Best-effort per row: one row's STAGE-8 read or write failure must never
 * stop the rest of the batch from being checked.
 */
export async function checkPendingClientToClientMoves() {
  const { rows } = await getSheetDataFromMongo(OL_SHEET);
  let checked = 0, finalized = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row[0] || String(row[0]).trim() === '') continue;
    if (_isMovedOut(row)) continue;
    const doNo = safeStr(row[OL_CTC_PENDING_DO_COL]).trim();
    if (!doNo) continue;
    checked++;

    try {
      const movement = await getStage8MovementByDo(doNo);
      if (!movement) continue;

      const rn = i + 2;
      const containerNo = safeStr(row[0]);
      const shaped = {
        reason: 'Client to Client',
        newClientName: safeStr(row[OL_CTC_PENDING_NEW_CLIENT_COL]),
        clientScope: '',
        arrivalDate: '',
        remarks: safeStr(row[OL_CTC_PENDING_REMARKS_COL]),
        commentType: '',
        date: safeStr(row[OL_CTC_PENDING_DATE_COL]),
        jumpTargetInternal: parseInt(safeStr(row[OL_CTC_PENDING_TARGET_COL]), 10)
      };
      const userEmail = safeStr(row[OL_CTC_PENDING_BY_COL]);
      const stamp = dmyTime(new Date());
      const values = _moveColumnValues(shaped, userEmail, stamp);
      const cellUpdates = Object.entries(values).map(([col, val]) => ({
        range: `'${OL_SHEET}'!${colLetter(Number(col))}${rn}`, values: [[val]]
      }));
      await batchUpdateValues(cellUpdates);

      try {
        const patch = {};
        for (const [col, val] of Object.entries(values)) patch[`row.${col}`] = val;
        await getCollection(OL_SHEET).updateOne({ key: `row_${rn - 2}` }, { $set: { ...patch, updatedAt: new Date() } });
      } catch (e) {
        console.error('[OL-CTC-PENDING] finalize mirror patch failed (reconcile will correct):', e?.message || e);
      }

      try {
        await addMoveHistoryEntry({
          containerNo, leaseId: safeStr(row[1]), clientName: safeStr(row[5]),
          event: 'MOVED', reason: shaped.reason, commentType: shaped.commentType, remarks: shaped.remarks, date: shaped.date,
          fromStage: stageCaption(OL_STAGE2_INTERNAL),
          toStage: stageCaption(shaped.jumpTargetInternal),
          by: userEmail || 'system (auto — STAGE-8 confirmed)'
        });
      } catch (e) {
        console.error('[OL-CTC-PENDING] history log failed (non-fatal):', e?.message || e);
      }

      finalized++;
      console.log(`[OL-CTC-PENDING] Finalized ${containerNo} — DO ${doNo} matched STAGE-8, moved to ${stageCaption(shaped.jumpTargetInternal)}`);
    } catch (e) {
      console.error(`[OL-CTC-PENDING] check failed for row ${i + 2} (will retry next cycle):`, e?.message || e);
    }
  }

  /* Second pass, same cycle: retries the Transportation re-fetch for a row
   * already Sent Back to Stage 2 (saveOffLeaseSendBack) whose FMS booking
   * wasn't there yet at send-back time — see that function's own doc comment
   * for why the New Client Name column (291) is deliberately left behind as
   * this retry's marker even though the move itself is no longer "active".
   * Stops retrying once the DO Number column (48) is filled, whether from
   * this retry or a later manual entry — no separate "done" flag needed. */
  let refetched = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row[0] || String(row[0]).trim() === '') continue;
    if (_isMovedOut(row)) continue;
    const newClientName = safeStr(row[OL_MOVE_NEW_CLIENT_COL]).trim();
    if (!newClientName) continue;
    if (safeStr(row[48]).trim()) continue; // Transportation DO Number already populated

    try {
      const rn = i + 2;
      const containerNo = safeStr(row[0]);
      const found = await _populateTransportationFromClientToClientLease(rn, row, containerNo, newClientName, 'system (auto — retry)');
      if (found) {
        refetched++;
        console.log(`[OL-CTC-PENDING] Re-fetched Transportation data for ${containerNo} (Client to Client send-back retry)`);
      }
    } catch (e) {
      console.error(`[OL-CTC-PENDING] send-back re-fetch retry failed for row ${i + 2} (will retry next cycle):`, e?.message || e);
    }
  }

  console.log(`[OL-CTC-PENDING] Cycle complete — checked ${checked}, finalized ${finalized}, send-back re-fetches ${refetched}`);
  return { checked, finalized, refetched };
}

/**
 * EVERY SEND-BACK, WHATEVER STAGE IT CAME FROM, GETS A DATED ENTRY.
 *
 * Explicit request 2026-12-14: "jo bhi stage se send back hota hai uska bhi
 * date store hona chhaiye hai mango db and sheet pe".
 *
 * Before this the picture was uneven. Some send-backs stamped a date on
 * their own stage's columns (Stage 1A's Intimation Approval Timestamp,
 * Stage 4A's and 4.5's own timestamp columns, SD Refunds' date column);
 * others left no date at all — "Move To Stage" send-back CLEARS the move
 * columns, Billing's send-back only writes two remark cells, and the Hold /
 * Dispute release clears the hold columns outright. On those paths the
 * moment was simply gone — and a stage-column stamp is overwritten by the
 * next decision on that row anyway, so even where one existed it recorded
 * the CURRENT state, never a history.
 *
 * So every path now also appends one SENT_BACK row to the append-only Move
 * History, which addMoveHistoryEntry writes to BOTH stores in a single
 * call: appendRow to the Off-Lease Move History sheet, appendMongoMirrorRow
 * to its Mongo mirror. That is the "mongo db and sheet pe" this was asked
 * with, without widening a tracking sheet already 424 columns across, and
 * it survives the very clearing that used to destroy the evidence.
 *
 * The "at" argument is the moment the user actually clicked, threaded down
 * from the Fast path — NOT the moment this runs. Every one of these actions
 * writes to Mongo immediately and is replayed onto the sheet later by the
 * outbox worker, and during a Sheets quota outage that replay can run hours
 * behind. See addMoveHistoryEntry's own doc comment for that argument.
 *
 * Best-effort on purpose, like every addMoveHistoryEntry call site: a
 * logging failure must never roll back a send-back already written. The
 * cost of a failure is one record reading "—", which is the honest answer
 * when the moment genuinely was not recorded.
 */
async function _logOffLeaseSendBack({ row, containerNo, fromStage, toStage, reason, remarks, by, at }) {
  try {
    const r = row || [];
    await addMoveHistoryEntry({
      containerNo: safeStr(r[0]) || containerNo,
      leaseId: safeStr(r[1]),
      clientName: safeStr(r[5]),
      event: 'SENT_BACK',
      reason: reason || '',
      commentType: '',
      remarks: remarks || '',
      date: '',
      fromStage: fromStage || '',
      toStage: toStage || '',
      by,
      at
    });
  } catch (e) {
    console.error('[OL-SEND-BACK] history log failed (non-fatal):', e?.message || e);
  }
}

/**
 * Reverses an active "Move To Stage" jump — either reason, both set a
 * destination stage now. Clears the live move-state columns, which is what
 * naturally makes the record reappear in Stage 2's own pending queue again
 * (see _isMovedOut/_jumpTargetInternal) — no duplicate record is created,
 * this is the SAME row. The permanent audit trail is untouched (a new
 * SENT_BACK entry is appended alongside the earlier MOVED one, neither is
 * ever deleted).
 *
 * Permission is normally checked against the stage being sent back FROM (the
 * one the caller is currently looking at, since that's what they need edit
 * rights on to act from it) rather than Stage 2's own — deliberately
 * different from saveOffLeaseMoveToStage above. "Client to Client" adds a
 * fallback: it may also be actioned from Billing's own permission when the
 * jump's original target permission is missing — see canSendBackHere's own
 * extension in getOffLeaseStageDetail for why (a CTC row can progress past
 * its jump target and only become actionable again once it reaches Billing).
 *
 * "Client to Client" ALSO — explicit request 2026-09-24, confirmed live on
 * SJKU4000104/GRMU5181208 — re-fetches this container's real transport data
 * from FMS and populates Stage 2's Transportation columns with it before
 * returning, since by the time one of these needs sending back its Stage 8
 * booking has usually already been made (see
 * _populateTransportationFromClientToClientLease's own doc comment for why
 * the ordinary FMS lookups never surface it). The Move To Stage "New Client
 * Name" column (291) is deliberately the ONE move column left uncleared for
 * this reason — not because it still means anything as a "live" field
 * (_isMovedOut only ever checks the Reason column, 290, so the row still
 * counts as sent back), but so checkPendingClientToClientMoves' own
 * extension can retry this same re-fetch later if FMS doesn't have the
 * booking yet at send-back time.
 */
export async function saveOffLeaseSendBack(containerNo, userEmail, knownRow, sentBackAtIso = '') {
  return withSheetLock(OL_SHEET, async () => {
    if (!containerNo || String(containerNo).trim() === '') throw new AppError('Container number is required');
    await _ensureOffLeaseSheet();
    const { rows } = await getSheetData(OL_SHEET);
    const rn = _resolveOlRow(rows, containerNo, knownRow);
    if (rn === -1) throw new AppError(`Not found: ${containerNo}`);

    const row = rows[rn - 2] || [];
    const jumpTarget = _jumpTargetInternal(row);
    if (jumpTarget == null) throw new AppError('This record was not moved via Move To Stage — nothing to send back.');
    const priorReason = safeStr(row[OL_MOVE_REASON_COL]);
    const isCtc = priorReason === 'Client to Client';
    if (!(await userHasAction(userEmail, `offlease${jumpTarget}`))) {
      await checkActionPermission(`offlease${isCtc ? OL_BILLING_INTERNAL : jumpTarget}`, userEmail);
    }

    const priorNewClientName = safeStr(row[OL_MOVE_NEW_CLIENT_COL]);
    const priorCommentType = safeStr(row[OL_MOVE_COMMENT_TYPE_COL]);
    const priorRemarks = safeStr(row[OL_MOVE_REMARKS_COL]);
    const priorDate = safeStr(row[OL_MOVE_DATE_COL]);

    const colsToClear = isCtc ? OL_MOVE_ALL_COLS.filter((c) => c !== OL_MOVE_NEW_CLIENT_COL) : OL_MOVE_ALL_COLS;
    const cellUpdates = colsToClear.map((c) => ({ range: `'${OL_SHEET}'!${colLetter(c)}${rn}`, values: [['']] }));
    await batchUpdateValues(cellUpdates);

    try {
      const patch = {};
      for (const c of colsToClear) patch[`row.${c}`] = '';
      const r = await getCollection(OL_SHEET).updateOne({ key: `row_${rn - 2}` }, { $set: patch });
      if (!r.matchedCount) console.warn(`[OL-MOVE] mirror row_${rn - 2} not found for ${containerNo} — next reconcile will pick it up`);
    } catch (e) {
      console.error('[OL-MOVE] mirror update failed (reconcile will correct):', e?.message || e);
    }

    /* "at" added 2026-12-14 — this entry existed already, but was stamped
       whenever the replay happened to run rather than when the send-back
       was actually done. The same correction is applied on every other
       path; see _logOffLeaseSendBack. The "date" field keeps carrying the
       ORIGINAL move's own date, which is a different thing from when that
       move was reversed, so it is left exactly as it was. */
    try {
      await addMoveHistoryEntry({
        containerNo, leaseId: safeStr(row[1]), clientName: safeStr(row[5]),
        event: 'SENT_BACK', reason: priorReason, commentType: priorCommentType, remarks: priorRemarks, date: priorDate,
        fromStage: stageCaption(jumpTarget), toStage: stageCaption(OL_STAGE2_INTERNAL),
        by: userEmail, at: sentBackAtIso
      });
    } catch (e) {
      console.error('[OL-MOVE] history log failed (non-fatal):', e?.message || e);
    }

    if (isCtc && priorNewClientName) {
      const merged = row.slice();
      for (const c of colsToClear) merged[c] = '';
      const found = await _populateTransportationFromClientToClientLease(rn, merged, containerNo, priorNewClientName, userEmail);
      return found ? 'OK_FMS_POPULATED' : 'OK_FMS_NOT_FOUND';
    }

    return 'OK';
  });
}

/** Mongo-first fast path for Send Back — same trade-off as the other Fast
 *  paths in this file. Clears the same columns saveOffLeaseSendBack does
 *  (leaving 291 alone for a "Client to Client" row — see that function's own
 *  doc comment) for instant list feedback; the queued replay runs the real
 *  function above, which is what actually performs the FMS re-fetch — this
 *  path only ever clears columns, never populates from FMS itself. */
export async function saveOffLeaseSendBackFast(containerNo, userEmail, knownRow) {
  // DATA_SOURCE=central: no mirror/outbox split — run the authoritative write directly.
  if (isCentral()) return saveOffLeaseSendBack(containerNo, userEmail, knownRow);
  if (!containerNo || String(containerNo).trim() === '') throw new AppError('Container number is required');

  const docs = await getMongoRowsWithKeys(OL_SHEET);
  const found = _resolveOlMongoDoc(docs, containerNo, knownRow);
  if (!found) throw new AppError(`Not found: ${containerNo}`);

  const jumpTarget = _jumpTargetInternal(found.row);
  if (jumpTarget == null) throw new AppError('This record was not moved via Move To Stage — nothing to send back.');
  const isCtc = safeStr(found.row[OL_MOVE_REASON_COL]) === 'Client to Client';
  if (!(await userHasAction(userEmail, `offlease${jumpTarget}`))) {
    await checkActionPermission(`offlease${isCtc ? OL_BILLING_INTERNAL : jumpTarget}`, userEmail);
  }

  const colsToClear = isCtc ? OL_MOVE_ALL_COLS.filter((c) => c !== OL_MOVE_NEW_CLIENT_COL) : OL_MOVE_ALL_COLS;
  const patch = {};
  for (const c of colsToClear) patch[`row.${c}`] = '';

  await getCollection(OL_SHEET).updateOne({ key: found.key }, { $set: { ...patch, updatedAt: new Date() } });
  const resolvedRow = knownRow ?? (parseInt(found.key.replace('row_', ''), 10) + 2);
  /* The real moment of the send-back, carried into the replay so the Move
     History records when the user clicked and not when the queue drained.
     A deployment still running the 3-argument version simply ignores the
     extra argument and falls back to append time — exactly what it does
     today — so this is safe to ship in either order. */
  await enqueueSheetReplay('offlease.saveOffLeaseSendBack', [containerNo, userEmail, resolvedRow, new Date().toISOString()], { actor: userEmail });

  return 'OK';
}

/* =============================================
   HOLD (Stage 1 — Intimation) + SEND BACK TO STAGE 1
============================================= */

/** Appended columns (olHeaders.generated.js), same fixed-literal convention
 *  as the Move To Stage columns just above — picked past the end of every
 *  real sheet column (and past the Move To Stage block, 290-299) so neither
 *  feature can ever collide with real data or with each other.
 *
 *  Holding a record never touches any of its real Stage 1 fields — the
 *  status column stays blank, exactly like any other still-pending Stage 1
 *  row. These two columns are the ONLY thing that changes, which is also
 *  all Send Back To Stage 1 clears — same row, no duplicate ever created. */
export const OL_HOLD_TIMESTAMP_COL = 300;
const OL_HOLD_BY_COL = 301;
const OL_HOLD_REMARKS_COL = 302;
const OL_HOLD_ALL_COLS = [OL_HOLD_TIMESTAMP_COL, OL_HOLD_BY_COL, OL_HOLD_REMARKS_COL];

export function _isOnHold(row) {
  return safeStr(row[OL_HOLD_TIMESTAMP_COL]).trim() !== '';
}

/**
 * DISPUTE — explicit request 2026-12-08 ("HOLD AND DISPUTE BUTTON DEO SAB
 * KO, WOH HOLD WALE STAGE MAI DIKHEGA"): a second "park this record"
 * reason alongside Hold, available from EVERY stage, and surfacing in the
 * same Hold view rather than a tab of its own.
 *
 * Deliberately a separate column trio rather than a flag on Hold: the two
 * mean different things to the business (parked by us vs. contested with
 * the client) and both need their own who/when/why, which one set of
 * columns could not carry if a record were ever disputed after being held.
 *
 * Columns 419-421.
 *
 * BUG FOUND AND FIXED 2026-12-08, BEFORE ANY WRITE: these were first put at
 * 418-420 on the strength of OL_HEADERS.length being 418 (i.e. "0..417 is
 * the sheet") plus no *_COL constant in this file exceeding 417. Both
 * signals were true and both were WRONG — the LIVE sheet is 419 columns
 * wide and column 418 is a real, populated one, "Insp + Machine Estimate
 * Total (incl. Technician Cost)", filled on 112 of 112 rows. It simply
 * isn't in the generated OL_HEADERS, so neither check could see it.
 *
 * The symptom was immediate and total: _isOnDispute read 418, found a value
 * on nearly every row, _isParked therefore returned true for nearly every
 * row, and EVERY stage's pending queue emptied to zero while the Hold view
 * filled with 20 records that were never held. Nothing was written, so
 * nothing needed repairing — but it is exactly the collision
 * OL_VR_NUMBER_COL's own doc comment warns about, and the lesson is that
 * OL_HEADERS.length is not evidence about the live sheet's width.
 *
 * 419 is the true first free column: verified directly against the live
 * sheet, where 419+ have no header and no data on any row. These extend
 * the sheet past its current width, so every writer calls
 * ensureColumnCount first.
 */
const OL_DISPUTE_TIMESTAMP_COL = 419;
const OL_DISPUTE_BY_COL = 420;
const OL_DISPUTE_REMARKS_COL = 421;

/**
 * "Billing multiple" — the shared batch code (B0001, B0002, …) written onto
 * EVERY container row covered by one bulk SD Refund submission, so a group
 * that was refunded together stays identifiable afterwards and can be
 * re-selected as a unit. Explicit request 2026-12-09, with a hand-made
 * mock-up of the intended column.
 *
 * Column 422 (PG), NOT 420 (PE) where the mock-up put it. PE is
 * OL_DISPUTE_BY_COL above: it reads as empty on every row today only
 * because nothing has been disputed since that feature shipped 2026-12-08,
 * and the first dispute would have overwritten these codes. 419-421 are
 * spoken for; 422 is the first genuinely free column — confirmed against
 * the live mirror (no header, no data on any of the 112 rows) before
 * choosing it, which is the check OL_DISPUTE_TIMESTAMP_COL's own doc
 * comment exists to insist on.
 *
 * Extends the sheet past its current width, so every writer must call
 * ensureColumnCount first, same as the dispute trio.
 */
export const OL_BILLING_MULTIPLE_COL = 422;

/** B0001, B0002, … — a plain 4-digit running number, matching the format in
 *  the request's own mock-up. */
const OL_BILLING_MULTIPLE_PREFIX = 'B';
const OL_BILLING_MULTIPLE_PAD = 4;

/**
 * Next free batch code, read from the Mongo mirror rather than a counter: a
 * counter would need its own storage and could drift from what the sheet
 * actually holds, whereas the codes themselves are the record. Scans for the
 * highest existing number and adds one, so a code deleted by hand is never
 * reissued over a surviving neighbour.
 */
export async function _nextBillingMultipleCode() {
  const { rows } = await getSheetDataFromMongo(OL_SHEET);
  let max = 0;
  const re = new RegExp(`^${OL_BILLING_MULTIPLE_PREFIX}(\\d+)$`, 'i');
  for (const r of rows) {
    const m = re.exec(safeStr(r[OL_BILLING_MULTIPLE_COL]).trim());
    if (m) {
      const n = parseInt(m[1], 10);
      if (Number.isFinite(n) && n > max) max = n;
    }
  }
  return `${OL_BILLING_MULTIPLE_PREFIX}${String(max + 1).padStart(OL_BILLING_MULTIPLE_PAD, '0')}`;
}

/**
 * Stamps one batch code onto every one of `containers`' Off-Lease rows,
 * Mongo first, with the live-sheet write handed to the outbox — the
 * standing rule for every write path in this app (no live Sheets call in a
 * request path; a quota error must never reach the user).
 *
 * `offLeaseIds` is positional against `containers`, the same pairing
 * refunds.service.js already uses when it splits a bulk bill's joined
 * Container No / Off-Lease ID cells. It disambiguates the case a container
 * number appears on more than one row (re-leased later) — without it the
 * code could land on a stale cycle's row.
 *
 * Returns the code, or '' when there was nothing to stamp.
 */
export async function stampBillingMultipleFast(containers, offLeaseIds = [], actor = '') {
  const list = (containers || []).map((c) => safeStr(c).trim()).filter(Boolean);
  if (list.length < 2) return '';   // a "multiple" code is meaningless for one container

  const code = await _nextBillingMultipleCode();
  const rows = await getMongoRowsWithKeys(OL_SHEET);
  const targets = [];

  list.forEach((container, idx) => {
    const want = normKey(container);
    const matches = rows.filter((r) => normKey(r.row[0]) === want);
    if (!matches.length) return;
    const wantLease = normKey(offLeaseIds[idx] || '');
    const hit = (wantLease && matches.length > 1 && matches.find((r) => normKey(r.row[1]) === wantLease))
      || matches[matches.length - 1];   // last row wins — the current cycle
    targets.push({ key: hit.key, rowNum: parseInt(String(hit.key).replace('row_', ''), 10) + 2, container });
  });
  if (!targets.length) return '';

  for (const t of targets) {
    await getCollection(OL_SHEET).updateOne(
      { key: t.key },
      { $set: { [`row.${OL_BILLING_MULTIPLE_COL}`]: code, updatedAt: new Date() } }
    ).catch((e) => console.error('[OL-BILLING-MULTIPLE] mirror patch failed (reconcile will correct):', e?.message || e));
  }
  cacheRemove(`mongo_raw_v1:${OL_SHEET}`);

  await enqueueSheetReplay(
    'offlease.stampBillingMultipleSheetWrite',
    [targets.map((t) => ({ rowNum: t.rowNum, container: t.container })), code],
    { actor }
  );
  return code;
}

/**
 * Outbox replay target for stampBillingMultipleFast (registered in
 * jobs/outboxRegistry.js). Re-resolves each row LIVE before writing rather
 * than trusting the rowNum captured at submit time — rows can shift if the
 * sheet is edited by hand in between — and skips any row whose container no
 * longer matches, so a shifted sheet can never put a batch code on the
 * wrong container.
 */
export async function stampBillingMultipleSheetWrite(targets, code) {
  if (!targets?.length || !code) return;
  await ensureColumnCount(OL_SHEET, OL_BILLING_MULTIPLE_COL + 1);
  const { rows } = await getSheetData(OL_SHEET);
  const updates = [];
  for (const t of targets) {
    const live = rows[t.rowNum - 2];
    if (!live || normKey(live[0]) !== normKey(t.container)) {
      console.warn(`[OL-BILLING-MULTIPLE] row ${t.rowNum} is no longer ${t.container} — skipped`);
      continue;
    }
    updates.push({ range: `'${OL_SHEET}'!${colLetter(OL_BILLING_MULTIPLE_COL)}${t.rowNum}`, values: [[code]] });
  }
  if (updates.length) await batchUpdateValues(updates);
}
const OL_DISPUTE_ALL_COLS = [OL_DISPUTE_TIMESTAMP_COL, OL_DISPUTE_BY_COL, OL_DISPUTE_REMARKS_COL];

export function _isOnDispute(row) {
  return safeStr(row[OL_DISPUTE_TIMESTAMP_COL]).trim() !== '';
}

/**
 * The stages that can Hold or Dispute a record, and the only ones with a
 * Hold view — INTERNAL numbers for displayed Stages 1, 2 and 3
 * (Intimation, Transportation, Gate In). Explicit scope, given 2026-12-08
 * immediately after the request itself: "OFFLEASE MAI STGE 1 SE STGE 3
 * TAK BAS".
 *
 * Internal numbers, not display ones: the workflow order is 1 -> 6 -> 7,
 * so a naive [1, 2, 3] would mean Intimation, the RETIRED Lifting/Arrival
 * stage, and Inspection Checklist — three different stages, two of them
 * wrong. Must stay in step with PARK_STAGES in StagePageBase.jsx.
 */
const OL_PARK_STAGES = new Set([1, OL_STAGE2_INTERNAL, OL_STAGE3_INTERNAL]);

/** Parked for ANY reason — the single test the pending queues use to drop a
 *  record out of normal flow, and the Hold view uses to pick it up. */
export function _isParked(row) {
  return _isOnHold(row) || _isOnDispute(row);
}

/**
 * Puts an Off-Lease Stage 1 (Intimation) record on hold: it drops out of
 * Stage 1's normal pending queue and appears in that page's separate Hold
 * view instead (see getOffLeaseData's OL_STAGE1 hold-filter branch) — same
 * row, no duplicate. Send Back To Stage 1 (below) reverses it.
 *
 * LIVE path — writes the real Google Sheet. Called directly by nothing in
 * this app except the outbox replay of the Fast path below; kept as a
 * genuine, independently-callable function for the same reason
 * saveOffLeaseMoveToStage is (see that function's doc comment).
 */
export async function saveOffLeaseHold(containerNo, userEmail, remarks = '', knownRow, stage) {
  await checkActionPermission(_parkPermissionKey(stage), userEmail);
  return withSheetLock(OL_SHEET, async () => {
    if (!containerNo || String(containerNo).trim() === '') throw new AppError('Container number is required');
    await _ensureOffLeaseSheet();
    const { rows } = await getSheetData(OL_SHEET);
    const rn = _resolveOlRow(rows, containerNo, knownRow);
    if (rn === -1) throw new AppError(`Not found: ${containerNo}`);

    const row = rows[rn - 2] || [];
    if (_isOnHold(row)) return 'ALREADY_PROCESSED';

    const stamp = dmyTime(new Date());
    const rmk = safeStr(remarks).trim();
    const cellUpdates = [
      { range: `'${OL_SHEET}'!${colLetter(OL_HOLD_TIMESTAMP_COL)}${rn}`, values: [[stamp]] },
      { range: `'${OL_SHEET}'!${colLetter(OL_HOLD_BY_COL)}${rn}`, values: [[userEmail || '']] },
      { range: `'${OL_SHEET}'!${colLetter(OL_HOLD_REMARKS_COL)}${rn}`, values: [[rmk]] }
    ];
    await batchUpdateValues(cellUpdates);

    try {
      const r = await getCollection(OL_SHEET).updateOne(
        { key: `row_${rn - 2}` },
        { $set: { [`row.${OL_HOLD_TIMESTAMP_COL}`]: stamp, [`row.${OL_HOLD_BY_COL}`]: userEmail || '', [`row.${OL_HOLD_REMARKS_COL}`]: rmk } }
      );
      if (!r.matchedCount) console.warn(`[OL-HOLD] mirror row_${rn - 2} not found for ${containerNo} — next reconcile will pick it up`);
    } catch (e) {
      console.error('[OL-HOLD] mirror update failed (reconcile will correct):', e?.message || e);
    }

    return 'OK';
  });
}

/** Mongo-first fast path — same shape and trade-off as saveOffLeaseStageFast.
 *  This is the entry point the controller calls. */
export async function saveOffLeaseHoldFast(containerNo, userEmail, remarks = '', knownRow, stage) {
  // DATA_SOURCE=central: no mirror/outbox split — run the authoritative write directly.
  if (isCentral()) return saveOffLeaseHold(containerNo, userEmail, remarks, knownRow, stage);
  await checkActionPermission(_parkPermissionKey(stage), userEmail);
  if (!containerNo || String(containerNo).trim() === '') throw new AppError('Container number is required');

  const docs = await getMongoRowsWithKeys(OL_SHEET);
  const found = _resolveOlMongoDoc(docs, containerNo, knownRow);
  if (!found) throw new AppError(`Not found: ${containerNo}`);
  if (_isOnHold(found.row)) return 'ALREADY_PROCESSED';

  const stamp = dmyTime(new Date());
  const rmk = safeStr(remarks).trim();
  await getCollection(OL_SHEET).updateOne(
    { key: found.key },
    { $set: { [`row.${OL_HOLD_TIMESTAMP_COL}`]: stamp, [`row.${OL_HOLD_BY_COL}`]: userEmail || '', [`row.${OL_HOLD_REMARKS_COL}`]: rmk, updatedAt: new Date() } }
  );
  const resolvedRow = knownRow ?? (parseInt(found.key.replace('row_', ''), 10) + 2);
  await enqueueSheetReplay('offlease.saveOffLeaseHold', [containerNo, userEmail, remarks, resolvedRow, stage], { actor: userEmail });

  return 'OK';
}

/**
 * Permission key for Hold/Dispute — explicit request 2026-12-08 that both
 * be available from EVERY stage, not just Stage 1 ("SAB KO").
 *
 * Checks the permission of the stage the action was taken FROM, so a Stage
 * 5 operator can park a Stage 5 record without needing Stage 1 rights.
 * Hold used to be hardcoded to 'offlease1', which was right while Stage 1
 * was the only place the button existed and would now hand every other
 * stage's users a button that 403s.
 *
 * `stage` is the INTERNAL stage number and is the LAST argument on both
 * save functions, deliberately: the outbox replays queued calls by
 * position (see OUTBOX_REGISTRY), so entries enqueued before this change
 * carry four arguments, arrive here with `stage` undefined, and fall back
 * to the exact 'offlease1' behaviour they were queued under.
 */
function _parkPermissionKey(stage) {
  if (stage === undefined || stage === null || stage === '') return 'offlease1';
  const n = parseInt(stage, 10);
  /* Refuse outright rather than silently falling back to Stage 1's
     permission: a park request naming Stage 5 is either a stale client or
     someone poking the endpoint, and quietly accepting it would create a
     parked record in a stage that has no Hold view to release it from. */
  if (!OL_PARK_STAGES.has(n)) {
    throw new AppError('Hold and Dispute are only available on Stage 1, Stage 2 and Stage 3.');
  }
  return `offlease${n}`;
}

/**
 * Marks a record DISPUTED — see _isOnDispute's doc comment for why this is
 * its own column trio rather than a variant of Hold. Available from every
 * stage; the record drops out of that stage's pending queue and shows in
 * the Hold view instead, same row, no duplicate — exactly like Hold.
 *
 * LIVE path — writes the real Google Sheet; the outbox replay target for
 * the Fast path below.
 */
export async function saveOffLeaseDispute(containerNo, userEmail, remarks = '', knownRow, stage) {
  await checkActionPermission(_parkPermissionKey(stage), userEmail);
  return withSheetLock(OL_SHEET, async () => {
    if (!containerNo || String(containerNo).trim() === '') throw new AppError('Container number is required');
    await _ensureOffLeaseSheet();
    // These columns extend the sheet past its current width — see
    // OL_DISPUTE_TIMESTAMP_COL's own doc comment.
    await ensureColumnCount(OL_SHEET, OL_DISPUTE_REMARKS_COL + 1);
    const { rows } = await getSheetData(OL_SHEET);
    const rn = _resolveOlRow(rows, containerNo, knownRow);
    if (rn === -1) throw new AppError(`Not found: ${containerNo}`);

    const row = rows[rn - 2] || [];
    if (_isOnDispute(row)) return 'ALREADY_PROCESSED';

    const stamp = dmyTime(new Date());
    const rmk = safeStr(remarks).trim();
    await batchUpdateValues([
      { range: `'${OL_SHEET}'!${colLetter(OL_DISPUTE_TIMESTAMP_COL)}${rn}`, values: [[stamp]] },
      { range: `'${OL_SHEET}'!${colLetter(OL_DISPUTE_BY_COL)}${rn}`, values: [[userEmail || '']] },
      { range: `'${OL_SHEET}'!${colLetter(OL_DISPUTE_REMARKS_COL)}${rn}`, values: [[rmk]] }
    ]);

    try {
      const r = await getCollection(OL_SHEET).updateOne(
        { key: `row_${rn - 2}` },
        { $set: { [`row.${OL_DISPUTE_TIMESTAMP_COL}`]: stamp, [`row.${OL_DISPUTE_BY_COL}`]: userEmail || '', [`row.${OL_DISPUTE_REMARKS_COL}`]: rmk } }
      );
      if (!r.matchedCount) console.warn(`[OL-DISPUTE] mirror row_${rn - 2} not found for ${containerNo} — next reconcile will pick it up`);
    } catch (e) {
      console.error('[OL-DISPUTE] mirror update failed (reconcile will correct):', e?.message || e);
    }

    return 'OK';
  });
}

/** Mongo-first fast path — same shape as saveOffLeaseHoldFast. */
export async function saveOffLeaseDisputeFast(containerNo, userEmail, remarks = '', knownRow, stage) {
  if (isCentral()) return saveOffLeaseDispute(containerNo, userEmail, remarks, knownRow, stage);
  await checkActionPermission(_parkPermissionKey(stage), userEmail);
  if (!containerNo || String(containerNo).trim() === '') throw new AppError('Container number is required');

  const docs = await getMongoRowsWithKeys(OL_SHEET);
  const found = _resolveOlMongoDoc(docs, containerNo, knownRow);
  if (!found) throw new AppError(`Not found: ${containerNo}`);
  if (_isOnDispute(found.row)) return 'ALREADY_PROCESSED';

  const stamp = dmyTime(new Date());
  const rmk = safeStr(remarks).trim();
  await getCollection(OL_SHEET).updateOne(
    { key: found.key },
    { $set: { [`row.${OL_DISPUTE_TIMESTAMP_COL}`]: stamp, [`row.${OL_DISPUTE_BY_COL}`]: userEmail || '', [`row.${OL_DISPUTE_REMARKS_COL}`]: rmk, updatedAt: new Date() } }
  );
  const resolvedRow = knownRow ?? (parseInt(found.key.replace('row_', ''), 10) + 2);
  await enqueueSheetReplay('offlease.saveOffLeaseDispute', [containerNo, userEmail, remarks, resolvedRow, stage], { actor: userEmail });

  return 'OK';
}

/**
 * Reverses an active Hold: clears both hold columns, which is what naturally
 * makes the record reappear in Stage 1's own pending queue again (see
 * _isOnHold above) — no duplicate record, this is the SAME row.
 *
 * Permission checked against Stage 1 ('offlease1'), same as Hold itself —
 * unlike Move To Stage's Send Back, there is no other stage this could be
 * acted from.
 */
export async function saveOffLeaseSendBackToStage1(containerNo, userEmail, knownRow, stage, sentBackAtIso = '') {
  await checkActionPermission(_parkPermissionKey(stage), userEmail);
  return withSheetLock(OL_SHEET, async () => {
    if (!containerNo || String(containerNo).trim() === '') throw new AppError('Container number is required');
    await _ensureOffLeaseSheet();
    const { rows } = await getSheetData(OL_SHEET);
    const rn = _resolveOlRow(rows, containerNo, knownRow);
    if (rn === -1) throw new AppError(`Not found: ${containerNo}`);

    const row = rows[rn - 2] || [];
    /* Releases EITHER parked state (2026-12-08) — Dispute shares the Hold
       view, so it has to share the way out of it too, or a disputed record
       would sit there with no button that applies to it. Clearing both
       column sets unconditionally is safe: clearing already-blank cells is
       a no-op, and a record can legitimately be both. */
    if (!_isParked(row)) throw new AppError('This record is not on hold or disputed — nothing to release.');

    const cellUpdates = [...OL_HOLD_ALL_COLS, ...OL_DISPUTE_ALL_COLS]
      .map((c) => ({ range: `'${OL_SHEET}'!${colLetter(c)}${rn}`, values: [['']] }));
    await batchUpdateValues(cellUpdates);

    /* Read BEFORE the clear below, not after: these two cells are exactly
       what this action wipes, and they are the only record of why the
       container was parked in the first place. */
    const parkedReason = _isOnDispute(row) ? 'Dispute Release' : 'Hold Release';
    const parkedRemarks = safeStr(row[OL_DISPUTE_REMARKS_COL]).trim() || safeStr(row[OL_HOLD_REMARKS_COL]).trim();

    try {
      const patch = {};
      for (const c of [...OL_HOLD_ALL_COLS, ...OL_DISPUTE_ALL_COLS]) patch[`row.${c}`] = '';
      const r = await getCollection(OL_SHEET).updateOne({ key: `row_${rn - 2}` }, { $set: patch });
      if (!r.matchedCount) console.warn(`[OL-HOLD] mirror row_${rn - 2} not found for ${containerNo} — next reconcile will pick it up`);
    } catch (e) {
      console.error('[OL-HOLD] mirror update failed (reconcile will correct):', e?.message || e);
    }

    /* This is the button labelled "Send Back To Stage 1", so it is one of
       the send-backs the 2026-12-14 request covers — and the worst case of
       the lost-date problem: it CLEARS the hold/dispute columns, timestamp
       included, leaving the row with no trace that it was ever parked.
       The history entry is the only surviving record of the release.

       The 7-day auto-expiry (expireOldHolds) reaches the same end state by
       clearing the same columns itself rather than calling this, so it
       logs its own entry with reason "Hold Expired" — which is how the two
       are told apart afterwards. */
    await _logOffLeaseSendBack({
      row, containerNo,
      fromStage: parkedReason === 'Dispute Release' ? 'Dispute' : 'Hold',
      toStage: stageCaption(1),
      reason: parkedReason,
      remarks: parkedRemarks, by: userEmail, at: sentBackAtIso
    });

    return 'OK';
  });
}

/** Mongo-first fast path for Send Back To Stage 1 — same trade-off as the
 *  other Fast paths in this file. */
export async function saveOffLeaseSendBackToStage1Fast(containerNo, userEmail, knownRow, stage) {
  // DATA_SOURCE=central: no mirror/outbox split — run the authoritative write directly.
  if (isCentral()) return saveOffLeaseSendBackToStage1(containerNo, userEmail, knownRow, stage);
  await checkActionPermission(_parkPermissionKey(stage), userEmail);
  if (!containerNo || String(containerNo).trim() === '') throw new AppError('Container number is required');

  const docs = await getMongoRowsWithKeys(OL_SHEET);
  const found = _resolveOlMongoDoc(docs, containerNo, knownRow);
  if (!found) throw new AppError(`Not found: ${containerNo}`);
  if (!_isParked(found.row)) throw new AppError('This record is not on hold or disputed — nothing to release.');

  const patch = {};
  for (const c of [...OL_HOLD_ALL_COLS, ...OL_DISPUTE_ALL_COLS]) patch[`row.${c}`] = '';

  await getCollection(OL_SHEET).updateOne({ key: found.key }, { $set: { ...patch, updatedAt: new Date() } });
  const resolvedRow = knownRow ?? (parseInt(found.key.replace('row_', ''), 10) + 2);
  await enqueueSheetReplay('offlease.saveOffLeaseSendBackToStage1', [containerNo, userEmail, resolvedRow, stage, new Date().toISOString()], { actor: userEmail });

  return 'OK';
}

const OL_HOLD_MAX_DAYS = 7;

/** ISO time the hold will actually be released, or '' if the stamp is unreadable.
 *  expireOldHolds runs once a day at 09:10 (jobs/index.js) and releases holds
 *  at least 7 days old, so the real release is the first 09:10 run at or after
 *  held-at + 7 days — not the exact 7-day mark. */
export function _holdExpiryIso(row) {
  const heldAt = parseDate(row[OL_HOLD_TIMESTAMP_COL]);
  if (!heldAt) return '';
  const due = new Date(heldAt.getTime() + OL_HOLD_MAX_DAYS * 86400000);
  const run = new Date(due);
  run.setHours(9, 10, 0, 0);
  if (run < due) run.setDate(run.getDate() + 1);
  return run.toISOString();
}

/**
 * 7-DAY HOLD AUTO-EXPIRY — explicit request 2026-10-30 ("hold mai 7 din tak
 * hi hold pe rahega, 7 days ho gye na stage 1 intimation stage mai wapas
 * show karwayega"): a container put on Hold (saveOffLeaseHold above)
 * automatically reverts to Stage 1's normal pending queue once its Hold
 * Timestamp is more than 7 days old — exactly the same effect as a manual
 * Send Back To Stage 1 (clears the same 3 hold columns, same row, no
 * duplicate ever created), just system-triggered instead of a person
 * clicking the button. Intended to be called from a daily cron
 * (jobs/index.js) — 7 days is a coarse enough threshold that checking once
 * a day is plenty; it doesn't need the reconciliation job's 5-minute cycle.
 *
 * Explicitly confirmed with the user this applies to EVERY held row, with
 * no separate "hold until a specific date" override or exemption — even a
 * row held for a genuine, longer reason (e.g. a multi-month customer
 * lock-in clause written into its Hold Remarks) still expires after 7 days
 * like any other. If it still needs to stay held, the KAM just clicks Hold
 * again from Stage 1 once it reappears there — same button, no new UI —
 * which starts a fresh 7-day window.
 *
 * NO checkActionPermission call, deliberately — same precedent as
 * runAutoApproval/copyApprovedData (see approve.service.js's own header
 * comment: "getApproveData / runAutoApproval have NO checkActionPermission
 * call... they were only ever invoked from a time trigger, never through a
 * permission-gated UI action"). There is no real logged-in user here to
 * check a grant against, and routing this through the normal Fast+outbox-
 * replay path would require the replay to carry a real permitted user's
 * email, which doesn't exist for a system-triggered action — so this
 * writes the live sheet directly instead, exactly like those two existing
 * cron-only functions do.
 */
export async function expireOldHolds() {
  await _ensureOffLeaseSheet();
  return withSheetLock(OL_SHEET, async () => {
    const { rows } = await getSheetData(OL_SHEET);
    const now = new Date();
    const expired = [];

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (!_isOnHold(row)) continue;
      const heldAt = parseDate(row[OL_HOLD_TIMESTAMP_COL]);
      if (!heldAt) continue; // unparseable timestamp — leave it alone rather than guess
      const ageDays = (now - heldAt) / 86400000;
      if (ageDays < OL_HOLD_MAX_DAYS) continue;

      const rn = i + 2;
      const cellUpdates = OL_HOLD_ALL_COLS.map((c) => ({ range: `'${OL_SHEET}'!${colLetter(c)}${rn}`, values: [['']] }));
      await batchUpdateValues(cellUpdates);

      try {
        const patch = {};
        for (const c of OL_HOLD_ALL_COLS) patch[`row.${c}`] = '';
        await getCollection(OL_SHEET).updateOne({ key: `row_${i}` }, { $set: patch });
      } catch (e) {
        console.error('[OL-HOLD-EXPIRE] mirror update failed (reconcile will correct):', e?.message || e);
      }

      const containerNo = safeStr(row[0]);

      /* Dated entry, same as the manual release (2026-12-14) — this is the
         identical end state reached without anyone clicking, and it wipes
         the Hold Timestamp that was the only evidence the container was
         ever parked. The remarks are read off the pre-clear row above.
         Reason "Hold Expired" distinguishes it from a person pressing Send
         Back To Stage 1. No "at" argument: this runs on a cron, in the
         request path of nothing, so append time IS the real moment. */
      await _logOffLeaseSendBack({
        row, containerNo,
        fromStage: 'Hold',
        toStage: stageCaption(1),
        reason: 'Hold Expired',
        remarks: safeStr(row[OL_HOLD_REMARKS_COL]).trim()
          || `Hold expired automatically after ${OL_HOLD_MAX_DAYS} days.`,
        by: 'system (hold auto-expiry)'
      });

      expired.push(containerNo);
      console.log(`[OL-HOLD-EXPIRE] ${containerNo} — hold expired after ${Math.floor(ageDays)}d, reverted to Stage 1 queue`);
    }

    return expired;
  });
}

/**
 * Stage 7 (Payment Status)'s "Voucher Raised" — the pipeline's own custom
 * middle step, explicit request 2026-10-03. No field of its own to submit
 * (unlike UTR Number, which is a real STAGE_FIELDS[8] field going through
 * the normal saveOffLeaseStage(Fast) path) — just stamps
 * OL_VR_STATUS_COL/TIMESTAMP/USER, same Status/Timestamp/User shape as Hold
 * above. Gated on Stage 6 (SD Refunds) already being CEO-approved — raising
 * a voucher for a refund that was never approved makes no sense — and on VR
 * not already being raised (ALREADY_PROCESSED, same convention as every
 * other custom action here). Permission: 'offlease8', same actor as the rest
 * of this stage.
 */
export async function saveOffLeaseVoucherRaised(containerNo, userEmail, knownRow, voucherNumber) {
  // AUTO_VR_UTR_ACTOR bypass — see saveOffLeaseStage's identical comment.
  if (userEmail !== AUTO_VR_UTR_ACTOR) await checkActionPermission('offlease8', userEmail);
  return withSheetLock(OL_SHEET, async () => {
    if (!containerNo || String(containerNo).trim() === '') throw new AppError('Container number is required');
    const vrNo = String(voucherNumber || '').trim();
    if (!vrNo) throw new AppError('Voucher Number is required');
    await _ensureOffLeaseSheet();
    const { rows } = await getSheetData(OL_SHEET);
    const rn = _resolveOlRow(rows, containerNo, knownRow);
    if (rn === -1) throw new AppError(`Not found: ${containerNo}`);

    const row = rows[rn - 2] || [];
    if (safeStr(row[OL_STAGE_INFO[11].statusCol]).trim() !== 'Completed') {
      throw new AppError('Stage 6 (SD Refunds) must be CEO-approved before a voucher can be raised.');
    }
    if (safeStr(row[OL_VR_STATUS_COL]).trim() !== '') return 'ALREADY_PROCESSED';

    const stamp = dmyTime(new Date());
    const cellUpdates = [
      { range: `'${OL_SHEET}'!${colLetter(OL_VR_STATUS_COL)}${rn}`, values: [['Completed']] },
      { range: `'${OL_SHEET}'!${colLetter(OL_VR_TIMESTAMP_COL)}${rn}`, values: [[stamp]] },
      { range: `'${OL_SHEET}'!${colLetter(OL_VR_USER_COL)}${rn}`, values: [[userEmail || '']] },
      { range: `'${OL_SHEET}'!${colLetter(OL_VR_NUMBER_COL)}${rn}`, values: [[vrNo]] }
    ];
    await batchUpdateValues(cellUpdates);

    try {
      const r = await getCollection(OL_SHEET).updateOne(
        { key: `row_${rn - 2}` },
        { $set: { [`row.${OL_VR_STATUS_COL}`]: 'Completed', [`row.${OL_VR_TIMESTAMP_COL}`]: stamp, [`row.${OL_VR_USER_COL}`]: userEmail || '', [`row.${OL_VR_NUMBER_COL}`]: vrNo } }
      );
      if (!r.matchedCount) console.warn(`[OL-VR] mirror row_${rn - 2} not found for ${containerNo} — next reconcile will pick it up`);
    } catch (e) {
      console.error('[OL-VR] mirror update failed (reconcile will correct):', e?.message || e);
    }

    void _writeVrUtrToRefundsSheet(containerNo, row[1], { vrNumber: vrNo });
    return 'OK';
  });
}

/** Mongo-first fast path for Voucher Raised — same trade-off as the other
 *  Fast paths in this file. */
export async function saveOffLeaseVoucherRaisedFast(containerNo, userEmail, knownRow, voucherNumber) {
  // DATA_SOURCE=central: no mirror/outbox split — run the authoritative write directly.
  if (isCentral()) return saveOffLeaseVoucherRaised(containerNo, userEmail, knownRow, voucherNumber);
  await checkActionPermission('offlease8', userEmail);
  if (!containerNo || String(containerNo).trim() === '') throw new AppError('Container number is required');
  const vrNo = String(voucherNumber || '').trim();
  if (!vrNo) throw new AppError('Voucher Number is required');

  const docs = await getMongoRowsWithKeys(OL_SHEET);
  const found = _resolveOlMongoDoc(docs, containerNo, knownRow);
  if (!found) throw new AppError(`Not found: ${containerNo}`);
  if (safeStr(found.row[OL_STAGE_INFO[11].statusCol]).trim() !== 'Completed') {
    throw new AppError('Stage 6 (SD Refunds) must be CEO-approved before a voucher can be raised.');
  }
  if (safeStr(found.row[OL_VR_STATUS_COL]).trim() !== '') return 'ALREADY_PROCESSED';

  const stamp = dmyTime(new Date());
  await getCollection(OL_SHEET).updateOne(
    { key: found.key },
    { $set: { [`row.${OL_VR_STATUS_COL}`]: 'Completed', [`row.${OL_VR_TIMESTAMP_COL}`]: stamp, [`row.${OL_VR_USER_COL}`]: userEmail || '', [`row.${OL_VR_NUMBER_COL}`]: vrNo, updatedAt: new Date() } }
  );
  const resolvedRow = knownRow ?? (parseInt(found.key.replace('row_', ''), 10) + 2);
  await enqueueSheetReplay('offlease.saveOffLeaseVoucherRaised', [containerNo, userEmail, resolvedRow, vrNo], { actor: userEmail });

  void _writeVrUtrToRefundsSheet(containerNo, found.row[1], { vrNumber: vrNo });
  return 'OK';
}

/** SYSTEM-INITIATED auto-complete — explicit request 2026-12-02 ("yah vr
 *  and utr fetch automatically se stage 8 mai jana chhaiye hai"): Accounts'
 *  own A/C FMS workbook already has the Voucher Number (and, once paid, the
 *  UTR) for a container the moment it's recorded there — see
 *  acFmsVoucher.service.js. That data used to only ever be shown as a
 *  READ-ONLY reference on the Stage 7 detail page, still requiring someone
 *  to manually click "Voucher Raised" and retype the UTR. These two
 *  functions are near-duplicates of saveOffLeaseVoucherRaisedFast/
 *  saveOffLeaseStageFast's own Mongo-first write — deliberately NOT reusing
 *  those directly, since both start with `checkActionPermission(...,
 *  userEmail)`, which only makes sense for a real logged-in user; there is
 *  no user here, this fires from the dashboard's own regular Stage 7
 *  pending-queue read (see _autoFetchVrUtrForPendingStage8 below), the same
 *  "self-heal on read" convention refunds.service.js's
 *  getRefundEntriesForContainer already uses for its own Stage 6
 *  auto-complete — not a new proactive cron job (jobs/index.js's own header
 *  comment documents at length that every one of the 5 possible 1-minute
 *  offsets in the existing 5-minute Sheets-sync cycle is already claimed,
 *  and tightening that budget further has caused real quota lockouts
 *  before). Best-effort only — every caller already wraps these in
 *  try/catch; a failure here must never break the dashboard load that
 *  triggered it. AUTO_VR_UTR_ACTOR itself is defined once, up near
 *  OL_VR_NUMBER_COL, since saveOffLeaseVoucherRaised/saveOffLeaseStage's own
 *  permission-check bypass (below) needs the exact same sentinel. */
async function _autoRaiseVoucherFromAcFms(containerNo, knownRow, voucherNumber) {
  const docs = await getMongoRowsWithKeys(OL_SHEET);
  const found = _resolveOlMongoDoc(docs, containerNo, knownRow);
  if (!found) return;
  if (safeStr(found.row[OL_STAGE_INFO[11].statusCol]).trim() !== 'Completed') return;
  if (safeStr(found.row[OL_VR_STATUS_COL]).trim() !== '') return; // already raised (manually or by an earlier auto-fetch)

  const stamp = dmyTime(new Date());
  await getCollection(OL_SHEET).updateOne(
    { key: found.key },
    { $set: { [`row.${OL_VR_STATUS_COL}`]: 'Completed', [`row.${OL_VR_TIMESTAMP_COL}`]: stamp, [`row.${OL_VR_USER_COL}`]: AUTO_VR_UTR_ACTOR, [`row.${OL_VR_NUMBER_COL}`]: voucherNumber, updatedAt: new Date() } }
  );
  const resolvedRow = knownRow ?? (parseInt(found.key.replace('row_', ''), 10) + 2);
  await enqueueSheetReplay('offlease.saveOffLeaseVoucherRaised', [containerNo, AUTO_VR_UTR_ACTOR, resolvedRow, voucherNumber], { actor: AUTO_VR_UTR_ACTOR });
  void _writeVrUtrToRefundsSheet(containerNo, found.row[1], { vrNumber: voucherNumber });
}

async function _autoCompleteUtrFromAcFms(containerNo, knownRow, utr) {
  const docs = await getMongoRowsWithKeys(OL_SHEET);
  const found = _resolveOlMongoDoc(docs, containerNo, knownRow);
  if (!found) return;
  const stage8Info = OL_STAGE_INFO[8];
  if (safeStr(found.row[stage8Info.statusCol]).trim() !== '') return; // already completed
  if (safeStr(found.row[OL_STAGE_INFO[11].statusCol]).trim() !== 'Completed') return;
  if (safeStr(found.row[OL_VR_STATUS_COL]).trim() !== 'Completed') return;

  const stamp = dmyTime(new Date());
  const patch = {
    [`row.${OL_UTR_NUMBER_COL}`]: utr,
    [`row.${stage8Info.statusCol}`]: 'Completed',
    [`row.${stage8Info.statusCol - 2}`]: stamp,
    [`row.${stage8Info.statusCol - 1}`]: AUTO_VR_UTR_ACTOR
  };
  await getCollection(OL_SHEET).updateOne({ key: found.key }, { $set: { ...patch, updatedAt: new Date() } });
  const resolvedRow = knownRow ?? (parseInt(found.key.replace('row_', ''), 10) + 2);
  await enqueueSheetReplay('offlease.saveOffLeaseStage', [containerNo, 8, { col_351: utr }, AUTO_VR_UTR_ACTOR, resolvedRow], { actor: AUTO_VR_UTR_ACTOR });
  void _writeVrUtrToRefundsSheet(containerNo, found.row[1], { utr });
}

/** Called once per dashboard load with that load's OWN already-fetched
 *  Stage 7 (internal 8, "Payment Status") pending queue — no extra Off-Lease
 *  read. One A/C FMS lookup per pending container (cached 5 min in-memory,
 *  see acFmsVoucher.service.js), so a quiet dashboard page costs nothing
 *  extra beyond the first load in that window. */
async function _autoFetchVrUtrForPendingStage8(items) {
  for (const item of items) {
    const containerNo = safeStr(item.row?.[0]).trim();
    if (!containerNo) continue;
    try {
      const voucher = await getAcFmsVoucherForContainer(containerNo);
      if (!voucher?.vrNumber) continue;
      await _autoRaiseVoucherFromAcFms(containerNo, item._rowNum, voucher.vrNumber);
      if (voucher.utr) await _autoCompleteUtrFromAcFms(containerNo, item._rowNum, voucher.utr);
    } catch (e) {
      console.error('[AUTO-VR-UTR]', containerNo, e?.message || e);
    }
  }
}

const ZERO_REFUND_PAYMENT_NOTE = 'N/A — ₹0 refund, no payment';

/** Stage 7 (Payment Status = HOD/CEO/VR/UTR) has nothing to do for a ₹0 refund
 *  — there is no voucher to raise and no bank transfer to reference. Explicit
 *  request 2026-12-18 ("Stage 7 amount zero hai tho skipped huye hai na tho
 *  woh direct stage 8 mai jana chhaiye automatically"). Stage 6 was already
 *  auto-completed for these (2026-12-02) but Stage 7 was left blank, so the
 *  container sat in Stage 7's pending queue waiting for a VR/UTR that can never
 *  exist (8 containers live on 2026-12-18).
 *  Pure: returns the Mongo patch, or null if this row is not an
 *  untouched zero-refund row (Stage 6 not auto-completed-for-zero, or Stage 7
 *  / VR already has a value — never overwrite a real voucher or UTR). */
export function zeroRefundPaymentPatch(row, stamp, actor = AUTO_VR_UTR_ACTOR) {
  const s6 = OL_STAGE_INFO[11];
  const s7 = OL_STAGE_INFO[8];
  if (safeStr(row[s6.statusCol]).trim() !== 'Completed') return null;
  if (safeStr(row[s7.statusCol]).trim() !== '') return null;
  if (safeStr(row[OL_UTR_NUMBER_COL]).trim() !== '') return null;
  const patch = {
    [`row.${OL_UTR_NUMBER_COL}`]: ZERO_REFUND_PAYMENT_NOTE,
    [`row.${s7.statusCol}`]: 'Completed',
    [`row.${s7.statusCol - 2}`]: stamp,
    [`row.${s7.statusCol - 1}`]: actor
  };
  // A voucher someone already raised is kept as is.
  if (safeStr(row[OL_VR_STATUS_COL]).trim() === '') {
    patch[`row.${OL_VR_STATUS_COL}`] = 'Completed';
    patch[`row.${OL_VR_TIMESTAMP_COL}`] = stamp;
    patch[`row.${OL_VR_USER_COL}`] = actor;
    patch[`row.${OL_VR_NUMBER_COL}`] = ZERO_REFUND_PAYMENT_NOTE;
  }
  return patch;
}

/** Is this a zero-refund container? True only when the Refunds sheet has at
 *  least one bill for it and EVERY such bill has Amount to Pay = 0 with HOD,
 *  Accounts and CEO all 'Skipped'. Decided from the bills, not from Stage 6's
 *  remark: that remark is overwritten by the read-time self-heals ("SD Refund
 *  approved (auto-healed on read)"), which is why 20 of the 28 stuck
 *  containers on 2026-12-18 did not carry the zero-refund note. Pure. */
export function isZeroRefundContainer(refundHeaders, refundRows, containerNo) {
  const idx = (re) => refundHeaders.findIndex((h) => re.test(String(h || '').trim()));
  const iPay = idx(/^amount to pay/i), iHod = idx(/^hod approval status/i), iAcc = idx(/^accounts approval status/i),
    iCeo = idx(/^ceo approval status/i), iCont = idx(/^container no/i);
  if ([iPay, iHod, iAcc, iCeo, iCont].some((i) => i < 0)) return false;
  const key = safeStr(containerNo).trim().toUpperCase();
  if (!key) return false;
  const bills = refundRows.filter((r) => safeStr(r[iCont]).split(/[,\n;]+/).some((c) => c.trim().toUpperCase() === key));
  if (!bills.length) return false;
  return bills.every((r) => {
    const pay = safeStr(r[iPay]).replace(/[,₹\s]/g, '');
    return pay !== '' && Number(pay) === 0
      && [iHod, iAcc, iCeo].every((i) => safeStr(r[i]).trim().toLowerCase() === 'skipped');
  });
}

/** Self-heal on the Stage 7 queue read (same convention as
 *  _autoFetchVrUtrForPendingStage8): Mongo first, then the same two outbox
 *  replays the AC-FMS auto-fetch uses (VR, then the Stage 7 save with UTR), so
 *  the Process Sheet follows through the normal retry machinery. Best-effort. */
async function _autoSkipZeroRefundPaymentStatus(items) {
  if (!items?.length) return;
  const docs = await getMongoRowsWithKeys(OL_SHEET);
  const refunds = await getSheetDataFromMongo(SHEETS.REFUNDS);
  for (const item of items) {
    const containerNo = safeStr(item.row?.[0]).trim();
    if (!containerNo) continue;
    try {
      const found = _resolveOlMongoDoc(docs, containerNo, item._rowNum);
      if (!found) continue;
      if (!isZeroRefundContainer(refunds.headers, refunds.rows, containerNo)) continue;
      const stamp = dmyTime(new Date());
      const patch = zeroRefundPaymentPatch(found.row, stamp);
      if (!patch) continue;
      await getCollection(OL_SHEET).updateOne({ key: found.key }, { $set: { ...patch, updatedAt: new Date() } });
      cacheRemove(`mongo_raw_v1:${OL_SHEET}`);
      const resolvedRow = item._rowNum ?? (parseInt(found.key.replace('row_', ''), 10) + 2);
      if (patch[`row.${OL_VR_STATUS_COL}`]) await enqueueSheetReplay('offlease.saveOffLeaseVoucherRaised', [containerNo, AUTO_VR_UTR_ACTOR, resolvedRow, ZERO_REFUND_PAYMENT_NOTE], { actor: AUTO_VR_UTR_ACTOR });
      await enqueueSheetReplay('offlease.saveOffLeaseStage', [containerNo, 8, { col_351: ZERO_REFUND_PAYMENT_NOTE }, AUTO_VR_UTR_ACTOR, resolvedRow], { actor: AUTO_VR_UTR_ACTOR });
    } catch (e) {
      console.error('[ZERO-REFUND-SKIP]', containerNo, e?.message || e);
    }
  }
}

/** Same auto-skip, triggered at the moment a ₹0 refund is filed rather than
 *  waiting for someone to open the Stage 7 queue (refunds.service.js calls this
 *  right after Stage 6 is auto-completed). Best-effort, never throws. */
export async function autoSkipZeroRefundPaymentFor(containerNos) {
  try {
    const items = (containerNos || []).map((c) => safeStr(c).trim()).filter(Boolean).map((c) => ({ row: [c], _rowNum: null }));
    await _autoSkipZeroRefundPaymentStatus(items);
  } catch (e) { console.error('[ZERO-REFUND-SKIP] immediate skip failed:', e?.message || e); }
}

/**
 * Stage 8 (Payment Done, internal 12) — explicit request 2026-11-19 ("add
 * the one stage add stage 8 paymnet done"), confirmed via AskUserQuestion:
 * a real new stage, Accounts/Finance confirming the bank transfer actually
 * cleared, after Stage 7 (Payment Status, internal 8 — HOD/Accounts/CEO/VR/
 * UTR) is fully complete. Same custom-action shape as VR above (no form
 * fields of its own — just Status/Timestamp/User/an optional Remark).
 * Permission: 'offlease12', same `offlease${stageNum}` convention every
 * other stage uses.
 */
export async function saveOffLeasePaymentDone(containerNo, userEmail, knownRow, remarks) {
  await checkActionPermission('offlease12', userEmail);
  return withSheetLock(OL_SHEET, async () => {
    if (!containerNo || String(containerNo).trim() === '') throw new AppError('Container number is required');
    await _ensureOffLeaseSheet();
    const { rows } = await getSheetData(OL_SHEET);
    const rn = _resolveOlRow(rows, containerNo, knownRow);
    if (rn === -1) throw new AppError(`Not found: ${containerNo}`);

    const row = rows[rn - 2] || [];
    if (safeStr(row[OL_STAGE_INFO[8].statusCol]).trim() !== 'Completed') {
      throw new AppError('Stage 7 (Payment Status) must be completed before Payment Done can be marked.');
    }
    if (safeStr(row[OL_PAYMENT_DONE_STATUS_COL]).trim() !== '') return 'ALREADY_PROCESSED';

    const stamp = dmyTime(new Date());
    const remark = String(remarks || '').trim();
    const cellUpdates = [
      { range: `'${OL_SHEET}'!${colLetter(OL_PAYMENT_DONE_STATUS_COL)}${rn}`, values: [['Completed']] },
      { range: `'${OL_SHEET}'!${colLetter(OL_PAYMENT_DONE_TIMESTAMP_COL)}${rn}`, values: [[stamp]] },
      { range: `'${OL_SHEET}'!${colLetter(OL_PAYMENT_DONE_USER_COL)}${rn}`, values: [[userEmail || '']] },
      { range: `'${OL_SHEET}'!${colLetter(OL_PAYMENT_DONE_REMARK_COL)}${rn}`, values: [[remark]] }
    ];
    await batchUpdateValues(cellUpdates);

    try {
      const r = await getCollection(OL_SHEET).updateOne(
        { key: `row_${rn - 2}` },
        { $set: { [`row.${OL_PAYMENT_DONE_STATUS_COL}`]: 'Completed', [`row.${OL_PAYMENT_DONE_TIMESTAMP_COL}`]: stamp, [`row.${OL_PAYMENT_DONE_USER_COL}`]: userEmail || '', [`row.${OL_PAYMENT_DONE_REMARK_COL}`]: remark } }
      );
      if (!r.matchedCount) console.warn(`[OL-PAYMENT-DONE] mirror row_${rn - 2} not found for ${containerNo} — next reconcile will pick it up`);
    } catch (e) {
      console.error('[OL-PAYMENT-DONE] mirror update failed (reconcile will correct):', e?.message || e);
    }

    return 'OK';
  });
}

/** Mongo-first fast path for Payment Done — same trade-off as the other
 *  Fast paths in this file. */
export async function saveOffLeasePaymentDoneFast(containerNo, userEmail, knownRow, remarks) {
  // DATA_SOURCE=central: no mirror/outbox split — run the authoritative write directly.
  if (isCentral()) return saveOffLeasePaymentDone(containerNo, userEmail, knownRow, remarks);
  await checkActionPermission('offlease12', userEmail);
  if (!containerNo || String(containerNo).trim() === '') throw new AppError('Container number is required');
  const remark = String(remarks || '').trim();

  const docs = await getMongoRowsWithKeys(OL_SHEET);
  const found = _resolveOlMongoDoc(docs, containerNo, knownRow);
  if (!found) throw new AppError(`Not found: ${containerNo}`);
  if (safeStr(found.row[OL_STAGE_INFO[8].statusCol]).trim() !== 'Completed') {
    throw new AppError('Stage 7 (Payment Status) must be completed before Payment Done can be marked.');
  }
  if (safeStr(found.row[OL_PAYMENT_DONE_STATUS_COL]).trim() !== '') return 'ALREADY_PROCESSED';

  const stamp = dmyTime(new Date());
  await getCollection(OL_SHEET).updateOne(
    { key: found.key },
    { $set: { [`row.${OL_PAYMENT_DONE_STATUS_COL}`]: 'Completed', [`row.${OL_PAYMENT_DONE_TIMESTAMP_COL}`]: stamp, [`row.${OL_PAYMENT_DONE_USER_COL}`]: userEmail || '', [`row.${OL_PAYMENT_DONE_REMARK_COL}`]: remark, updatedAt: new Date() } }
  );
  const resolvedRow = knownRow ?? (parseInt(found.key.replace('row_', ''), 10) + 2);
  await enqueueSheetReplay('offlease.saveOffLeasePaymentDone', [containerNo, userEmail, resolvedRow, remark], { actor: userEmail });

  return 'OK';
}

/** `row` = the pre-write base row (cols A-F never change in a stage-4 save,
 *  so the caller's already-fetched row is safe to reuse instead of a re-read). */
async function _sendOffLeaseQuotationEmail(rn, data, row) {
  const to = safeStr(data.col_167).trim();
  if (!to) { console.log('[OL-STAGE4-EMAIL-SEND] no email address — skipped'); return; }

  const containerNo = safeStr(row[0]);
  const leaseId = safeStr(row[1]);
  const size = safeStr(row[2]);
  const type = safeStr(row[3]);
  const clientName = safeStr(row[5]);

  let orderNos = '';
  try { orderNos = (await _findLeaseInfoForContainer(normKey(containerNo))).orders.join(', '); } catch (e) { /* best-effort only */ }

  const quotationNo = safeStr(data.col_59);
  const orderReceivedNo = safeStr(data.col_60);
  const quotationFile = safeStr(data.col_165);
  const quotationAmount = safeStr(data.col_166);
  const deliveryOrderReq = safeStr(data.col_61);

  const subject = `Quotation — ${containerNo}${leaseId ? ` (${leaseId})` : ''}`;
  const lines = [];
  lines.push(`Hello${clientName ? ` ${clientName}` : ''},`);
  lines.push('');
  lines.push('Please find the quotation details for the container below:');
  lines.push('');
  lines.push(`Container No: ${containerNo}`);
  lines.push(`Lease ID: ${leaseId}`);
  lines.push(`Size / Type: ${size} / ${type}`);
  if (orderNos) lines.push(`Order No: ${orderNos}`);
  lines.push(`Quotation No: ${quotationNo}`);
  lines.push(`Order Received No: ${orderReceivedNo}`);
  if (quotationAmount) lines.push(`Quotation Amount: ${quotationAmount}`);
  lines.push(`Delivery Order Required: ${deliveryOrderReq || '-'}`);
  if (quotationFile) lines.push(`Quotation File: ${quotationFile}`);
  lines.push('');
  lines.push('Regards,');
  lines.push('Crystal Group');

  await sendMail({ to, subject, body: lines.join('\n') });
  console.log(`[OL-STAGE4-EMAIL-SEND] sent to ${to} for ${containerNo}`);
}

/**
 * Stage 4 (Inspection Checklist, internal stage 3) submission notification.
 *
 * REWORKED 2026-11-16 (explicit request: "full data kyu nahi show ho raha
 * hai stage 4 all data send mails") — the 2026-11-13 simplification (below)
 * is reversed: this now attaches the FULL submission (every Container
 * Inspection / Machine Check point, Technician Hours/Cost, and the Site
 * Cabin Fittings table for a Site Cabin container), same content the
 * original 2026-09-29 version sent, plus the cabin fittings table that
 * didn't exist back then (see OL_CABIN_ITEMS' own 2026-11-16 doc comment).
 * TO/CC are UNCHANGED from the 2026-11-13 rework:
 *   - TO is the inspector's own "Email ID" (col_358, OL_STAGE3_EMAIL_COL —
 *     a compulsory field on this stage's form, see stageFields.js).
 *   - CC is Pushpa, Shivani, CRM and Mansi (same 4 desks the other Off-Lease
 *     digests already copy — see e.g. deployedSummaryDigest.service.js's own
 *     REPORT_RECIPIENTS).
 *
 * `row` = the pre-save row (identity columns never change in a Stage 3
 * save); `mergedRow` = that same row with this submission's own payload
 * overlaid on top of the Stage 3 column range, so the email reflects
 * exactly what was just saved rather than the stale pre-save snapshot — same
 * overlay technique the Stage 1 notification block above already uses.
 *
 * `toOverride` (test use only — see scripts that call this directly) sends to
 * a different address instead of the submitted Email ID, so the real
 * content can be checked without notifying a real inspector.
 */
const OL_STAGE4_SUBMISSION_EMAIL = false;
const OL_STAGE3_EMAIL_CC = [
  'pushpa.shetty@crystalgroup.in', 'shivani.dhall@crystalgroup.in',
  'crm@crystalgroup.in', 'mansi.agarwal@crystalgroup.in'
];

/** Who the Stage 4 submission mail goes to. That mail carries Sitaram's
 *  estimates, so it must never reach the CLIENT — and the form's Email ID now
 *  holds the client's address (see the Stage 4 prefill). Any address that is
 *  the client's is taken out of TO; if nothing is left, Shivani is the TO and
 *  the rest stay on CC. Pure. */
export function stage4InspectionMailRecipients(emailCell, clientEmailCell, ccList) {
  const raw = safeStr(emailCell).trim();
  const clientSet = new Set(parseClientEmails(clientEmailCell).map((e) => e.toLowerCase()));
  const tokens = raw.split(/[,;]+/).map((t) => t.trim()).filter(Boolean);
  const kept = tokens.filter((t) => !clientSet.has(t.toLowerCase()));
  if (kept.length === tokens.length) return { to: raw, cc: ccList };
  if (kept.length) return { to: kept.join(','), cc: ccList };
  const first = 'shivani.dhall@crystalgroup.in';
  return { to: first, cc: ccList.filter((e) => e.toLowerCase() !== first) };
}

export async function _sendOffLeaseInspectionEmail(mergedRow, row, toOverride) {
  const containerNo = safeStr(row[0]);
  const clientName = safeStr(mergedRow[5]);
  const size = safeStr(mergedRow[2]);
  const estimateTotal = _olInspectionEstimateTotal(mergedRow);
  const totalBilling = estimateTotal != null ? `₹${_olMoney(estimateTotal)}` : '-';

  const routed = stage4InspectionMailRecipients(mergedRow[OL_STAGE3_EMAIL_COL], mergedRow[OL_CLIENT_EMAIL_COL], OL_STAGE3_EMAIL_CC);
  const to = toOverride || routed.to;
  if (!to) {
    console.error(`[OL-STAGE3-INSPECTION-EMAIL] no Email ID on the submission for ${containerNo} — nothing sent`);
    return;
  }

  const subject = `Inspection Checklist Submitted – ${containerNo}`;

  const th = (s) => `<th style="padding:6px 10px;border:1px solid #ddd;background:#f4f4f4;font-size:12.5px;text-align:left;white-space:nowrap;">${s}</th>`;
  const td = (s) => `<td style="padding:6px 10px;border:1px solid #ddd;font-size:12.5px;">${s || '-'}</td>`;

  /* Container Inspection / Machine Check — one row per point that has ANY
     value recorded, same filter getOffLeaseStageDetail's own readPoints()
     uses, so a point nobody touched doesn't pad the email with blank rows. */
  const pointRows = (points) => points
    .map((p) => ({
      n: p.n, item: p.item,
      status: safeStr(mergedRow[p.status]).trim(),
      estimate: fmtNumCell(mergedRow[p.estimate]),
      photo: safeStr(mergedRow[p.photo]).trim(),
      remark: safeStr(mergedRow[p.remark]).trim()
    }))
    .filter((p) => p.status || p.estimate || p.photo || p.remark);
  const inspectionRows = pointRows(OL_INSPECTION_POINTS);
  const machineRows = pointRows(OL_MACHINE_POINTS);

  // Site Cabin Fittings — only present at all for a Site Cabin container
  // (see OL_CABIN_ITEMS), same shape as the Condition/Photo/Remark table
  // the app's own Stage 4 form shows once an item falls short of its Qty.
  const cabinRows = OL_CABIN_ITEMS
    .map((c, i) => ({
      n: i + 1, item: c.item,
      qty: cabinExpectedQty(c, size),
      available: sanitizeCabinAvailable(mergedRow[c.col]),
      status: safeStr(mergedRow[c.statusCol]).trim(),
      photo: safeStr(mergedRow[c.photoCol]).trim(),
      remark: safeStr(mergedRow[c.remarkCol]).trim()
    }))
    .filter((c) => c.available !== '');

  /* Damage photos EMBEDDED in the email itself, not just a "View" link —
     explicit request 2026-11-17 ("jab inspection ka mail jata hai na tho
     mails pe bhi jana chhaiye hai"). Every photo URL across all three
     tables, downloaded ONCE in parallel and attached as a cid: inline
     image — nodemailer's own mechanism for this, and the one
     downloadFromDrive/extractFileId (googleDrive.service.js) were already
     written for but never wired up until now. A unique cid per row (not
     per photo URL) even though two rows could theoretically share a file —
     simpler, and the cost is at most one duplicate download in a case that
     essentially never happens. Any download failure (deleted file, a
     permissions change) falls back to the plain "View" link rather than
     breaking the whole notification — matches downloadFromDrive's own
     documented contract. */
  const photoJobs = [];
  for (const [rows, prefix] of [[inspectionRows, 'insp'], [machineRows, 'mach'], [cabinRows, 'cabin']]) {
    for (const r of rows) {
      if (!r.photo) continue;
      photoJobs.push({ cid: `${prefix}-photo-${r.n}`, url: r.photo });
    }
  }
  const attachments = [];
  await Promise.all(photoJobs.map(async (job) => {
    const fileId = extractFileId(job.url);
    const buffer = fileId ? await downloadFromDrive(fileId) : null;
    if (buffer) attachments.push({ filename: `${job.cid}.jpg`, content: buffer, cid: job.cid });
  }));
  const embeddedCids = new Set(attachments.map((a) => a.cid));
  const tdPhoto = (prefix, n, url) => {
    const cid = `${prefix}-photo-${n}`;
    if (!url) return `<td style="padding:6px 10px;border:1px solid #ddd;font-size:12.5px;">-</td>`;
    if (embeddedCids.has(cid)) {
      return `<td style="padding:6px 10px;border:1px solid #ddd;"><img src="cid:${cid}" alt="Damage photo" style="max-width:120px;max-height:90px;border-radius:4px;display:block;" /></td>`;
    }
    return `<td style="padding:6px 10px;border:1px solid #ddd;font-size:12.5px;"><a href="${url}" target="_blank">View</a></td>`;
  };

  const pointTable = (title, rows, prefix) => {
    if (!rows.length) return '';
    return `
      <h4 style="font-family:Arial,sans-serif;margin:16px 0 6px;">${title}</h4>
      <table style="border-collapse:collapse;font-family:Arial,sans-serif;width:100%;">
        <tr>${th('#')}${th('Item')}${th('Condition')}${th('Estimate')}${th('Photo')}${th('Remark')}</tr>
        ${rows.map((p) => `<tr>${td(p.n)}${td(p.item)}${td(p.status)}${td(p.estimate)}${tdPhoto(prefix, p.n, p.photo)}${td(p.remark)}</tr>`).join('')}
      </table>`;
  };
  const cabinSection = cabinRows.length ? `
    <h4 style="font-family:Arial,sans-serif;margin:16px 0 6px;">Site Cabin Fittings</h4>
    <table style="border-collapse:collapse;font-family:Arial,sans-serif;width:100%;">
      <tr>${th('#')}${th('Item')}${th('Qty')}${th('Available')}${th('Condition')}${th('Photo')}${th('Remark')}</tr>
      ${cabinRows.map((c) => `<tr>${td(c.n)}${td(c.item)}${td(c.qty)}${td(c.available)}${td(c.status)}${tdPhoto('cabin', c.n, c.photo)}${td(c.remark)}</tr>`).join('')}
    </table>` : '';

  const hours = fmtNumCell(mergedRow[OL_TECHNICIAN_HOURS_COL]);
  const techCost = fmtNumCell(mergedRow[OL_TECHNICIAN_COST_COL]);
  const technicianLine = (hours !== '' || techCost !== '')
    ? `<p style="font-family:Arial,sans-serif;font-size:13px;">Technician Hours: ${hours || '-'} &nbsp; Technician Cost: ${techCost !== '' ? `₹${_olMoney(techCost)}` : '-'}</p>`
    : '';

  /* "Repair Estimate Summary" — explicit request 2026-11-16 ("yah bhi mail
     pe jana chahiye", pointing at this exact table): the SAME Section/Item/
     Condition/Remarks/Amount breakdown + Total Estimate row Stage 5's own
     Cost Reference card shows (StageDetailModal.jsx's buildCostReferenceLines)
     — every point with an ESTIMATE > 0 regardless of status, plus
     technician labour. Deliberately a SEPARATE list from pointSection()
     above: that one lists every point touched at all (for the full record),
     this one is the condensed, costed-only view the reconciler actually
     bills off. */
  const costLines = [];
  for (const [points, section] of [[OL_INSPECTION_POINTS, 'Inspection'], [OL_MACHINE_POINTS, 'Machine Check']]) {
    for (const p of points) {
      const amount = Number(safeStr(mergedRow[p.estimate]).trim().replace(/,/g, '')) || 0;
      if (amount > 0) {
        costLines.push({ section, item: p.item, status: safeStr(mergedRow[p.status]).trim(), remark: safeStr(mergedRow[p.remark]).trim(), amount });
      }
    }
  }
  if (hours !== '' && Number(hours) > 0 || (techCost !== '' && Number(techCost) > 0)) {
    costLines.push({
      section: 'Labour',
      item: `Technician (${hours || 0} hr @ ${OL_TECHNICIAN_RATE_PER_HOUR.toLocaleString('en-IN')}/hr)`,
      status: '', remark: '', amount: Number(techCost) || 0
    });
  }
  const costSection = costLines.length ? `
    <h4 style="font-family:Arial,sans-serif;margin:16px 0 6px;">Repair Estimate Summary</h4>
    <table style="border-collapse:collapse;font-family:Arial,sans-serif;width:100%;">
      <tr>${th('Section')}${th('Item')}${th('Condition')}${th('Remarks')}${th('Amount')}</tr>
      ${costLines.map((l) => `<tr>${td(l.section)}${td(l.item)}${td(l.status)}${td(l.remark)}${td(`₹${_olMoney(l.amount)}`)}</tr>`).join('')}
      <tr><td colspan="4" style="padding:6px 10px;border:1px solid #ddd;font-size:12.5px;"><strong>Total Estimate</strong></td>${td(`<strong>₹${_olMoney(costLines.reduce((s, l) => s + l.amount, 0))}</strong>`)}</tr>
    </table>` : '';

  const html = `
    <p style="font-family:Arial,sans-serif;">The Inspection Checklist for <strong>${containerNo}</strong> has just been submitted.</p>
    <table style="border-collapse:collapse;font-family:Arial,sans-serif;">
      <tr>${th('Container No')}${td(containerNo)}</tr>
      <tr>${th('Client Name')}${td(clientName)}</tr>
      <tr>${th('Inspection Report Total Billing')}${td(totalBilling)}</tr>
    </table>
    ${costSection}
    ${pointTable('Container Inspection Checklist', inspectionRows, 'insp')}
    ${pointTable('Machine Check', machineRows, 'mach')}
    ${technicianLine}
    ${cabinSection}
  `;

  const body = [
    `Container No: ${containerNo}`,
    `Client Name: ${clientName || '-'}`,
    `Inspection Report Total Billing: ${totalBilling}`,
    '',
    'Full checklist details (per-point condition, estimate, photo, remark) are in the HTML version of this email.'
  ].join('\n');

  await sendMail({ to, cc: OL_STAGE3_EMAIL_CC.join(','), subject, body, html, attachments });
  console.log(`[OL-STAGE3-INSPECTION-EMAIL] sent to ${to} for ${containerNo}`);
}

/* TESTING MODE — explicit instruction 2026-12-07 ("stage 4a abhi tetsing kar
   raha hu mai tho iska mails hai na audtior ko hi bhjen ahaa abhi ke liye"):
   while Stage 4A is being tested, the decision notification goes to
   auditor@crystalgroup.in ALONE, with no CC, so a real desk is never mailed
   on a test approval. Same convention renewalReminderDigest.service.js's own
   TO_RECIPIENTS already uses for exactly this reason.

   The production recipients below are fully wired and still resolved on every
   send (including the Sales CRM sale-person lookup, so that path is genuinely
   exercised during testing) — they are listed in the test mail's own header
   instead of being mailed, which is what makes the routing verifiable without
   notifying anyone. TO GO LIVE: set OL_4A_EMAIL_TESTING to false. Nothing
   else needs to change.

   WENT LIVE 2026-12-07 ("ab mail kar do jisko jisko bola tha") — testing on
   CICU4881946 confirmed the two totals, the untouched-line fallback, an
   approver-added line item and the embedded damage photos all came through
   correctly. Set back to true if this ever needs testing again. */
const OL_4A_EMAIL_TESTING = false;
const OL_4A_TEST_RECIPIENT = 'auditor@crystalgroup.in';

/** The Stage 4A line-item report (inspector vs approver vs final amount, damage
 *  photos embedded inline) as reusable pieces — shared by the Stage 4A decision
 *  mail and the Stage 4.5 "please raise PI / Tax Invoice" mail so both show the
 *  exact same figures. */
export async function _buildInspectionReport(row, items, cidPrefix = 'appr-photo', { finalOnly = false } = {}) {
  /* Inspector-side lookup by item name — OL_INSPECTION_POINTS and
     OL_MACHINE_POINTS are the same two lists _seedInspectionApprovalItems
     built the approver's grid from, so every seeded line finds its match;
     a line Akash ADDED himself simply has no inspector side, and falls
     through to blanks rather than borrowing another item's photo. */
  const inspectorByItem = new Map();
  for (const [points, section] of [[OL_INSPECTION_POINTS, 'Inspection'], [OL_MACHINE_POINTS, 'Machine Check']]) {
    for (const p of points) {
      inspectorByItem.set(`${section}||${p.item}`, {
        status: safeStr(row[p.status]).trim(),
        estimate: fmtNumCell(row[p.estimate]),
        photo: safeStr(row[p.photo]).trim(),
        remark: safeStr(row[p.remark]).trim()
      });
    }
  }

  const num = (v) => {
    const n = Number(safeStr(v).trim().replace(/,/g, ''));
    return Number.isFinite(n) ? n : 0;
  };

  const lines = (Array.isArray(items) ? items : []).map((it, i) => {
    const section = safeStr(it?.section).trim();
    const item = safeStr(it?.item).trim();
    const insp = inspectorByItem.get(`${section}||${item}`) || {};
    const original = safeStr(it?.originalEstimate).trim() || insp.estimate || '';
    const akash = safeStr(it?.akashAmount).trim();
    return {
      n: i + 1,
      section,
      item,
      status: safeStr(it?.status).trim() || insp.status || '',
      original,
      akash,
      // One rule, one definition — same helper the stored JSON uses, so the
      // mail can never disagree with the sheet about a line's final figure.
      final: _olFinalLineAmount({ akashAmount: akash, originalEstimate: original }),
      changed: akash !== '' && num(akash) !== num(original),
      inspectorRemark: insp.remark || '',
      approverRemark: safeStr(it?.remark).trim(),
      photo: safeStr(it?.photo).trim() || insp.photo || ''
    };
  }).filter((l) => l.item);

  const originalTotal = lines.reduce((s, l) => s + num(l.original), 0);
  const finalTotal = lines.reduce((s, l) => s + num(l.final), 0);

  // Damage photos embedded inline, same mechanism/fallback as _sendOffLeaseInspectionEmail.
  const attachments = [];
  await Promise.all(lines.map(async (l) => {
    if (!l.photo) return;
    const fileId = extractFileId(l.photo);
    const buffer = fileId ? await downloadFromDrive(fileId) : null;
    if (buffer) attachments.push({ filename: `${cidPrefix}-${l.n}.jpg`, content: buffer, cid: `${cidPrefix}-${l.n}` });
  }));
  const embeddedCids = new Set(attachments.map((a) => a.cid));

  const th = (s) => `<th style="padding:6px 10px;border:1px solid #ddd;background:#f4f4f4;font-size:12.5px;text-align:left;white-space:nowrap;">${s}</th>`;
  const td = (s) => `<td style="padding:6px 10px;border:1px solid #ddd;font-size:12.5px;">${s === '' || s == null ? '-' : s}</td>`;
  const tdPhoto = (l) => {
    if (!l.photo) return `<td style="padding:6px 10px;border:1px solid #ddd;font-size:12.5px;">-</td>`;
    if (embeddedCids.has(`${cidPrefix}-${l.n}`)) {
      return `<td style="padding:6px 10px;border:1px solid #ddd;"><img src="cid:${cidPrefix}-${l.n}" alt="Damage photo" style="max-width:120px;max-height:90px;border-radius:4px;display:block;" /></td>`;
    }
    return `<td style="padding:6px 10px;border:1px solid #ddd;font-size:12.5px;"><a href="${l.photo}" target="_blank">View</a></td>`;
  };
  const money = (v) => (safeStr(v).trim() === '' ? '-' : `₹${_olMoney(v)}`);

  const itemsTable = lines.length ? `
    <table style="border-collapse:collapse;font-family:Arial,sans-serif;width:100%;">
      <tr>${th('#')}${th('Section')}${th('Item')}${th('Condition')}${finalOnly ? '' : th("Sitaram's Estimate") + th('CEO Approval')}${th('Final Amount')}${th('Photo')}${th("Sitaram's Remark")}</tr>
      ${lines.map((l) => `<tr>${td(l.n)}${td(l.section)}${td(l.item)}${td(l.status)}${finalOnly ? '' : td(money(l.original)) + td(l.akash === '' ? '<span style="color:#888;">Not changed</span>' : money(l.akash))}${td(l.changed ? `<strong style="color:#b45309;">${money(l.final)}</strong>` : money(l.final))}${tdPhoto(l)}${td(l.inspectorRemark)}</tr>`).join('')}
      <tr>
        <td colspan="4" style="padding:6px 10px;border:1px solid #ddd;font-size:12.5px;"><strong>Total</strong></td>
        ${finalOnly ? '' : td(`<strong>₹${_olMoney(originalTotal)}</strong>`) + td('')}
        ${td(`<strong>₹${_olMoney(finalTotal)}</strong>`)}
        <td colspan="2" style="padding:6px 10px;border:1px solid #ddd;"></td>
      </tr>
    </table>` : '<p style="font-family:Arial,sans-serif;font-size:13px;">No costed line items were recorded for this container.</p>';

  return { lines, originalTotal, finalTotal, itemsTable, attachments, th, td, money };
}

/**
 * Stage 4A (Inspection Approval) decision notification — explicit request
 * 2026-12-07 ("dono ka value shivani maam ko mail jayega samjhe and pushpa
 * and mansi ... sitaram filed add hoga yah bhi jayega and image bhi").
 *
 * Shows BOTH figures side by side on every line: the inspector's own Stage 4
 * estimate (what Sitaram costed) and the approver's amount (what Akash
 * typed), plus the Final Amount actually carried forward. That last column
 * follows the SAME rule _olApprovedInspectionTotal already uses for the
 * Stage 4.5 prefill — Akash's number only where he actually typed one, the
 * inspector's original everywhere he left the cell alone. A line he never
 * touched therefore reads 3000 / — / 3000, not a blank or a zero, which is
 * the exact confusion this request came from.
 *
 * Stage 4's own inspector-side fields (condition, remark, damage photo) are
 * read back out of the live sheet row by item name rather than trusted from
 * the submitted `items` payload — that payload is seeded once and then owned
 * by the approver's browser, so the sheet is the better source for anything
 * the approver does not edit. Photos are embedded inline as cid: attachments,
 * identical to _sendOffLeaseInspectionEmail above.
 *
 * Best-effort by contract: every caller wraps it in try/catch, because a mail
 * failure must never roll back or block an approval that is already written.
 */
async function _sendInspectionApprovalDecisionEmail(row, containerNo, finalStatus, items, approverEmail, remarks) {
  const clientName = safeStr(row[5]);
  const leaseId = safeStr(row[1]);

  const { lines, originalTotal, finalTotal, itemsTable, attachments, th, td, money } = await _buildInspectionReport(row, items);

  const subject = `Inspection Approval ${finalStatus} – ${containerNo}`;
  const html = `
    <p style="font-family:Arial,sans-serif;">Stage 4A (Inspection Approval) for <strong>${containerNo}</strong> has been <strong>${finalStatus}</strong>.</p>
    <table style="border-collapse:collapse;font-family:Arial,sans-serif;">
      <tr>${th('Container No')}${td(containerNo)}</tr>
      <tr>${th('Lease ID')}${td(leaseId)}</tr>
      <tr>${th('Client Name')}${td(clientName)}</tr>
      <tr>${th('Decision')}${td(finalStatus)}</tr>
      <tr>${th('Decided By')}${td(approverEmail)}</tr>
      <tr>${th('Remarks')}${td(safeStr(remarks).trim())}</tr>
      <tr>${th("Sitaram's Estimate Total")}${td(`₹${_olMoney(originalTotal)}`)}</tr>
      <tr>${th("Akash Sir's Approved Total")}${td(`₹${_olMoney(finalTotal)}`)}</tr>
    </table>
    <h4 style="font-family:Arial,sans-serif;margin:16px 0 6px;">Line Items — Sitaram vs Akash Sir</h4>
    ${itemsTable}
    <p style="font-family:Arial,sans-serif;font-size:12px;color:#666;">"Not changed" means Akash Sir left Sitaram's estimate as it was; that original figure is carried into Final Amount.</p>
  `;

  const body = [
    `Container No: ${containerNo}`,
    `Lease ID: ${leaseId || '-'}`,
    `Client Name: ${clientName || '-'}`,
    `Decision: ${finalStatus}`,
    `Decided By: ${approverEmail || '-'}`,
    `Remarks: ${safeStr(remarks).trim() || '-'}`,
    `Sitaram's Estimate Total: ₹${_olMoney(originalTotal)}`,
    `Akash Sir's Approved Total: ₹${_olMoney(finalTotal)}`,
    '',
    'Per-line inspector vs approved amounts and damage photos are in the HTML version of this email.'
  ].join('\n');

  // Same recipient set as every other Off-Lease notification (explicit
  // request 2026-12-07: "shivani mansi pushpa crm and sale person").
  const resolveSalePerson = await getSalePersonResolver();
  const salePersonName = resolveSalePerson(row[5]) || '';
  const salePersonEmail = salePersonName ? emailForSalePerson(salePersonName) : null;
  const liveTo = 'shivani.dhall@crystalgroup.in';
  const liveCc = ['pushpa.shetty@crystalgroup.in', 'crm@crystalgroup.in', 'mansi.agarwal@crystalgroup.in', salePersonEmail].filter(Boolean);

  // See OL_4A_EMAIL_TESTING above — auditor only until Stage 4A testing ends.
  const to = OL_4A_EMAIL_TESTING ? OL_4A_TEST_RECIPIENT : liveTo;
  const cc = OL_4A_EMAIL_TESTING ? '' : liveCc.join(',');
  const testBanner = OL_4A_EMAIL_TESTING
    ? `<div style="font-family:Arial,sans-serif;font-size:12.5px;background:#fff7ed;border:1px solid #fdba74;border-radius:4px;padding:10px;margin-bottom:14px;">
         <strong>TEST MODE — this mail was sent only to ${OL_4A_TEST_RECIPIENT}.</strong><br />
         In production it would go to <strong>${liveTo}</strong>, CC ${liveCc.join(', ') || '(none)'}.
       </div>`
    : '';

  await sendMail({
    to,
    cc,
    subject: OL_4A_EMAIL_TESTING ? `[TEST] ${subject}` : subject,
    body: OL_4A_EMAIL_TESTING ? `*** TEST MODE — would go to ${liveTo}, CC ${liveCc.join(', ') || '(none)'} ***\n\n${body}` : body,
    html: `${testBanner}${html}`,
    attachments
  });
  console.log(`[OL-4A-EMAIL] Inspection Approval ${finalStatus} notification sent for ${containerNo} -> ${to}${OL_4A_EMAIL_TESTING ? ' (TEST MODE)' : ''} (sale person: ${salePersonName || 'unresolved'} -> ${salePersonEmail || 'no CC'})`);
}

/* ---- Inspection report to the CLIENT after Stage 4A approval (request 2027-01-01) ----
   "client emails crm, cc shivani pushpa ... only final billing ... total amount and
   the approval date not shown ... crystal logo ... client email daal to automatically
   fetch, approval ke baad yahi email pe inspection report". The client's address is the
   one typed into the Off-Lease form (Client Email, OL_CLIENT_EMAIL_COL) — read straight
   off the record, never re-typed. To: the client address(es) + CRM. CC: Shivani + Pushpa.
   Each line shows only its FINAL amount (no estimates, no total, no approver name or
   date), with the Crystal logo, and the same report goes as a PDF. CC (2027-01-01):
   Mansi, Shivani and Pushpa. */
const OL_CLIENT_REPORT_TO_CRM = 'crm@crystalgroup.in';
const OL_CLIENT_REPORT_CC = ['mansi.agarwal@crystalgroup.in', 'shivani.dhall@crystalgroup.in', 'pushpa.shetty@crystalgroup.in'];
const OL_CLIENT_REPORT_TEST_MODE = false;              // true = auditor only
const OL_CLIENT_REPORT_TEST_RECIPIENT = 'auditor@crystalgroup.in';
const OL_EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;

/** Valid addresses out of the free-text Client Email cell ("a@x.com, b@y.com"). */
export function parseClientEmails(cell) {
  return [...new Set(safeStr(cell).split(/[,;\s]+/).map((e) => e.trim()).filter((e) => OL_EMAIL_RE.test(e)))];
}

/** Where the client's inspection report goes: the Client Email from the
 *  off-lease form plus the Stage 4 form's Email ID (which is prefilled from it),
 *  minus any Crystal address — an old record may still carry the inspector's own
 *  address in Email ID, and the client report must not go there. Pure. */
export function clientReportRecipients(clientEmailCell, stage4EmailCell) {
  const fromStage4 = parseClientEmails(stage4EmailCell).filter((e) => !/@crystalgroup\.in$/i.test(e));
  return [...new Set([...parseClientEmails(clientEmailCell), ...fromStage4].map((e) => e.toLowerCase()))];
}

let _crystalLogoBuf;
function _crystalLogo() {
  if (_crystalLogoBuf === undefined) {
    try { _crystalLogoBuf = _readFileSync(new URL('../assets/crystal-logo.png', import.meta.url)); } catch (e) { _crystalLogoBuf = null; }
  }
  return _crystalLogoBuf;
}

/** The client copy of the inspection report as HTML + text. Pure: no I/O. */
export function buildClientInspectionReportMail({ leaseId, containerNo, clientName, lines, photoCids, hasLogo, noClientEmail }) {
  const th = (s) => `<th style="padding:6px 10px;border:1px solid #ddd;background:#f4f4f4;font-size:12.5px;text-align:left;white-space:nowrap;">${s}</th>`;
  const td = (s) => `<td style="padding:6px 10px;border:1px solid #ddd;font-size:12.5px;">${s === '' || s == null ? '-' : s}</td>`;
  const money = (v) => (safeStr(v).trim() === '' ? '-' : `₹${_olMoney(v)}`);
  const cids = photoCids instanceof Set ? photoCids : new Set();
  const photoCell = (l) => {
    if (!l.photo) return td('');
    if (cids.has(`cr-photo-${l.n}`)) return `<td style="padding:6px 10px;border:1px solid #ddd;"><img src="cid:cr-photo-${l.n}" alt="Photo" style="max-width:120px;max-height:90px;border-radius:4px;display:block;" /></td>`;
    return td(`<a href="${_escHtml(l.photo)}" target="_blank">View</a>`);
  };
  const remarkOf = (l) => [l.inspectorRemark, l.approverRemark && `Approver: ${l.approverRemark}`].filter(Boolean).join(' | ');
  const table = (lines || []).length ? `
    <table style="border-collapse:collapse;font-family:Arial,sans-serif;width:100%;">
      <tr>${th('#')}${th('Item')}${th('Condition')}${th('Final Amount')}${th('Photo')}${th('Remark')}</tr>
      ${lines.map((l) => `<tr>${td(l.n)}${td(_escHtml([l.section, l.item].filter(Boolean).join(' — ')))}${td(_escHtml(l.status))}${td(money(l.final))}${photoCell(l)}${td(_escHtml(remarkOf(l)))}</tr>`).join('')}
    </table>` : '<p style="font-family:Arial,sans-serif;font-size:13px;">No costed line items were recorded for this container.</p>';
  const banner = noClientEmail
    ? `<div style="font-family:Arial,sans-serif;font-size:12.5px;background:#fff7ed;border:1px solid #fdba74;border-radius:4px;padding:10px;margin-bottom:14px;">No client email was entered when this container was off-leased, so this report was <strong>not sent to the client</strong>. Please forward it.</div>`
    : '';
  const html = `<div style="font-family:Arial,sans-serif;font-size:13px;">
    ${banner}
    ${hasLogo ? '<p style="margin:0 0 14px;"><img src="cid:crystal-logo" alt="Crystal" style="height:42px;" /></p>' : ''}
    <h3 style="margin:0 0 8px;">Inspection Report</h3>
    <table style="border-collapse:collapse;font-family:Arial,sans-serif;margin-bottom:12px;">
      <tr>${th('Container No')}${td(_escHtml(containerNo))}</tr>
      <tr>${th('Off-Lease ID')}${td(_escHtml(leaseId))}</tr>
      <tr>${th('Client Name')}${td(_escHtml(clientName))}</tr>
    </table>
    ${table}
    <p style="font-size:12px;color:#666;margin-top:14px;">The inspection report is also attached as a PDF.</p>
  </div>`;
  const body = [`Inspection Report`, `Container: ${containerNo}`, `Off-Lease ID: ${leaseId || '-'}`, `Client: ${clientName || '-'}`, '',
    ...(lines || []).map((l) => `${l.n}. ${[l.section, l.item].filter(Boolean).join(' — ')} | ${l.status || '-'} | ${money(l.final)}`), '',
    'The inspection report is attached as a PDF.'].join('\n');
  return { subject: `Inspection Report — ${leaseId ? `${leaseId} · ` : ''}${containerNo} (${clientName || '-'})`, html, body };
}

/** Mail the approved inspection report to the client. Best-effort (the caller
 *  wraps it): a mail problem must never undo an approval already written. */
export async function _sendInspectionReportToClient(row, containerNo, items, opts = {}) {
  const clientName = safeStr(row[5]);
  const leaseId = safeStr(row[1]);
  const clientEmails = clientReportRecipients(row[OL_CLIENT_EMAIL_COL], row[OL_STAGE3_EMAIL_COL]);
  const rep = await _buildInspectionReport(row, items, 'cr-photo', { finalOnly: true });
  /* Client copy: no approver (CEO) remark — only the inspection remark per line. */
  for (const l of rep.lines) l.approverRemark = '';
  const logo = _crystalLogo();
  const attachments = [...rep.attachments];
  if (logo) attachments.push({ filename: 'crystal-logo.png', content: logo, cid: 'crystal-logo' });
  const mail = buildClientInspectionReportMail({
    leaseId, containerNo, clientName, lines: rep.lines,
    photoCids: new Set(rep.attachments.map((a) => a.cid)), hasLogo: !!logo, noClientEmail: !clientEmails.length
  });
  try {
    const photoBufs = new Map();
    for (const a of rep.attachments) {
      const m = /-(\d+)\.jpg$/.exec(a.filename || '');
      if (m) photoBufs.set(Number(m[1]), a.content);
    }
    const pdf = await buildInspectionReportPdf({ containerNo, clientName, leaseId, lines: rep.lines, originalTotal: rep.originalTotal, finalTotal: rep.finalTotal, photos: photoBufs, client: true, logo });
    attachments.push({ filename: `Inspection-Report-${containerNo}.pdf`, content: pdf, contentType: 'application/pdf' });
  } catch (e) { console.error('[OL-CLIENT-REPORT] PDF failed (mail still sent):', e?.message || e); }

  const liveTo = [...clientEmails, OL_CLIENT_REPORT_TO_CRM];
  /* opts.to = a one-off test send (scripts only): goes to that address alone. */
  const testTo = opts.to || (OL_CLIENT_REPORT_TEST_MODE ? OL_CLIENT_REPORT_TEST_RECIPIENT : '');
  const to = testTo || liveTo.join(',');
  const cc = testTo ? '' : OL_CLIENT_REPORT_CC.join(',');
  const testNote = `TEST — the real mail goes to ${liveTo.join(', ')}, CC ${OL_CLIENT_REPORT_CC.join(', ')}`;
  const sent = await sendMail({
    to, cc,
    subject: testTo ? `[TEST] ${mail.subject}` : mail.subject,
    body: testTo ? `*** ${testNote} ***\n\n${mail.body}` : mail.body,
    html: testTo ? `<div style="font-family:Arial,sans-serif;font-size:12.5px;background:#fff7ed;border:1px solid #fdba74;border-radius:4px;padding:10px;margin-bottom:14px;"><strong>${_escHtml(testNote)}</strong></div>${mail.html}` : mail.html,
    attachments
  });
  if (!sent?.ok || sent.stub) console.error('[OL-CLIENT-REPORT] not sent:', sent?.error || 'mail not configured');
  else console.log(`[OL-CLIENT-REPORT] ${containerNo}: -> ${to} (cc ${cc || 'none'})${OL_CLIENT_REPORT_TEST_MODE ? ' (TEST MODE)' : ''}`);
}

/* =============================================
   FILL BLANKS FROM DEPLOYED SHEET
============================================= */
async function _fillBlanksFromDeployed(res, want) {
  try {
    const { rows } = await getSheetDataFromMongo(SHEETS.DEPLOYED);
    for (const row of rows) {
      if (normKey(row[0]) !== want) continue;
      const fill = (key, val) => {
        const cur = res[key];
        if (cur == null || String(cur).trim() === '') res[key] = val;
      };
      /* Do NOT fill Client Code / Client Name from here — the client always
         comes from Off-Lease Tracking (cols E/F); see original comment. */
      fill('size', safeStr(row[2]));
      fill('type', safeStr(row[3]));
      fill('location', safeStr(row[4]));
      fill('deployedDate', formatDateVal(row[6]));
      fill('validUpto', formatDateVal(row[7]));
      return;
    }
  } catch (e) { console.error('[OL-LOOKUP] deployed fill:', e?.message || e); }
}

/** Same stage/approval classification getOffLeaseContainerDetail computes
 *  for one container's full detail view, trimmed to just what a pipeline
 *  list needs (no per-field "Filled Stage Data" — that's detail-only). */
/* =============================================
   BILLING (Billing Sales sheet -> Off-Lease report)
============================================= */
/* Billing Sales column positions. Joined on Container No.: that sheet has no
   Lease ID column at all, so the container number is the only key available
   (verified 2026-08-11 — 117 Billing rows match an Off-Lease container, 0
   match a Lease ID). */
const BS_CONTAINER = 0, BS_CLIENT_NAME = 2, BS_BILLING_RANGE = 18,
  BS_BILL_AMOUNT = 19, BS_MONTH = 21, BS_YEAR = 22,
  BS_INVOICE_ATTACHMENT = 28, BS_INVOICE_NO = 30;

/**
 * Billing Sales rows for one container AND client, plus the billed total.
 *
 * BOTH keys are required. A container number is reused across clients over
 * time — TRIU6681671 alone appears under two different clients — so matching
 * on the container alone pulled another client's invoices onto the report.
 *
 * Falls back to container-only when the Off-Lease record has no client name,
 * since an empty client would otherwise match nothing at all.
 */
async function _findBillingForContainer(want, wantClient) {
  const empty = { records: [], count: 0, totalBilling: 0 };
  const client = safeStr(wantClient).trim().toLowerCase();
  try {
    const { rows } = await getSheetDataFromMongo(SHEETS.BILLING_SALES);
    const records = [];
    for (const r of rows) {
      if (normKey(r[BS_CONTAINER]) !== want) continue;
      if (client && safeStr(r[BS_CLIENT_NAME]).trim().toLowerCase() !== client) continue;
      records.push({
        container: safeStr(r[BS_CONTAINER]).trim(),
        clientName: safeStr(r[BS_CLIENT_NAME]).trim(),
        invoiceNo: safeStr(r[BS_INVOICE_NO]).trim(),
        amount: fmtNumCell(r[BS_BILL_AMOUNT]),
        attachment: safeStr(r[BS_INVOICE_ATTACHMENT]).trim(),
        billingRange: safeStr(r[BS_BILLING_RANGE]).trim(),
        period: [safeStr(r[BS_MONTH]).trim(), safeStr(r[BS_YEAR]).trim()].filter(Boolean).join('/')
      });
    }
    if (!records.length) return empty;
    const totalBilling = records.reduce((sum, x) => {
      const n = Number(String(x.amount).replace(/,/g, ''));
      return sum + (Number.isFinite(n) ? n : 0);
    }, 0);
    return { records, count: records.length, totalBilling };
  } catch (e) {
    console.error('[OL-BILLING]', e?.message || e);
    return empty;
  }
}

/** Invoice numbers are written with inconsistent separators and case across
 *  systems ("QUA/APR65/26-27", "QUA-APR65-26-27", lower case). Compared on
 *  alphanumerics alone so those all match. */
const normInvoiceNo = (v) => safeStr(v).toUpperCase().replace(/[^A-Z0-9]/g, '');

/**
 * Invoice number -> its attachment link, from the Billing Sales sheet.
 *
 * Keyed on the INVOICE NUMBER alone, deliberately — not container + client
 * like _findBillingForContainer. An attachment belongs to the invoice, and the
 * container/client join finds nothing for most records (HNKU6063239 has three
 * invoices in the Accounts API and zero Billing Sales rows, because the two
 * systems spell the client differently: "Draeger India Pvt Ltd" vs
 * "Draeger India Pvt. Ltd."). The invoice number is the one field both sides
 * agree on, so it is the one to match on.
 */
export async function getInvoiceAttachments(invoiceNos) {
  const want = new Set((invoiceNos || []).map(normInvoiceNo).filter(Boolean));
  const out = {};
  if (!want.size) return out;

  try {
    const { rows } = await getSheetDataFromMongo(SHEETS.BILLING_SALES);
    for (const r of rows) {
      const key = normInvoiceNo(r[BS_INVOICE_NO]);
      if (!key || !want.has(key) || out[key]) continue;
      const link = safeStr(r[BS_INVOICE_ATTACHMENT]).trim();
      if (link) out[key] = link;
    }
  } catch (e) {
    console.error('[OL-INVOICE-ATTACH]', e?.message || e);
  }
  return out;
}

/** The Off-Lease sheet's own client cell is sometimes blank at intimation
 *  time; fall back to what the lease/order sheets say. */
function _clientNameFallback(leaseInfo) {
  return safeStr(leaseInfo?.clientName || '');
}

/**
 * @param gatedIn true when this container's LATEST Stage 3 (Gate In) form
 *   row shows "Inward (Gate-In)" — see stage3Form.service.js. Gate In has no
 *   status column left to fill, so this substitutes for it here exactly as
 *   it does in getOffLeaseData's queue gating; without it the dashboard
 *   would show every gated-in container permanently stuck at Stage 3 (Gate
 *   In), the same class of scorecard/queue mismatch fixed 2026-08-20 for
 *   the STAGE-10 delivery bypass.
 * @param repairSkip true when that SAME form row is also marked "Repair
 *   Required? = No". CHANGED 2026-09-04: no longer treated as a bypass —
 *   Inspection Checklist (Stage 4) now waits for a real completion
 *   regardless of Repair Required Yes/No (matches getOffLeaseData's own
 *   queue gating, which dropped the identical bypass the same day). Kept as
 *   a parameter so every existing caller's call site stays unchanged; no
 *   longer read inside this function.
 * @param delivered true when STAGE-10 has this container's site delivery —
 *   Transportation (Stage 2) has no status column left to fill either, so
 *   this substitutes for it the same way. Applied HERE, inline with every
 *   other bypass, rather than as a one-hop "move it to whatever's next"
 *   patch after the fact — a delivered container that is ALSO gated in
 *   and/or repair-skipped needs to land on its true current stage in one
 *   pass, not get stranded one hop short at Gate In because the patch only
 *   knew how to advance past Transportation.
 *
 *   `movedOut` (computed inside, not a param — read straight off `row`)
 *   is the same completion signal for a manual "Move To Stage" closeout
 *   (saveOffLeaseMoveToStage(Fast)): a container that never goes through
 *   the FMS-tracked transport chain at all.
 */
export function _classifyOffLeaseStages(headers, row, gatedIn = false, repairSkip = false, delivered = false) {
  const apCol = _findOlColumnMulti(headers, ['intimation approval status', 'intimation appt status', 'approval status']);
  const approval = apCol >= 0 ? safeStr(row[apCol]).trim() : '';
  const stage1Done = safeStr(row[OL_STAGE_INFO[1].statusCol]).trim() !== '';
  // Manual "Move To Stage" closeout — same completion signal as `delivered`,
  // read straight off this row (see _isMovedOut's doc comment).
  const movedOut = _isMovedOut(row);
  // Active jump destination (any reason), or null — see
  // _jumpSkipsStage's doc comment.
  const jumpTarget = _jumpTargetInternal(row);

  const stages = OL_ACTIVE_STAGE_NUMS.map((s) => {
    const info = OL_STAGE_INFO[s];
    const st = safeStr(row[info.statusCol]).trim();
    /* Every stage block ends "... Remark | Timestamp | User | Status", so the
       remark is three columns before the status — the same fixed offset
       saveOffLeaseStage relies on for Timestamp (-2) and User (-1). Guarded
       by the header text rather than trusted blindly: this sheet has had
       columns deleted by hand before, and reading the wrong column would put
       another stage's data on the dashboard. */
    const remarkCol = info.statusCol - 3;
    const remark = /remark/i.test(safeStr(headers[remarkCol])) ? safeStr(row[remarkCol]).trim() : '';
    /* BUG FOUND AND FIXED 2026-08-28: this function is a SEPARATE
       reimplementation of getOffLeaseData's own bypass rules (used for the
       Off-Lease Dashboard's KPI/pipeline view instead of the actual stage
       queues) and had drifted out of sync with it — missing the Billing
       bypass entirely. Confirmed via a direct count comparison: the
       Dashboard reported 4 containers at Billing where the real Stage 5
       queue (getOffLeaseData) correctly showed 13, because a repair-skip
       container that had genuinely bypassed Inspection straight into
       Billing was never marked "done" at Inspection here, so the dashboard
       kept reporting it stuck one stage further back. Both functions must
       be kept in sync — see getOffLeaseData's own bypass block (~line 1546)
       for the source of truth this mirrors.
       CORRECTION, same day: the Billing bypass line this comment used to
       add here was a MISREADING of getOffLeaseData's releasedByRepairSkip —
       that condition describes "Inspection counts as done, for the purpose
       of releasing rows INTO Billing's queue", not "Billing itself is
       done". Applying it as a Billing-completion bypass wrongly marked
       Billing done for repair-skip containers that are still genuinely
       pending there (confirmed on HNKU6063239, HNKU6270257, SZLU2011901 —
       all showed done at Billing but still appeared in Billing's own real
       queue). Removed — Billing only completes via a real, human-filled
       status, and the "implied done" backward pass below already covers
       the actual case (an earlier stage bypassed) this was mistakenly
       trying to solve a second time. */
    // This stage sat between Transportation and an active jump's actual
    // destination — it was never genuinely pending, the row jumped past it.
    const jumpSkipped = _jumpSkipsStage(jumpTarget, s);
    const bypassDone = (s === OL_STAGE2_INTERNAL && (delivered || movedOut) && stage1Done)
      || (s === OL_STAGE3_INTERNAL && gatedIn)
      || jumpSkipped;
    return {
      stage: s,
      displayStage: displayStageNum(s),
      label: OL_STAGE_LABELS[s],
      done: st !== '' || bypassDone,
      real: st !== '', // genuinely filled in (not just bypass-inferred) — see the backward pass below
      // See getOffLeaseContainerDetail's identical 2026-11-25 fix — a jump's
      // own landing stage (not just the ones strictly skipped between
      // Transportation and it) is just as "Skipped" as those, when it has no
      // real status of its own: the client (or no one) did that stage's
      // actual work, so "Completed" (from the implied-done backward pass
      // below) is the wrong label for it.
      skipped: jumpSkipped || (jumpTarget === s && st === ''),
      movedToHere: jumpTarget != null && s === jumpTarget,
      timestamp: row[info.statusCol - 2],
      remark
    };
  });

  /* BUG FOUND AND FIXED 2026-08-28: getOffLeaseData's actual write path
   * (saveOffLeaseStage) never enforces "the previous stage must be done"
   * as a precondition for WRITING — it only checks that stage N's own
   * status is still blank. The prevStatus/bypass gating only governs
   * whether a row is SHOWN in a given stage's pending queue, at read time,
   * using whatever gatedIn/repairSkip/delivered signals hold RIGHT NOW.
   * Both together mean a stage can end up genuinely completed even though
   * an EARLIER stage's own status is blank and its bypass condition no
   * longer holds (or never did, if it was filled by hand, or the
   * gatedIn/delivered signal it relied on has since changed) — confirmed on
   * GSOU6384240, CICU4881946, CXRU1030387, CXRU1040451: Inspection shows a
   * real "Completed" status while Transportation and Gate In are both
   * blank with no active bypass. The old strict "first not-done stage,
   * scanned in order" model got stuck reporting Transportation as current
   * for all four, while the real Billing queue (getOffLeaseData) correctly
   * had them past Inspection already — it only ever checks the ONE
   * immediately preceding stage, never the whole chain.
   *
   * Fix: a stage with a REAL (non-bypass) status implies every stage before
   * it must have been satisfied at some point, even if this function can't
   * reconstruct exactly how. `impliedDone` is set on every stage up to the
   * LAST one with a real status. */
  let lastRealIdx = -1;
  stages.forEach((s, i) => { if (s.real) lastRealIdx = i; });
  stages.forEach((s, i) => { s.impliedDone = i <= lastRealIdx; });

  const apLower = approval.toLowerCase();
  let currentStage, stageClass, currentStageNum;
  const stage1 = stages.find((s) => s.stage === 1);
  if (!stage1.done) {
    currentStage = stageCaption(1); stageClass = 'stage'; currentStageNum = 1;
  } else if (apLower === '') {
    currentStage = 'Pending Approval'; stageClass = 'approval'; currentStageNum = null;
  } else if (apLower === 'rejected') {
    currentStage = 'Rejected — container stays on lease'; stageClass = 'rejected'; currentStageNum = null;
  } else {
    /* First unfinished stage after Stage 1 — "unfinished" meaning neither
       done (real or bypass) NOR implied done by a later real stage. */
    const next = stages.slice(1).find((s) => !s.done && !s.impliedDone);
    if (!next) { currentStage = 'Completed — container released'; stageClass = 'done'; currentStageNum = null; }
    else { currentStage = stageCaption(next.stage); stageClass = 'stage'; currentStageNum = next.stage; }
  }
  return { stages, approvalStatus: approval, currentStage, stageClass, currentStageNum, completed: stageClass === 'done' };
}

function _completedThisMonth(stage8) {
  try {
    // Stage timestamps are written as "dd/MM/yyyy HH:mm:ss" (dmyTime) —
    // parseDate only matches a bare date, so strip the time portion first.
    const datePart = safeStr(stage8.timestamp).trim().split(/\s+/)[0];
    const d = parseDate(datePart);
    if (!d) return false;
    const now = new Date();
    return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth();
  } catch (e) { return false; }
}

/**
 * Dashboard/pipeline overview — every active off-lease container's current
 * stage in one call (KPI cards + a pipeline table row per container), so
 * the frontend doesn't need 31 individual getOffLeaseContainerDetail calls.
 * Display-only, safe to read from the Mongo mirror.
 */
const OL_DASHBOARD_CACHE_KEY = 'offlease_dashboard_raw_v1';
const OL_DASHBOARD_TTL_SECS = 20;

/**
 * Container -> when its off-lease was RAISED in the app, from the Deployed
 * sheet's own "Update" column (21) on the row whose Status (22) reads
 * Off-Lease. That stamp is written by addToOffLeaseTracking(Fast) at the
 * exact moment the tracking row is appended, so it is the only honest
 * record of "when did this enter the off-lease pipeline".
 *
 * Added 2026-12-12 on explicit report ("this two container offlease raise
 * 11 dec"): the Reports throughput table was counting Raised by the OL
 * INTIMATION DATE instead, which is the date the CLIENT gave notice and is
 * routinely backdated — SZLU9656796 / SZLU9181601 were raised on 11-Dec
 * against a 27-Nov notice, and landed under November.
 *
 * Same column offLeaseTatTracking.service.js anchors Stage 1 entry on, for
 * the same reason; confirmed present on all 114 tracking rows, so nothing
 * falls through. Mongo-backed and cached upstream, so this costs no live
 * Sheets read.
 *
 * Keyed by container AND client (2026-12-28; it used to be container only —
 * "first match wins" — which handed an EARLIER client's off-lease date to a
 * later lease of the same container name, e.g. Site Cabin 56). See
 * olEntryStamp.service.js. Read it with pickEntryStamp(map, container, client).
 */
async function _offLeaseRaisedAtIndex() {
  try {
    const { rows } = await getSheetDataFromMongo(SHEETS.DEPLOYED);
    return buildEntryStampMap(rows, { updCol: 21, stsCol: 22, clientCol: 1 });
  } catch (e) {
    console.error('[OL-RAISED-AT] index build failed (column degrades to blank):', e?.message || e);
    return new Map();
  }
}

export async function getOffLeaseDashboardData(user) {
  /* No _ensureOffLeaseSheet() here. It exists to create the tab and widen the
     header row before a WRITE; this function only reads, and reads from the
     Mongo mirror. Calling it made a Mongo-backed page depend on a live
     spreadsheets.get — and because `sheetEnsured` is per-process, every
     backend restart paid it again. With the read quota exhausted that turned
     into the circuit breaker refusing the whole dashboard.

     The raw sheet read is cached (20s, stampede-safe, degrades to the last
     good read on a quota error) — added 2026-08-26. Scoped ONLY to this
     dashboard, deliberately not to getOffLeaseData/getOffLeaseStageCounts
     (the actual action queues staff Save/Approve from) — those must keep
     showing a just-completed action instantly, the exact bug class fixed
     earlier this session. This function is display/KPI-only, and the
     per-user sale-person scoping below still runs fresh on every call
     against the shared raw rows, so nothing scoped is cached across users. */
  const { headers, rows, _stale, _staleSince } = await cacheGetOrLoad(OL_DASHBOARD_CACHE_KEY, OL_DASHBOARD_TTL_SECS, async () => {
    const { headers: h, rows: r } = await getSheetDataFromMongo(OL_SHEET);
    return { headers: h, rows: r };
  }, { degradeOnError: true });
  const gate = await _offLeaseAccessGate(user);
  const gateFormIndex = getGateFormIndexSync();
  const raisedAtIndex = await _offLeaseRaisedAtIndex();
  /* Cache/disk-only, same as the gate form index — cheap enough to always
     resolve. CHANGED 2026-11-20 — now client-matched, same as
     getOffLeaseData's own fix (see that function's own BUG FOUND AND FIXED
     comment next to its isDeliveredSinceForClient call). Best-effort: an
     FMS read failure degrades to the pre-delivery-bypass count, not a
     broken dashboard. */
  let deliveredKeys;
  try { deliveredKeys = await getDeliveredKeysWithClient(); } catch (e) { deliveredKeys = undefined; }

  /* GUARANTEED-CONSISTENT current-stage/KPI source, added 2026-08-28 after a
   * whole day of the Dashboard's own hand-approximated classifier
   * (_classifyOffLeaseStages) drifting from the real per-stage queues
   * (getOffLeaseData) in several different ways — missing bypasses, wrong
   * bypass ownership, and finally a genuine data anomaly (a later stage
   * completed while an earlier one's own gating condition never held, which
   * no single-pass "is stage N done" model can safely infer either way).
   * Rather than keep hand-fixing a second approximation of the same logic,
   * this now calls the SAME getOffLeaseData/getOffLeaseApprovalData every
   * stage tab uses, sharing the already-fetched sheetData/deliveredKeys/
   * gateFormIndex so it costs one extra pass per active stage, not one
   * extra live/Mongo read. byStage is now guaranteed to equal
   * getOffLeaseStageCounts' own counts by construction, not by staying in
   * sync by hand. `_classifyOffLeaseStages` is still used below for the
   * per-stage remarks/timestamps the pipeline modal displays — only
   * currentStage/currentStageNum/stageClass are overridden from here. */
  const sheetData = { headers, rows };
  /* Keyed by _rowNum (the actual sheet row), NOT container number — a
   * container can have more than one Off-Lease Tracking record (TRIU6681671
   * has two: LEASE0027 and LEASE0038), and keying this by container alone
   * merges their queue memberships together. BUG FOUND AND FIXED 2026-08-28:
   * confirmed LEASE0038's own pendingStages (below) wrongly included Gate In
   * (7) — LEASE0038 itself is NOT in that queue (isGatedIn is true for it,
   * which excludes it), but LEASE0027, sharing the same container number,
   * genuinely IS, and the container-keyed map handed that membership to
   * BOTH records. Same fix applied to approvalPending just below, for the
   * identical reason. */
  const pendingByRow = new Map(); // _rowNum -> Set(stage nums it's pending in)
  const parkedRows = new Set();   // _rowNum of records On Hold / Disputed — shown only under Hold
  const byStageQueueCounts = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0, 7: 0, 8: 0 };
  await Promise.all(OL_ACTIVE_STAGE_NUMS.map(async (s) => {
    try {
      /* includeParked: this map is how a record's CURRENT STAGE is derived
         below, and a held/disputed record still has one (it never moved) —
         leaving it out would label it "Completed — container released". The
         parked ones are then kept OUT of the stage counts and pendingStages
         (2026-12-28: they show only under Hold), via parkedRows below. */
      const d = await getOffLeaseData(s, { deliveredKeys, gateFormIndex, sheetData, includeParked: true }, user);
      byStageQueueCounts[s] = d.data.filter((item) => !item.onHold && !item.onDispute).length;
      for (const item of d.data) {
        if (!pendingByRow.has(item._rowNum)) pendingByRow.set(item._rowNum, new Set());
        pendingByRow.get(item._rowNum).add(s);
        if (item.onHold || item.onDispute) parkedRows.add(item._rowNum);
      }
      // VR/UTR auto-fetch (see _autoFetchVrUtrForPendingStage8's own doc
      // comment) — fire-and-forget, never awaited: this dashboard load must
      // render with whatever queue state it already has, not wait on a
      // round trip to a different spreadsheet first. The NEXT dashboard
      // load (or this same container's own Stage 7 detail page) picks up
      // whatever got auto-completed just now.
      if (s === 8) _autoFetchVrUtrForPendingStage8(d.data).catch((e) => console.error('[AUTO-VR-UTR] batch failed:', e?.message || e));
      if (s === 8) _autoSkipZeroRefundPaymentStatus(d.data).catch((e) => console.error('[ZERO-REFUND-SKIP] batch failed:', e?.message || e));
    } catch (e) { /* leave this stage's count/containers unrepresented rather than fail the whole dashboard */ }
  }));
  let approvalPendingRows = new Set();
  try {
    approvalPendingRows = new Set((await getOffLeaseApprovalData(user, sheetData)).data.map((d) => d._rowNum));
  } catch (e) { /* leave empty — no approval-queue containers surfaced, not a broken dashboard */ }

  const items = [];
  /* byStage seeded directly from each stage's own real queue length
   * (byStageQueueCounts), NOT accumulated per-row below — a container CAN
   * legitimately be pending in more than one stage's queue at once (an
   * already-accepted property of this workflow; see the historical "tab
   * badges summed to 43 against 37 active records" comments elsewhere in
   * this file), so a one-bucket-per-container tally can never sum to match
   * every independent tab count when that happens. Counting queue
   * membership directly, exactly like getOffLeaseStageCounts does, is the
   * only way byStage stays exactly right by construction. pendingApproval
   * still accumulates per-row below since Off-Lease Tracking rows and the
   * approval queue are already known to be disjoint by definition. */
  const kpis = {
    active: 0, pendingApproval: 0, byStage: { ...byStageQueueCounts }, completedThisMonth: 0,
    /* Added for the dashboard's Hold/Outstanding scorecards — 2026-09-04. */
    holdStage1: 0, outstandingCount: 0, outstandingWithDamageCount: 0,
    // "Stage 1.1 · Billing Send Back" card — explicit request 2026-11-18, see
    // the billingSendBackNote doc comment below for what it counts.
    billingSendBackPending: 0
  };

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row[0] || String(row[0]).trim() === '') continue;
    if (gate && !gate(safeStr(row[5]))) continue;
    const rowNum = i + 2; // matches getOffLeaseData/getOffLeaseApprovalData's own _rowNum (i + 2)
    const container = safeStr(row[0]);
    const containerKey = _containerKey(row[0]);
    // Client-aware match (row[5]) — see pickGateFormForClient's doc comment.
    // Deployed Date as the cycle boundary too (same doc comment, BUG FOUND
    // AND FIXED 2026-11-05, MOAU0749105).
    const rowDeployedAtMs = (() => { const d = parseDate(row[7]); return d ? d.getTime() : null; })();
    const gfRow = pickGateFormForClient(gateFormIndex.get(containerKey) || [], row[5], rowDeployedAtMs);
    const delivered = deliveredKeys ? isDeliveredSinceForClient(deliveredKeys, containerKey, row[5], null) : false;
    const c = _classifyOffLeaseStages(headers, row, isGatedIn(gfRow), isRepairNotRequired(gfRow), delivered);

    // Override current-stage classification with the guaranteed-consistent
    // queue-membership result — see the doc comment above.
    let currentStage = c.currentStage, stageClass = c.stageClass, currentStageNum = c.currentStageNum, completed = c.completed;
    if (c.stages[0].done) { // Stage 1 done — otherwise leave _classifyOffLeaseStages' own "Stage 1" result as-is
      if (approvalPendingRows.has(rowNum)) {
        currentStage = 'Pending Approval'; stageClass = 'approval'; currentStageNum = null; completed = false;
      } else {
        const pending = pendingByRow.get(rowNum);
        const nextStage = OL_ACTIVE_STAGE_NUMS.slice(1).find((s) => pending?.has(s));
        if (nextStage) {
          currentStage = stageCaption(nextStage); stageClass = 'stage'; currentStageNum = nextStage; completed = false;
        } else if (_isPendingFinalConfirmation(row)) {
          /* No stage queue claims this row, but it is NOT finished — it is
             waiting at Stage 4.5. Only reachable by an FC-landing move
             reason (Purchased / Location Change): those are held out of
             Billing until confirmed, which empties every queue for them, and
             without this branch the fallback below declared them "Completed
             — container released" (live report 2026-12-08, three Purchased
             containers showing Released on the pipeline).
             Checked AFTER nextStage deliberately: an ordinary 4A-approved
             row is pending Final Confirmation AND pending Billing at the
             same time, and must keep reading as Billing exactly as before.
             No currentStageNum — 4.5 has no internal stage number, the same
             reason it is modelled as a gate rather than a jump target. */
          currentStage = 'Stage 4.5 · Final Confirmation'; stageClass = 'stage'; currentStageNum = null; completed = false;
        } else if (c.approvalStatus.toLowerCase() === 'rejected') {
          currentStage = 'Rejected — container stays on lease'; stageClass = 'rejected'; currentStageNum = null; completed = false;
        } else {
          currentStage = 'Completed — container released'; stageClass = 'done'; currentStageNum = null; completed = true;
        }
      }
    }

    // Hold — Stage 1 only, read straight off this same row (no extra fetch).
    const onHold = _isOnHold(row);
    /* Dispute (2026-12-08) — its own flag so the row can be labelled
       correctly, but it shares the Hold tile and the Hold view, as asked
       ("woh hold wale stage mai dikhega"). */
    const onDispute = _isOnDispute(row);

    /* Outstanding Payment — Billing Reconciliation's own Outstanding Amount
       cell (OL_STAGE5_EXTRA_COLS[1], col 306); 0/blank for any row that
       hasn't reached Billing yet, so this naturally only counts records
       that have. "With damage" cross-references the SAME row's Inspection
       Checklist fault points (_olIsFaultStatus — Damage/Rusty/Cut/etc.,
       same rule stageFields.js's own isFaultStatus uses) — a blank
       Inspection (not yet reached, or skipped via repair-not-required)
       simply contributes no fault points, not a false positive. */
    const outstandingAmount = toNum(row[306]);
    const hasOutstanding = outstandingAmount > 0;
    const hasDamage = hasOutstanding && (
      OL_INSPECTION_POINTS.some((p) => _olIsFaultStatus(row[p.status]))
      || OL_MACHINE_POINTS.some((p) => _olIsFaultStatus(row[p.status]))
    );

    /* Stage 4A (Inspection Approval) — explicit request 2026-12-02 ("stage
       1a idhar open ho raha hai aise hi hona chahiye hai"): same per-item
       "is THIS row pending this gate right now" signal stageClass==='approval'
       already gives the dashboard for Stage 1A, so the KPI tile can filter
       THIS SAME list in place (toggleFilter) instead of navigating away —
       see getOffLeaseInspectionApprovalData's own membership rule, inlined
       here against this row directly rather than a second queue fetch. NOT
       folded into stageClass itself (Stage 4A isn't a hard gate, unlike 1A —
       a row can be both "pending inspection approval" and already past
       Stage 4A in the main stageClass/currentStageNum sense), so it's its
       own flag, same shape hasDamage/onHold already are. */
    const pendingInspectionApproval = safeStr(row[OL_STAGE_INFO[OL_INSPECTION_INTERNAL].statusCol]).trim().toLowerCase() === 'completed'
      && safeStr(row[OL_INSPECTION_APPROVAL_STATUS_COL]).trim() === '';

    /* Stage 4.5 (Final Confirmation) — explicit request 2026-12-03, same
       in-place-filter shape as pendingInspectionApproval just above:
       pending = Stage 4A Approved AND this status still blank; sentBack =
       this status is 'Sent Back' (tracked separately so the dashboard can
       tell "needs confirming" from "was sent back, waiting on Akash"
       without a second queue fetch). */
    const fcStatusRaw = safeStr(row[OL_FINAL_CONFIRMATION_STATUS_COL]).trim();
    /* BUG FOUND AND FIXED 2026-12-05 — same fix and same reasoning as
       getOffLeaseFinalConfirmationData's own identical guard (see its doc
       comment): a container that reached Stage 5 (Final Billing) Completed
       has unambiguously moved past Final Confirmation already, regardless of
       whether this status column ever got set — confirmed live, Draeger
       India's OF0002/OF0003 (already at Stage 6B/Accounts Approval) were
       still counted in this KPI and still showing in the dashboard's
       "Stage finalConfirmation" filtered list. */
    const pastFinalConfirmation = safeStr(row[OL_STAGE_INFO[5].statusCol]).trim() === 'Completed';
    /* Now via _isPendingFinalConfirmation (2026-12-08) so the KPI tile, the
       Stage 4.5 queue and the current-stage label can never disagree — in
       particular it counts the FC-landing move reasons (Purchased /
       Location Change), which reach 4.5 without a Stage 4A approval. */
    const pendingFinalConfirmation = _isPendingFinalConfirmation(row);
    const finalConfirmationSentBack = !pastFinalConfirmation && fcStatusRaw === 'Sent Back';
    /* Explicit follow-up 2026-12-05 ("jo skipped huye hai yah green kyu nahi
     * hua... na 4.5 hai na pending hi dikhe"): a container caught by the
     * pastFinalConfirmation guard above (already at Stage 5+) with this
     * status column still blank was never actually clicked Confirmed — it
     * bypassed the step entirely (same shape SD Refunds' 6C chip already
     * uses for a bypassed CEO approval: still shown done/green, title says
     * "skipped" rather than silently claiming a human confirmed it). A row
     * where fcStatusRaw is genuinely 'Confirmed' already (the real decision
     * WAS recorded before this container moved on) is not "skipped" — it's
     * actually confirmed, so this flag only fires when the column is blank. */
    const finalConfirmationSkipped = pastFinalConfirmation && fcStatusRaw === '';

    /* See the item.billingSendBackNote doc comment below for what this is
       and its known limitation. Declared here (not inline in the push below)
       so the kpis.billingSendBackPending tally just past it can read the
       same value. */
    const billingSendBackNote = safeStr(row[316]).trim();

    items.push({
      /* BUG FOUND AND FIXED 2026-11-13: this item never carried its own sheet
       * row number, so every caller that opens a specific record from this
       * list (PipelineDashboard.jsx's openRecord/openStageChip) fell back to
       * "find by container number alone" — harmless for a container with one
       * Off-Lease Tracking row, but _resolveOlRow/_resolveOlMongoDoc
       * correctly REFUSE to guess once a container has more than one (see
       * their own 2026-08-31 hardening), throwing "has N Off-Lease Tracking
       * records — open it from its own list row" even though the click DID
       * come from this list's own row — confirmed live on TRIU6617353
       * (OF0048 + OF0090). Named `_rowNum`, matching getOffLeaseData/
       * getOffLeaseApprovalData's own field name every other list-row-click
       * caller already expects.
       */
      _rowNum: rowNum,
      container,
      leaseId: safeStr(row[1]),
      clientName: safeStr(row[5]),
      clientCode: safeStr(row[4]),
      /* Shared batch code for containers submitted together in one bulk
         Stage 5 / SD Refund form — see OL_BILLING_MULTIPLE_COL. Drives both
         the badge on the row and the "tick one, tick the whole group"
         selection behaviour on the dashboard. */
      billingMultiple: safeStr(row[OL_BILLING_MULTIPLE_COL]),
      /* Identity columns, fixed positions on the tracking sheet — the same
         ones getOffLeaseData's display grid uses. Added for the order-book
         dashboard view, which shows each record's size/type/location and who
         raised it alongside the stage strip. `rate` (col 9) stays out:
         pricing is hidden from every grid system-wide. */
      size: safeStr(row[2]),
      type: safeStr(row[3]),
      location: safeStr(row[6]),
      deployedDate: fmtCell(row[7]),
      validUpto: fmtCell(row[8]),
      /* BUG FOUND AND FIXED 2026-09-23: for the Dashboard's month-wise
         filter/export, grouping on "OL Date" (col 11, the convention this
         file's Master Sheet sync uses elsewhere for a different purpose) put
         records in the WRONG month — confirmed live on OF0083/TRIU6633518,
         raised 04-09-2026 (September) but showing under "October 2026"
         because its own col 11 is 04-10-2026, a forward-looking TARGET
         completion date (same value as its own Final Billing Date, col 13),
         not "when this happened". Off-Lease Intimation Date (col 10) — a
         required Stage 1 field, always filled once Stage 1 is done — is the
         actual "when was this off-lease request raised" date a month-wise
         report needs; unlike col 11 it is never a future projection. */
      intimationDate: fmtCell(row[10]),
      /* When this container was physically gated in — explicit request
         2026-12-11 ("kitne nov month mai offlease mai kitne aayee kitna
         gate in hua hai and kitne inpsection hua hai"), for the Reports
         page's own Off-Lease Throughput table.

         NOT readable from the stage strip: Stage 3 (Gate In, internal 7)
         is completed by BYPASS from the depot's Gate-In form, never by a
         human filling its status column — confirmed live, that column
         (135) is empty on all 112 tracking rows, so stages[].timestamp for
         it is blank for every container that ever gated in. The real
         moment lives on the resolved Gate-In form row, which this loop has
         already picked (client- and cycle-scoped, see
         pickGateFormForClient).

         Same field offLeaseTatTracking.service.js reads for its own Stage
         3 actual (`gfRow.timestamp`), deliberately — the TAT page and this
         report must never disagree about when a container gated in. */
      gateInDate: isGatedIn(gfRow) ? fmtCell(gfRow?.timestamp) : '',
      /* When the off-lease was RAISED in the app — distinct from
         intimationDate just above, which is when the CLIENT gave notice
         and is routinely backdated. See _offLeaseRaisedAtIndex. */
      offLeaseRaisedAt: fmtCell(pickEntryStamp(raisedAtIndex, row[0], row[5]) || ''),
      // Same moment WITH the time of day (offLeaseRaisedAt above is date-only) —
      // the "Form submitted" box on the Off-Lease list row, request 2026-12-28.
      offLeaseRaisedStamp: pickEntryStamp(raisedAtIndex, row[0], row[5]) || '',
      /* Money behind this record — explicit request 2026-12-14 ("kitne
         inpection kitne amount ka hua hai all techiacisn cost add kar ke
         haa kitna biling hua hai"), for the Reports page's Off-Lease
         Throughput table, which until now counted events and showed no
         value at all.

         inspectionAmount is _olInspectionEstimateTotal — the SAME figure
         the Stage 4 inspection email and Stage 5's Cost Reference card
         show, so the three can never disagree. It already includes
         Technician Cost (that was the 2026-11-13 fix; see its own doc
         comment), which is exactly the "all technician cost add kar ke"
         this was asked with. null, not 0, when no fault point was costed
         and no technician hours were logged — "no figure exists" is not
         the same as "zero", and the frontend prints it as a dash.

         billingAmount is Stage 5's Final Payable Amount (col 357, post
         adjustment) when one has been entered, falling back to its
         Outstanding Amount (col 306, the raw pre-adjustment figure the
         Outstanding Payment tile on the dashboard already reads). The
         fallback matters because Final Payable arrived later (2026-10-30)
         than Outstanding and older billed rows only ever filled the
         latter — without it this column would read blank for every
         container billed before that date. null when neither is a
         positive number, same "no figure exists" rule as above. */
      inspectionAmount: _olInspectionEstimateTotal(row),
      billingAmount: (() => {
        const payable = toNum(row[OL_FINAL_PAYABLE_AMOUNT_COL]);
        if (payable > 0) return payable;
        return outstandingAmount > 0 ? outstandingAmount : null;
      })(),
      raisedBy: safeStr(row[OL_STAGE_INFO[1].statusCol - 1]),
      stages: c.stages,
      approvalStatus: c.approvalStatus,
      /* Explicit request 2026-11-18 ("final billing send back critopher ko
       * jo bhi send back hua hai stage 5 se woh 1 pe jata hai na... stage
       * final billing send back 5.0 mai dikhe"): the dashboard's existing
       * "⚠ Sent Back" badge (OrderBookView.jsx) doesn't say WHICH stage sent
       * the record back — Stage 1A (Approval) and Stage 5 (Final Billing)
       * both route back to Stage 1, and 1A's own send-back already marks
       * itself distinctly (approvalStatus === 'Sent Back', above). Billing's
       * own saveOffLeaseSendBackFromBilling has no dedicated marker of its
       * own — it reuses Stage 5's ordinary "Remark" form field (col_316) to
       * carry its audit note. Reading it here, so the frontend can label a
       * Stage-1-pending record as sent back from Final Billing specifically.
       * Known limitation: if Stage 5 was reached, a plain remark typed there
       * on an ordinary (non-send-back) run, and the record was LATER sent
       * back via the SEPARATE Approval path instead, this would show a
       * stale Billing remark that isn't actually what sent it back — a
       * narrow case (Approval's own send-back already requires Stage 1
       * already done, well before Billing is normally reached) accepted
       * rather than adding a brand-new dedicated column for it. Only
       * meaningful at all while Stage 1 itself reads pending (not done) —
       * blank once Stage 1 is resubmitted, same window the Sent Back badge
       * itself is shown in. */
      billingSendBackNote,
      currentStage,
      stageClass,
      currentStageNum,
      onHold,
      onDispute,
      /* When the record was parked, by whom, and (Hold only) when the 7-day
         auto-expiry will put it back in its stage — shown on the row. */
      holdTimestamp: onHold ? safeStr(row[OL_HOLD_TIMESTAMP_COL]) : '',
      holdBy: onHold ? safeStr(row[OL_HOLD_BY_COL]) : '',
      holdRemarks: onHold ? safeStr(row[OL_HOLD_REMARKS_COL]) : '',
      holdExpiresAt: onHold ? _holdExpiryIso(row) : '',
      disputeTimestamp: onDispute ? safeStr(row[OL_DISPUTE_TIMESTAMP_COL]) : '',
      disputeBy: onDispute ? safeStr(row[OL_DISPUTE_BY_COL]) : '',
      disputeRemarks: onDispute ? safeStr(row[OL_DISPUTE_REMARKS_COL]) : '',
      hasOutstanding,
      hasDamage,
      pendingInspectionApproval,
      pendingFinalConfirmation,
      finalConfirmationSentBack,
      finalConfirmationSkipped,
      /* Every stage THIS ROW is genuinely pending in right now (see the
         pendingByRow doc comment above for why this must be keyed by row,
         not container number), not just the single one currentStageNum
         picked to show as "current". A record CAN legitimately be pending
         in more than one stage's queue at once (an already-accepted
         property of this workflow — see byStage's own doc comment), and
         currentStageNum always picks just the first of those in workflow
         order for display (the MiniPipeline dot, the "Open" button's
         target tab) — a caller filtering "show me everything pending at
         stage X" (the Dashboard's own KPI-card click-through) must check
         membership in THIS array, not equality against currentStageNum, or
         a record pending elsewhere-first drops out of a filter its own KPI
         count included it in. Bug found 2026-08-28: clicking "Stage 4
         (Inspection)" (count 1) showed 0 records — the one record behind
         that count had a DIFFERENT currentStageNum, since it was also
         pending in an earlier-in-workflow-order stage. */
      pendingStages: parkedRows.has(rowNum) ? [] : [...(pendingByRow.get(rowNum) || [])]
    });

    if (!completed) kpis.active++;
    if (stageClass === 'approval') kpis.pendingApproval++;
    if (pendingInspectionApproval) kpis.inspectionApproval = (kpis.inspectionApproval || 0) + 1;
    if (pendingFinalConfirmation) kpis.finalConfirmation = (kpis.finalConfirmation || 0) + 1;
    if (finalConfirmationSentBack) kpis.finalConfirmationSentBack = (kpis.finalConfirmationSentBack || 0) + 1;
    // byStage is seeded directly from each stage's own queue length above —
    // not accumulated here, see that comment for why.
    if (completed && _completedThisMonth(c.stages[7])) kpis.completedThisMonth++;
    /* Counts BOTH parked states now (2026-12-08) and no longer only Stage
       1 — the key name is kept so the frontend tile and every saved view
       keep working; its label there changed to "Hold / Dispute". */
    if (onHold || onDispute) kpis.holdStage1++;
    /* Explicit request 2026-11-18 ("yah dono ek bich mai ek stage add karo
       4.5 billing send back... stage 1 ke form ka edit kar ke waps send
       kare"): a dedicated card/filter between Inspection (4) and Final
       Billing (5) for records sitting at Stage 1 specifically BECAUSE Final
       Billing sent them back (billingSendBackNote, above) — not a real new
       pipeline stage with its own data/columns (it reuses Stage 1's own
       form, same as every other Stage 1 record), just a way to find these
       without it being lost inside the much larger, mostly-unrelated Stage 1
       "Off-Lease Intimation" queue. Stage 1's own card/count is intentionally
       UNCHANGED — this is an additional, overlapping view of the same
       underlying queue, not a split/partition of it. */
    if (billingSendBackNote && currentStageNum === 1) kpis.billingSendBackPending++;
    if (hasOutstanding) {
      kpis.outstandingCount++;
      if (hasDamage) kpis.outstandingWithDamageCount++;
    }
  }

  /* Explicit request 2026-11-05 ("add the tab sale and one pop sale person
     i am click the show unke offlease data"): each item's Sale Person,
     resolved the SAME way every other "who owns this client" read in this
     codebase does (Sales CRM's assignedTo, keyed by Client Name — read-only;
     see getSalePersonResolver's own doc comment, and
     _sendOffLeaseNotification's identical one-liner above). Lets the
     frontend group the dashboard's own items by salesperson without a
     second endpoint/fetch. Blank (no CRM match) groups as "Unassigned" on
     the frontend, same convention the Reports page's own Sale Person
     summary table already uses. */
  const resolveSalePerson = await getSalePersonResolver();
  for (const it of items) it.salePerson = resolveSalePerson(it.clientName) || '';

  /* Explicit request 2026-11-05 ("transporation stage 8 9 10 fetch... show
     the do create stage 9 in transit"), confirmed as display-only — show
     the FMS DO Number / transit status on a Stage 2 (Transportation) card,
     without changing what actually marks the stage done (still only
     STAGE-10 delivery or a manual move — see the OL_STAGE2_INTERNAL bypass
     above). Scoped to just the containers currently AT Stage 2 (not all
     ~400 dashboard rows) — getMatchedFmsForContainer's own STAGE-8/9/10
     reads are cached (stage8.service.js's cachedFmsRead), so this costs one
     cache-warm read of each tab plus a cheap in-memory match per container,
     not N live reads. Best-effort per container: a lookup failure just
     leaves that one card without the extra line, never breaks the
     dashboard. */
  await Promise.all(items
    .filter((it) => it.currentStageNum === OL_STAGE2_INTERNAL)
    .map(async (it) => {
      try {
        const fms = await getMatchedFmsForContainer(it.container, it.clientName);
        const doNo = fms?.movement?.deliveryOrderNo || fms?.movement?.bookingOrderNo || fms?.transport?.doNumber || '';
        /* 2027-01-01 ("idhar stage 8 9 10 dikho ... and in transit"): View 2's
           Transportation table shows the three FMS steps as ticks, so the
           flags are always attached (even with no DO / no transport yet —
           then all three read "not yet"). Status is still null in that case,
           exactly as before. */
        it.transportFms = {
          stage8: !!fms?.movement,
          stage9: !!fms?.transport,
          stage10: !!fms?.delivery,
          doNumber: doNo || null,
          // STAGE-10 matched but Stage 2 is still showing here only in the
          // instant between delivery landing and the next dashboard
          // refresh re-classifying it — "Delivered" still beats "In Transit"
          // if somehow both are true at once.
          // Stage 8 fetched = DO Created, Stage 9 = In Transit, Stage 10 = Delivered.
          // Stage 8 alone (a booked movement) counts as DO Created even when
          // the row carries no DO number text.
          status: fms?.delivery ? 'Delivered' : fms?.transport ? 'In Transit' : (fms?.movement || doNo) ? 'DO Created' : null
        };
      } catch (e) { /* best-effort — leave this one card without the extra line */ }
    }));

  // kpis.inspectionApproval is now tallied directly in the per-row loop
  // above (pendingInspectionApproval) — no separate query needed; defaults
  // to 0 (not null) when nothing is pending, same as every other kpis.*
  // counter initialized in the seed object up top.
  if (kpis.inspectionApproval == null) kpis.inspectionApproval = 0;
  if (kpis.finalConfirmation == null) kpis.finalConfirmation = 0;
  if (kpis.finalConfirmationSentBack == null) kpis.finalConfirmationSentBack = 0;

  return { kpis, items, ...(_stale ? { _stale, _staleSince } : {}) };
}

/**
 * Public API "total Off-Lease" report — explicit request 2026-10-30 ("this
 * is report not aese api for total offlease"): a flat list of every
 * Off-Lease Tracking record, same `{ data, count }` shape convention as the
 * existing public reports/renewal-log and reports/new-lease endpoints
 * (expiry.service.js), rather than the in-app Dashboard's own nested
 * `{ kpis, items }` shape — a public API consumer doing their own
 * reporting/BI just wants the flat row list. Reuses
 * getOffLeaseDashboardData's own `items` array wholesale (same per-row
 * fields, same sale-person access gate) — no separate aggregation or sheet
 * read of its own.
 */
export async function getOffLeaseTotalReport(user) {
  const { items } = await getOffLeaseDashboardData(user);
  return { data: items, count: items.length };
}

/**
 * Per-stage TAT for the Container Lookup detail view — every ACTIVE stage,
 * whether currently pending or long since completed, unlike attachStageTat
 * (which only ever runs against a single stage's PENDING queue). Reuses the
 * exact same start/end definitions already confirmed for the pending-list
 * views:
 *  - Stage 1: off-lease entry stamp -> Stage 1's own completion.
 *  - Transportation (6): Intimation Approval approved -> STAGE-8+9 both
 *    matched in FMS (_attachTransportGateInTat's definition).
 *  - Gate In (7): STAGE-10's own FMS timestamp -> the Stage 3 form's real
 *    "Inward (Gate-In)" submission (same function's definition).
 *  - Inspection (3): Gate In's real completion (not its unfillable status
 *    column) -> Inspection's own completion. Skipped entirely when
 *    repair-not-required (nothing to measure — the stage never happened).
 *  - Billing (5): Inspection's real completion, or Gate In's if Inspection
 *    was skipped -> Billing's own completion (mirrors attachStageTat's
 *    Gate-In fallback for this exact case).
 *  - FMS Closure (8): Billing's real completion -> its own completion.
 *
 * Best-effort throughout: any missing signal simply means that stage's `tat`
 * comes back null (nothing to show), never a thrown error that would cost
 * the caller the whole lookup.
 */
async function _buildContainerStageTatMap(row, headers, gfRow, gatedIn, repairSkip) {
  const container = row[0];
  const clientName = row[5];
  const map = {};

  /* PERF FIX 2026-10-28 ("very much time to loading"): entryAt's Deployed-
     sheet read and fms's STAGE-8/9/10 lookup don't depend on each other —
     awaiting them one after another paid the SUM of both reads for every
     container-detail load. Promise.all so it pays the MAX instead (same
     fix as getOffLeaseContainerDetail's own doc comment above). */
  const [entryAt, fms] = await Promise.all([
    (async () => {
      try {
        const { headers: dh, rows: dr } = await getSheetDataFromMongo(SHEETS.DEPLOYED);
        const updCol = _findOlColumnMulti(dh, ['update']);
        const stsCol = _findOlColumnMulti(dh, ['status']);
        if (updCol >= 0) {
          const k = normKey(container);
          for (const r of dr) {
            if (stsCol >= 0 && !/off[\s-]?lease/i.test(safeStr(r[stsCol]))) continue;
            if (normKey(r[0]) === k) return parseStamp(safeStr(r[updCol]).trim());
          }
        }
        return null;
      } catch (e) { return null; /* best-effort — a missing entry stamp just leaves Stage 1's tat null */ }
    })(),
    getMatchedFmsForContainer(container, clientName).catch(() => null)
  ]);

  const apStatusCol = _findOlColumnMulti(headers, ['intimation approval status', 'intimation appt status', 'approval status']);
  const apTsCol = _findOlColumnMulti(headers, ['intimation approval timestamp', 'intimation appt timestamp']);
  const apStatus = apStatusCol >= 0 ? safeStr(row[apStatusCol]).trim().toLowerCase() : '';
  const approvedAt = (apStatus === 'approved' && apTsCol >= 0) ? parseStamp(row[apTsCol]) : null;

  const stage89At = (fms?.movement && fms?.transport)
    ? _laterStamp(parseStamp(fms.movement.timestamp), parseStamp(fms.transport.lastUpdated))
    : null;
  const stage10At = fms?.delivery ? parseStamp(fms.delivery.timestamp) : null;
  const gateInAt = gatedIn ? parseStamp(gfRow?.timestamp) : null;

  const mk = (start, end, budget) => {
    if (!start || !budget) return null;
    if (end) {
      const rawElapsed = end.getTime() - start.getTime();
      const elapsed = Math.max(0, rawElapsed);
      return {
        startedAt: start.toISOString(), completedAt: end.toISOString(), budget: budgetLabel(budget),
        elapsed: humanize(elapsed), elapsedMs: elapsed, delayed: elapsed > budget,
        overdueBy: elapsed > budget ? humanize(elapsed - budget) : '', completed: true, backdated: rawElapsed < 0
      };
    }
    const elapsed = Date.now() - start.getTime();
    return {
      startedAt: start.toISOString(), budget: budgetLabel(budget), elapsed: humanize(elapsed), elapsedMs: elapsed,
      delayed: elapsed > budget, overdueBy: elapsed > budget ? humanize(elapsed - budget) : '', completed: false
    };
  };
  const completionOf = (tat) => (tat?.completed ? new Date(tat.completedAt) : null);

  const s1Info = OL_STAGE_INFO[1];
  const s1Done = s1Info && safeStr(row[s1Info.statusCol]).trim() !== '' ? parseStamp(row[s1Info.statusCol - 2]) : null;
  map[1] = mk(entryAt, s1Done, SLA_MS[1]);

  map[OL_STAGE2_INTERNAL] = mk(approvedAt, stage89At, SLA_MS[OL_STAGE2_INTERNAL]);
  map[OL_STAGE3_INTERNAL] = mk(stage10At, gateInAt, SLA_MS[OL_STAGE3_INTERNAL]);

  /* CHANGED 2026-09-04: Inspection's TAT is now always computed, regardless
     of Repair Required Yes/No — it no longer bypasses this stage (see
     getOffLeaseData's own queue-gating change, same day, for the source of
     truth this mirrors). `repairSkip` stays an accepted parameter (call
     site unchanged) but is no longer read here. */
  const inspStart = gateInAt || stage10At;
  const inspInfo = OL_STAGE_INFO[OL_INSPECTION_INTERNAL];
  const inspDone = inspInfo && safeStr(row[inspInfo.statusCol]).trim() !== '' ? parseStamp(row[inspInfo.statusCol - 2]) : null;
  map[OL_INSPECTION_INTERNAL] = mk(inspStart, inspDone, SLA_MS[OL_INSPECTION_INTERNAL]);

  const billInfo = OL_STAGE_INFO[OL_BILLING_INTERNAL];
  const billStart = completionOf(map[OL_INSPECTION_INTERNAL]);
  const billDone = billInfo && safeStr(row[billInfo.statusCol]).trim() !== '' ? parseStamp(row[billInfo.statusCol - 2]) : null;
  map[OL_BILLING_INTERNAL] = mk(billStart, billDone, SLA_MS[OL_BILLING_INTERNAL]);

  const closeInfo = OL_STAGE_INFO[8];
  const closeStart = completionOf(map[OL_BILLING_INTERNAL]);
  const closeDone = closeInfo && safeStr(row[closeInfo.statusCol]).trim() !== '' ? parseStamp(row[closeInfo.statusCol - 2]) : null;
  map[8] = mk(closeStart, closeDone, SLA_MS[8]);

  return map;
}

/* =============================================
   DASHBOARD — OFF-LEASE CONTAINER LOOKUP
============================================= */
/**
 * @param containerNo the container to look up
 * @param leaseId     optional — picks ONE record when the container has been
 *                    off-leased more than once. Without it, a container with
 *                    several records returns the candidate list instead of
 *                    silently showing the first.
 */
export async function getOffLeaseContainerDetail(containerNo, leaseId, user, knownRow) {
  const want = normKey(containerNo);
  if (!want) return { found: false, message: 'Enter a container number.' };

  const res = { found: false, container: safeStr(containerNo), orderNos: '' };

  /* PERF FIX 2026-10-28 ("very much time to loading", confirmed live at
     15.85s): these 4 reads (New Lease scan, Off-Lease Tracking sheet,
     access gate, STAGE-9 order lookup) were awaited one after another even
     though only STAGE-9's lookup actually depends on another's RESULT
     (leaseInfo.clientName) — the other three are fully independent, so the
     sequential chain was paying the SUM of their latencies instead of the
     MAX. Kick off the two that don't depend on leaseInfo immediately, await
     leaseInfo, then start STAGE-9's lookup alongside whatever's left of
     those two instead of after them.

     Read-only lookups: served from the Mongo mirror, with no
     _ensureOffLeaseSheet(). That call is a live spreadsheets.get made to
     widen the sheet before a WRITE — on this path it only added a Sheets
     round trip to a read, and on an exhausted quota it failed the whole
     container detail. Same fix already applied to the dashboard and the
     stage lists. */
  const olSheetPromise = getSheetDataFromMongo(OL_SHEET);
  const gatePromise = _offLeaseAccessGate(user);
  /* Follow-up PERF FIX, same day: STAGE-9's own sheet read doesn't need
     leaseInfo at all (only the filtering below does, via clientName) — start
     it now too, so its cold ~17-24s read overlaps leaseInfo's own chain
     (New Lease scan, plus its Operation-sheet fallback when New Lease finds
     nothing) instead of only starting after leaseInfo resolves. */
  const stage9RawPromise = readStage9RawRows();

  const leaseInfo = await _findLeaseInfoForContainer(want);
  res.orderNos = leaseInfo.orders.join(', ');

  const [{ headers, rows }, gate] = await Promise.all([olSheetPromise, gatePromise]);
  /* Same Gate In / repair-skip bypass getOffLeaseData and
     getOffLeaseDashboardData use — see stage3Form.service.js and the doc
     comment on _classifyOffLeaseStages. Resolved per MATCH below (each
     match's own row[5] client), not once for the whole container — the same
     box can be gated in/out under different clients at different times (see
     pickGateFormForClient's doc comment), so a blanket container-only
     lookup risked showing one client's record with another's gate data. */
  const gateFormIndex = getGateFormIndexSync();
  const containerKey = _containerKey(containerNo);

  /* A container can appear more than once — the same box off-leased by two
     different clients at different times (e.g. TRIU6681671). Collect every
     match rather than breaking on the first, or the second client's record
     is unreachable and the first is shown as if it were the only one. */
  const matches = [];
  for (let r = 0; r < rows.length; r++) {
    if (normKey(rows[r][0]) === want) matches.push({ row: rows[r], rowNum: r + 2 });
  }

  /* Scope filter BEFORE the wantLease/multiple logic below, so a scoped
     caller's "pick one of N" prompt (or single result) only ever reflects
     records that are actually theirs — a container off-leased under two
     different clients must not even hint that a second, someone else's
     record exists. */
  const visibleMatches = gate ? matches.filter((m) => gate(safeStr(m.row[5]) || _clientNameFallback(leaseInfo))) : matches;

  const wantLease = safeStr(leaseId).trim().toLowerCase();
  const wantRow = Number(knownRow) || null;
  let picked = visibleMatches[0] || null;
  if (wantRow) {
    /* Exact-row match takes priority over leaseId — explicit request
       (TRIU6617353): a container clicked straight from the Off-Lease list
       already carries this exact record's own sheet row (openRecord in
       PipelineDashboard.jsx passes ?row=), which uniquely identifies it
       regardless of whether THIS record's own Lease ID happens to be blank
       (common for a brand-new, just-raised Stage 1 intimation that hasn't
       been assigned one yet) — unlike leaseId, a row number is never blank
       or ambiguous. Falls through to the leaseId/multiple-choice logic
       below only if the given row doesn't actually match (stale link). */
    picked = visibleMatches.find((m) => m.rowNum === wantRow) || null;
  }
  if (!wantRow || !picked) {
    if (wantLease) {
      picked = visibleMatches.find((m) => safeStr(m.row[1]).trim().toLowerCase() === wantLease) || null;
      if (!picked) return { found: false, message: `No record for ${safeStr(containerNo)} under lease ${safeStr(leaseId)}.` };
    } else if (visibleMatches.length > 1) {
      // Let the caller choose which record they mean.
      return {
        found: true,
        container: safeStr(visibleMatches[0].row[0]),
        multiple: true,
        matches: visibleMatches.map((m) => {
          const mClient = safeStr(m.row[5]) || _clientNameFallback(leaseInfo);
          const mGfRow = pickGateFormForClient(gateFormIndex.get(containerKey) || [], mClient);
          return {
            leaseId: safeStr(m.row[1]),
            rowNum: m.rowNum,
            clientName: mClient,
            clientCode: safeStr(m.row[4]),
            size: safeStr(m.row[2]),
            type: safeStr(m.row[3]),
            deployedDate: formatDateVal(m.row[7]),
            validUpto: formatDateVal(m.row[8]),
            currentStage: _classifyOffLeaseStages(headers, m.row, isGatedIn(mGfRow), isRepairNotRequired(mGfRow)).currentStage
          };
        })
      };
    }
  }

  const row = picked ? picked.row : null;
  const rowNum = picked ? picked.rowNum : -1;

  if (!row) {
    try {
      const { rows: dRows } = await getSheetDataFromMongo(SHEETS.DEPLOYED);
      for (const d of dRows) {
        if (normKey(d[0]) !== want) continue;
        const clientName = safeStr(d[1]);
        // Not this caller's client -- keep scanning (a duplicate Deployed
        // row is unlikely but possible), otherwise falls through to not-found.
        if (gate && !gate(clientName)) continue;
        res.found = true;
        res.inOffLease = false;
        res.container = safeStr(d[0]);
        res.clientName = clientName;
        res.size = safeStr(d[2]);
        res.type = safeStr(d[3]);
        res.location = safeStr(d[4]);
        res.deployedDate = formatDateVal(d[6]);
        res.validUpto = formatDateVal(d[7]);
        res.clientCode = safeStr(d[15]);
        res.leaseId = '';
        res.currentStage = 'Not in off-lease — still on lease';
        res.stageClass = 'none';
        res.stages = [];
        return res;
      }
    } catch (e2) { console.error('[OL-LOOKUP] deployed:', e2?.message || e2); }
    return { found: false, message: `Container not found: ${safeStr(containerNo)}` };
  }

  res.found = true;
  res.inOffLease = true;
  res._rowNum = rowNum;
  res.container = safeStr(row[0]);
  res.leaseId = safeStr(row[1]);
  res.size = safeStr(row[2]);
  res.type = safeStr(row[3]);
  res.clientCode = safeStr(row[4]);
  res.clientName = safeStr(row[5]);
  /* Off-Lease Tracking sheet's own Client Code/Name cell is sometimes blank
     at intimation time -- fall back to the lease/order sheets lookup. */
  if (!res.clientCode && leaseInfo.clientCode) res.clientCode = leaseInfo.clientCode;
  if (!res.clientName && leaseInfo.clientName) res.clientName = leaseInfo.clientName;
  /* Explicit request 2026-11-05 ("show sale person" on the record detail
     page) — same read-only Sales CRM resolver getOffLeaseDashboardData
     already attaches per dashboard item, just not previously surfaced on a
     single-container lookup at all. */
  try {
    const resolveSalePerson = await getSalePersonResolver();
    res.salePerson = resolveSalePerson(res.clientName) || '';
  } catch (e) { res.salePerson = ''; }
  res.location = safeStr(row[6]);
  res.deployedDate = formatDateVal(row[7]);
  res.validUpto = formatDateVal(row[8]);
  /* Key dates for the record report (request 2026-12-28): when the CLIENT gave
     notice, and when the Off-Lease form was actually submitted in the app
     (Deployed-sheet stamp, matched on container + client). */
  res.intimationDate = fmtCell(row[10]);
  try { res.offLeaseRaisedStamp = await getOffLeaseEntryStamp(res.container, res.clientName); } catch (e) { res.offLeaseRaisedStamp = ''; }

  /* BUG FOUND AND FIXED 2026-10-28 ("coustomwr name is diffrent order no
     wrong fethc", container TCKU2842760): this STAGE-9 lookup used to run
     filtered by leaseInfo.clientName — from _findLeaseInfoForContainer's
     New Lease/Operation-sheet SCAN, computed above BEFORE this record's
     actual client (res.clientName, from Off-Lease Tracking's own row[5] —
     the authoritative client field everywhere else in this function, see
     _fillBlanksFromDeployed's own "never the client" note) was even known.
     When that scan's client was wrong, blank, or simply a DIFFERENT past
     lease of the same container number, _lookupStage9OrderNos' own
     "client-matched, else fall back to container-only" rescue silently
     grabbed an unrelated customer's order: TCKU2842760 is currently
     Luthra Projects' container, but its only STAGE-9 row belongs to a much
     earlier "Mantra Events And Promotions" booking of the same box — the
     page showed Client "Luthra Projects" right next to Order "OR246,
     OR247", which is actually Mantra Events' order, not Luthra's.
     Re-run with the now-confirmed real client instead — same SOURCE
     reasoning as getOffLeaseCardEnrichment (2026-10-01): the external FMS
     dispatch sheet (STAGE-9) carries this container's REAL current
     transportation order, while the lease-level scan above can return a
     stale/grouped order from an unrelated record — but it must be scoped
     to the right client to mean anything. stage9RawPromise was already
     kicked off before leaseInfo even resolved (see its own comment above),
     so this is just the in-memory filter, not a second sheet read —
     Best-effort: keep the lease-level orderNos (already set above) as the
     fallback when STAGE-9 has nothing for this container+client. */
  try {
    const stage9Orders = await _lookupStage9OrderNos(containerNo, res.clientName, stage9RawPromise, true);
    if (stage9Orders.length) res.orderNos = stage9Orders.join(', ');
  } catch (e) { /* best-effort only — keep the lease-level fallback above */ }

  const apCol = _findOlColumnMulti(headers, ['intimation approval status', 'intimation appt status', 'approval status']);
  const apTsCol = _findOlColumnMulti(headers, ['intimation approval timestamp', 'intimation appt timestamp']);
  const apUsCol = _findOlColumnMulti(headers, ['intimation approval user', 'intimation appt user']);
  const apRmCol = _findOlColumnMulti(headers, ['intimation approval remark', 'intimation appt remark', 'approval remark']);
  const approval = apCol >= 0 ? safeStr(row[apCol]).trim() : '';
  res.approvalStatus = approval;
  res.approvalRemark = apRmCol >= 0 ? safeStr(row[apRmCol]) : '';
  res.approvalDate = apTsCol >= 0 ? formatDateVal(row[apTsCol]) : '';
  res.approvalUser = apUsCol >= 0 ? safeStr(row[apUsCol]) : '';

  // This resolved record's own client — see pickGateFormForClient's doc
  // comment for why container number alone is not enough here. Deployed
  // Date as the cycle boundary (same doc comment) — a Gate-In event dated
  // before this cycle's own deployment can't be this cycle's own.
  const deployedAtMs = (() => { const d = parseDate(res.deployedDate); return d ? d.getTime() : null; })();
  const gfRow = pickGateFormForClient(gateFormIndex.get(containerKey) || [], res.clientName, deployedAtMs);
  const gatedIn = isGatedIn(gfRow);
  const repairSkip = isRepairNotRequired(gfRow);
  /* Best-effort — a lookup must still render every field above even if FMS
     is briefly unreachable, so a TAT failure here costs only the TAT cards,
     never the whole page. */
  let stageTatMap = {};
  try { stageTatMap = await _buildContainerStageTatMap(row, headers, gfRow, gatedIn, repairSkip); } catch (e) { stageTatMap = {}; }

  const stages = [];
  /* WORKFLOW ORDER, not 1..8 ascending. Internal stage numbers do not run in
     workflow order (the sequence is 1 -> 6 -> 7 -> 3 -> 5 -> 8), so
     counting up listed the container's history as Intimation, Inspection,
     Billing, Transportation, Get In — the stages jumbled, and out of step
     with the progress board and the dashboard, which both read
     OL_ACTIVE_STAGE_NUMS.

     Retired stages are skipped EXCEPT when the row already has data for one —
     a container that completed Stage 2 or 4 before they were retired should
     still show that stage and its fields in the lookup and the PDF. They have
     no place in the sequence, so they follow it, labelled as retired and
     carrying their own completion date. */
  const retiredWithData = [...OL_RETIRED_STAGES].filter((s) => {
    const info = OL_STAGE_INFO[s];
    return info && safeStr(row[info.statusCol]).trim() !== '';
  }).sort((a, b) => a - b);

  // Computed once — reused both for the generic jump-skip check below and to
  // attach Move To Stage's own reason/remarks/client data onto whichever
  // stage was the actual jump TARGET (see the fields.push block below).
  const containerJumpTarget = _jumpTargetInternal(row);

  /* BUG FOUND AND FIXED 2026-11-20 (explicit report, live on CICU3876539/
   * OF0110 — "pending stage 2 but this show stage 3"): this function's own
   * bypassDone (just below) never checked `delivered` (STAGE-10 site
   * delivery) for Transportation (OL_STAGE2_INTERNAL) at all, only
   * _classifyOffLeaseStages (the dashboard's own classifier) did — so a
   * delivered container showed "Stage 2 · Transportation" (still pending)
   * on ITS OWN record page while the dashboard correctly showed it past
   * Transportation. FOLLOW-UP SAME DAY ("this is not fil stage 8 9 10"):
   * this record's own container+client-matched STAGE-8/9/10 lookup (same
   * getMatchedFmsForContainer call the FMS Movement/Transport/Site Delivery
   * panel above already uses) decides `delivered` now, not a separate
   * container-only getDeliveredKeys read — see that function's own doc
   * comment for why container-only was the original design, and
   * getDeliveredKeysWithClient's doc comment (stage8.service.js) for why
   * this record needed its own client checked instead. */
  const stage1Done = safeStr(row[OL_STAGE_INFO[1].statusCol]).trim() !== '';
  let deliveryFms;
  try { deliveryFms = await getMatchedFmsForContainer(containerNo, res.clientName); } catch (e) { deliveryFms = null; }
  const delivered = !!deliveryFms?.delivery;

  for (const s of [...OL_ACTIVE_STAGE_NUMS, ...retiredWithData]) {
    const info = OL_STAGE_INFO[s];
    // Stage 4's columns were deleted from the sheet, so it has no entry at all
    // — skip rather than dereference undefined.
    if (!info) continue;
    const st = safeStr(row[info.statusCol]).trim();
    // Manual "Move To Stage" closeout — same read-straight-off-the-row signal
    // as getOffLeaseData/_classifyOffLeaseStages (see _isMovedOut/_jumpSkipsStage).
    // Inspection (internal 3) no longer bypasses on repairSkip — CHANGED
    // 2026-09-04, see getOffLeaseData's own queue-gating change.
    // Same formula as _classifyOffLeaseStages' own bypassDone — see this
    // block's own BUG FOUND AND FIXED comment above for why `delivered` is
    // now included here too.
    const bypassDone = (s === OL_STAGE2_INTERNAL && (delivered || _isMovedOut(row)) && stage1Done)
      || (s === OL_STAGE3_INTERNAL && gatedIn)
      || _jumpSkipsStage(containerJumpTarget, s);

    const fields = [];
    /* BUG FOUND AND FIXED 2026-09-22: Stage 5's own field range (29-44) is
       LEGACY — its real, currently-used fields moved to the appended
       OL_STAGE5_EXTRA_COLS (305-316) block at some earlier point (same
       columns getOffLeaseStageDetail's own stage===5 block already reads),
       but 29-41 were never cleared and this report's generic loop kept
       reading them as if they were live data. Confirmed on HNKU6063239: the
       stale cells held completely unrelated leftover values (an approval
       status, two staff emails, a mail-log line) that displayed here
       labelled "Outstanding Amount" / "Est Repair Charges Billed" / etc,
       while the real current figures sat untouched at 305-316. 42-44 (the
       stage's own Timestamp/User/Status quad, mislabelled "Stage 4 ..." from
       an old renumbering) are still genuinely live — only the VALUE fields
       at 29-41 are dead, so only those are replaced here. */
    if (s === 5) {
      const [rentalsBilled, outstanding, dateBilledTill, repairCharges, transportBilled,
        adjustDeposit, depositAmount, lastBillingDate, accruedRental, accruedRentalDate,
        reconcileCycle, remark] = OL_STAGE5_EXTRA_COLS;
      const push = (c, val) => { const sv = String(val ?? '').trim(); if (sv) fields.push({ label: OL_HEADERS[c] || `Col ${c + 1}`, value: sv }); };
      push(rentalsBilled, safeStr(row[rentalsBilled]));
      push(outstanding, fmtNumCell(row[outstanding]));
      push(dateBilledTill, fmtCell(row[dateBilledTill]));
      push(repairCharges, safeStr(row[repairCharges]));
      push(transportBilled, safeStr(row[transportBilled]));
      push(adjustDeposit, safeStr(row[adjustDeposit]));
      push(depositAmount, fmtNumCell(row[depositAmount]));
      push(lastBillingDate, fmtCell(row[lastBillingDate]));
      push(accruedRental, fmtNumCell(row[accruedRental]));
      push(accruedRentalDate, fmtCell(row[accruedRentalDate]));
      push(reconcileCycle, safeStr(row[reconcileCycle]));
      push(remark, safeStr(row[remark]));
    } else {
      for (let c = info.startCol; c <= info.statusCol - 3; c++) {
        const sv = fmtCell(row[c]);
        if (sv.trim() === '') continue;
        fields.push({ label: OL_HEADERS[c] || `Col ${c + 1}`, value: sv });
      }
    }
    /* Move To Stage's own data attaches to TWO different stages, neither of
       which has real columns of its own filled in — without this, both
       show "No fields recorded" despite real data (reason, remarks, who
       moved it) being on file:
       - Stage 2 (Transportation) itself: marked done via `bypassDone`
         above the moment a move is INITIATED from it (_isMovedOut) — it
         never gets its own normal-range columns filled in, since the whole
         point of the move is to skip the FMS-tracked transport chain.
       - Whichever stage was the actual jump DESTINATION (Gate In/
         Inspection/Billing — containerJumpTarget): reached directly, also
         with nothing written to its own normal-range columns.
       Explicit request 2026-09-11 (Off-Lease lookup, MRKU0040856: Stage 2
       showed nothing despite a real "Move To Stage — Other" jump with a
       remark on file). Mirrors the exact same fields getOffLeaseStageDetail's
       own `_move` object exposes to the live stage form (StageDetailModal's
       SendBackPanel), just reshaped as plain label/value pairs here. */
    if (s === containerJumpTarget || (s === OL_STAGE2_INTERNAL && _isMovedOut(row))) {
      const moveReason = safeStr(row[OL_MOVE_REASON_COL]);
      if (moveReason) fields.push({ label: 'Move To Stage — Reason', value: moveReason });
      const moveNewClient = safeStr(row[OL_MOVE_NEW_CLIENT_COL]);
      if (moveNewClient) fields.push({ label: 'Move To Stage — New Client Name', value: moveNewClient });
      const moveClientScope = safeStr(row[OL_MOVE_CLIENT_SCOPE_COL]);
      if (moveClientScope) fields.push({ label: 'Move To Stage — Client Scope', value: moveClientScope });
      const moveArrivalDate = safeStr(row[OL_MOVE_ARRIVAL_DATE_COL]);
      if (moveArrivalDate) fields.push({ label: 'Move To Stage — Arrival Date', value: moveArrivalDate });
      const moveCommentType = safeStr(row[OL_MOVE_COMMENT_TYPE_COL]);
      if (moveCommentType) fields.push({ label: 'Move To Stage — Comment Type', value: moveCommentType });
      const moveRemarks = safeStr(row[OL_MOVE_REMARKS_COL]);
      if (moveRemarks) fields.push({ label: 'Move To Stage — Remarks', value: moveRemarks });
      const moveDate = safeStr(row[OL_MOVE_DATE_COL]);
      if (moveDate) fields.push({ label: 'Move To Stage — Date', value: moveDate });
      const moveBy = safeStr(row[OL_MOVE_BY_COL]);
      if (moveBy) fields.push({ label: 'Move To Stage — Moved By', value: moveBy });
    }
    /* Stage 3's inspection columns are reported as a structured `inspection`
       table rather than 44 loose label/value fields — see below. Everything
       else in the extras (the six photo slots) stays an ordinary field. */
    let inspection = null;
    let machine = null;
    let cabin = null;
    let technician = null;
    /* Skipped when bypassDone (repair-not-required): the sheet's inspection
       columns were never filled in because inspection never happened, but a
       stray non-empty cell in one of the estimate/photo/remark columns
       (leftover from earlier manual data entry) could still make readPoints
       below report a phantom point. A container that skipped inspection has
       no inspection data to show, full stop — the real "why" lives in the
       Stage 3 form fields attached below instead. */
    if (s === 3 && !bypassDone) {
      for (const eci of OL_STAGE3_EXTRA_COLS) {
        if (OL_INSPECTION_COL_SET.has(eci)) continue;
        const sv2 = fmtCell(row[eci]);
        if (sv2.trim() === '') continue;
        fields.push({ label: OL_HEADERS[eci] || `Col ${eci + 1}`, value: sv2 });
      }

      /* safeStr, not fmtCell, for the text cells — a remark or status must not
         be reinterpreted as a date. Estimates go through fmtNumCell. */
      const readPoints = (defs) => defs.map((p) => ({
        n: p.n,
        item: p.item,
        status: safeStr(row[p.status]).trim(),
        estimate: fmtNumCell(row[p.estimate]),
        photo: safeStr(row[p.photo]).trim(),
        remark: safeStr(row[p.remark]).trim()
      })).filter((p) => p.status || p.estimate || p.photo || p.remark);

      const insp = readPoints(OL_INSPECTION_POINTS);
      if (insp.length) inspection = insp;
      const mach = readPoints(OL_MACHINE_POINTS);
      if (mach.length) machine = mach;

      const cab = OL_CABIN_ITEMS
        .map((c, i) => ({
          n: i + 1,
          item: c.item,
          qty: cabinExpectedQty(c, safeStr(row[2])), // col 2 = Size
          available: sanitizeCabinAvailable(row[c.col]),
          // Condition/Photo/Remark — added 2026-11-16, only ever written once
          // Available fell short of Qty (see OL_CABIN_ITEMS' own doc comment);
          // safeStr, not fmtCell, same reasoning readPoints() above uses.
          status: safeStr(row[c.statusCol]).trim(),
          photo: safeStr(row[c.photoCol]).trim(),
          remark: safeStr(row[c.remarkCol]).trim()
        }))
        .filter((c) => c.available !== '');
      if (cab.length) cabin = cab;

      const hours = fmtNumCell(row[OL_TECHNICIAN_HOURS_COL]);
      if (hours !== '') {
        technician = { hours, rate: OL_TECHNICIAN_RATE_PER_HOUR, cost: fmtNumCell(row[OL_TECHNICIAN_COST_COL]) };
      }
    }
    if (s === 4) {
      for (const eci of OL_STAGE4_EXTRA_COLS) {
        const sv3 = fmtCell(row[eci]);
        if (sv3.trim() === '') continue;
        fields.push({ label: OL_HEADERS[eci] || `Col ${eci + 1}`, value: sv3 });
      }
    }
    /* Stage 1's "Filled Stage Data" card was missing this — the normal
       startCol..endCol range above (10..17) never covered Off-Lease
       Requested By (col 304, captured at Off-Lease creation, before Stage 1
       is even filled — see OL_TRACKING_PERSON_NAME_COL). Explicit request
       2026-09-11. Also outside that range: the Return Transportation PO
       fields (OL_RETURN_PO_COLS) — briefly lived on since-removed Stage 10
       ("Stage 3") 2026-09-18 to 2026-09-22, back on Stage 1 now, same as the
       live editable form. */
    if (s === 1) {
      const requestedBy = safeStr(row[OL_TRACKING_PERSON_NAME_COL]);
      if (requestedBy.trim() !== '') fields.push({ label: OL_HEADERS[OL_TRACKING_PERSON_NAME_COL] || 'Off-Lease Requested By', value: requestedBy });

      const [poUpload, poAmount, poRequired] = OL_RETURN_PO_COLS;
      const poRequiredVal = safeStr(row[poRequired]);
      if (poRequiredVal.trim() !== '') fields.push({ label: OL_HEADERS[poRequired] || 'Return Transportation PO Required', value: poRequiredVal });
      // safeStr, not fmtCell — a Drive URL, same reasoning as every other
      // upload field in this file (fmtCell's parseDate() misreads a
      // digit-bearing string as a date).
      const poUploadVal = safeStr(row[poUpload]);
      if (poUploadVal.trim() !== '') fields.push({ label: OL_HEADERS[poUpload] || 'Return Transportation PO', value: poUploadVal });
      const poAmountVal = fmtNumCell(row[poAmount]);
      if (poAmountVal.trim() !== '') fields.push({ label: OL_HEADERS[poAmount] || 'Return Transportation PO Amount', value: poAmountVal });

      const photosVal = safeStr(row[OL_CONTAINER_PHOTOS_COL]);
      if (photosVal.trim() !== '') fields.push({ label: OL_HEADERS[OL_CONTAINER_PHOTOS_COL] || 'Container Photos', value: photosVal });

      // Final Billing Remark (col_352) — explicit request 2026-10-17
      // ("pushpa maam tick the final billing date"): this approval panel
      // showed Final Billing Date but never the remark explaining it when
      // it isn't exactly one month after OL Intimation Date, same gap as
      // getOffLeaseStageDetail's own Stage 1 block had before the earlier
      // fix today.
      const billingRemarkVal = safeStr(row[OL_FINAL_BILLING_REMARK_COL]);
      if (billingRemarkVal.trim() !== '') fields.push({ label: OL_HEADERS[OL_FINAL_BILLING_REMARK_COL] || 'Final Billing Remark', value: billingRemarkVal });

      // SD Amount (col_353) — explicit request 2026-10-29, same "show it in
      // the approval panel too" reasoning as Final Billing Remark above.
      const sdAmountVal = fmtNumCell(row[OL_SD_AMOUNT_COL]);
      if (sdAmountVal.trim() !== '') fields.push({ label: OL_HEADERS[OL_SD_AMOUNT_COL] || 'SD Amount', value: sdAmountVal });
    }

    /* Gate In (internal 7) and a repair-not-required Inspection Checklist
       (internal 3) both have no column of their own left to fill — the
       external "Stage 3 " form log (same tab covers both: gate movement AND
       its Repair Required verdict) IS the record for either, so a bypassed
       stage shows that form's own fields here instead of the blank sheet
       columns every other stage reads from. Without this the history table
       and the "Filled Stage Data" card both show a completed stage with
       nothing in it — technically true (nothing was written to the sheet)
       but not what "fetch the data" means. */
    let gateFormFields = fields;
    let gateFormTimestamp = formatDateVal(row[info.statusCol - 2]);
    let gateFormUser = safeStr(row[info.statusCol - 1]);
    if (bypassDone && (s === OL_STAGE3_INTERNAL || s === OL_INSPECTION_INTERNAL)) {
      // Reuse the same client-resolved row bypassDone was computed from,
      // rather than re-matching (and risking a different client's row).
      const gf = gfRow;
      if (gf) {
        gateFormTimestamp = gf.date || gf.timestamp || gateFormTimestamp;
        gateFormUser = s === OL_STAGE3_INTERNAL ? 'Auto — Gate-In Form' : 'Auto — Repair Not Required (Gate-In Form)';
        /* BUG FOUND AND FIXED 2026-11-05 (live report, MOAU0749105 — "gate
           in coustomer no wrong"): confirmed this container has exactly ONE
           Stage 3 form row (not the container-reused-across-clients case
           pickGateFormForClient's own doc comment covers), so the right row
           IS being picked — the depot staff who filled the Google Form just
           left/typed "NA" in its own Customer Name field. Showing that raw
           "NA" reads as if the LMS fetched the wrong thing; this record's
           own already-resolved client (res.clientName) is known and correct
           regardless of what that form's own field says, so an empty or
           literal "NA" customer falls back to it, clearly labelled as such. */
        const gfCustomer = safeStr(gf.customer).trim();
        const gfCustomerDisplay = (!gfCustomer || /^n\s*\/?\s*a$/i.test(gfCustomer))
          ? (res.clientName ? `${res.clientName} (from Off-Lease record — Gate-In form had none)` : gfCustomer)
          : gfCustomer;
        gateFormFields = (s === OL_STAGE3_INTERNAL
          ? [
            { label: 'Customer Name (Gate-In Form)', value: gfCustomerDisplay },
            { label: 'Location', value: gf.location },
            { label: 'Transporter Name', value: gf.transporterName },
            { label: 'Transporter Number', value: gf.transporterNumber },
            { label: 'Vehicle Number', value: gf.vehicleNumber },
            { label: 'LR Copy', value: gf.lrCopy },
            { label: 'Left Side Photo', value: gf.photos?.left },
            { label: 'Right Side Photo', value: gf.photos?.right },
            { label: 'Back View Photo', value: gf.photos?.back },
            { label: 'Inside – Front Photo', value: gf.photos?.insideFront },
            { label: 'Inside – Rear Photo', value: gf.photos?.insideRear },
            { label: 'Roof Photo', value: gf.photos?.roof },
            { label: 'Floor Photo', value: gf.photos?.floor },
            { label: 'Door Lock Photo', value: gf.photos?.doorLock },
            { label: 'Container Number (Close-up) Photo', value: gf.photos?.closeup },
            { label: 'Container Photos (Merged PDF)', value: gf.photos?.mergedPdf },
            { label: 'Repair Required?', value: gf.repairRequired },
            { label: 'Estimated Repair Budget', value: gf.repairBudget },
            { label: 'Remarks', value: gf.remarks }
          ]
          : [
            { label: 'Repair Required?', value: gf.repairRequired },
            { label: 'Estimated Repair Budget', value: gf.repairBudget },
            { label: 'Remarks', value: gf.remarks },
            { label: 'Container Photos (Merged PDF)', value: gf.photos?.mergedPdf }
          ]
        ).filter((f) => f.value && String(f.value).trim() !== '');
      }
    }

    stages.push({
      stage: s,
      displayStage: displayStageNum(s),
      label: OL_STAGE_LABELS[s],
      done: st !== '' || bypassDone,
      // Genuinely filled in (not just bypass-inferred) — same distinction
      // _classifyOffLeaseStages' own `real` draws, used below for the same
      // "implied done" backward pass that function already has.
      real: st !== '',
      /* BUG FOUND AND FIXED 2026-11-25 (live report, Site Cabin 56/OF0030 —
         "yah gate in nahi hoga kyu ki yah client scope hai... yah nahi
         dikhna chahiye"): this stage IS the Move To Stage jump's own
         destination (containerJumpTarget) with its own status column still
         blank — the container landed here via a Client Scope/Client to
         Client/Other/Purchased move, meaning this specific stage's work was
         never actually done by Crystal (the client handled it, or it never
         applied). The "implied done" backward pass below still correctly
         treats it as passed for workflow-routing purposes (a later stage has
         real data), but display-wise it was never "Completed" — it was
         skipped, same as the stages _jumpSkipsStage already marks skipped
         for sitting strictly between Transportation and this target. Before
         this fix every jump-landing stage with no real data of its own
         showed "Completed" once impliedDone kicked in, which is wrong for
         exactly this case. Inspection Checklist (internal 3) keeps no
         "skipped" case of its own otherwise — see the comment this one
         replaces — only a jump can still produce one. */
      skipped: _jumpSkipsStage(containerJumpTarget, s) || (s === containerJumpTarget && st === ''),
      status: st,
      timestamp: gateFormTimestamp,
      user: gateFormUser,
      fields: gateFormFields,
      tat: stageTatMap[s] || null,
      ...(inspection ? { inspection } : {}),
      ...(machine ? { machine } : {}),
      ...(cabin ? { cabin } : {}),
      ...(technician ? { technician } : {}),
      /* Stage 4A (Inspection Approval) — explicit request 2026-12-02. Read-
         only snapshot for the record page (the actual decide action happens
         on the Stage 4A queue, not here); blank status means still pending
         (or Stage 4 itself isn't done yet). `items` is Akash's own saved
         edit list (section/item/status/originalEstimate/akashAmount/remark
         — see OL_INSPECTION_APPROVAL_ITEMS_COL's own doc comment), parsed
         here so the record page can show HIS amount next to Sitaram's
         original one — explicit follow-up same day ("sitaram ne 7000 kiya
         hai akash sir ne 9000 kiya hai tho yah dikhna chahiye hai"). Falls
         back to _seedInspectionApprovalItems(row) — the SAME seed the
         Stage 4A queue (getOffLeaseInspectionApprovalData) uses — when
         nothing's saved yet, so the record page's own editable table isn't
         empty before Akash's first save either (explicit follow-up
         2026-12-03: "ek col aur aayega ... apna amount woh filed kar ke
         save karenge", "image bhi jo upload huye hai na dikhne chahiye" —
         both need the seeded list, not just a post-save one). */
      ...(s === OL_INSPECTION_INTERNAL ? {
        inspectionApproval: {
          status: safeStr(row[OL_INSPECTION_APPROVAL_STATUS_COL]).trim(),
          remark: safeStr(row[OL_INSPECTION_APPROVAL_REMARK_COL]).trim(),
          user: safeStr(row[OL_INSPECTION_APPROVAL_USER_COL]).trim(),
          timestamp: safeStr(row[OL_INSPECTION_APPROVAL_TIMESTAMP_COL]).trim(),
          items: (() => {
            try {
              const saved = JSON.parse(safeStr(row[OL_INSPECTION_APPROVAL_ITEMS_COL]) || '[]');
              return saved.length ? saved : _seedInspectionApprovalItems(row);
            } catch (e) { return _seedInspectionApprovalItems(row); }
          })()
        }
      } : {}),
      /* Stage 4.5 (Final Confirmation) — explicit follow-up 2026-12-04 ("mai
         ne create table bola tha woh dikh na chhaiye hai na", then "jo
         autoapproed hua hai yah jiska estimate nahi hai woh stsus
         autoapproval dikhao and stge 4.5 open hone do"): read-only snapshot
         of the SAME 4-row cost table (Repair Estimate/Transport Bill/SD
         Amount/Outstanding Amount) the Final Confirmation queue itself
         shows, so the record page doesn't just show the Confirm/Send Back
         decision without the actual figures behind it. Now DOES reapply
         _seedFinalConfirmationTable's own prefill (same shape as
         getOffLeaseFinalConfirmationData) whenever Stage 4A is Approved but
         nothing's been saved here yet — otherwise the dot showed "Nothing
         here yet" for every container the Final Confirmation queue itself
         already considers open and seeded. `autoApproved` flags the
         "Auto — No Estimate/Technician Cost" Stage 4A outcome so the
         frontend can label this "Auto Approval" instead of a literal
         "Pending" (there was never anything for a human to review). */
      ...(s === OL_INSPECTION_INTERNAL ? {
        finalConfirmation: {
          status: safeStr(row[OL_FINAL_CONFIRMATION_STATUS_COL]).trim(),
          remark: safeStr(row[OL_FINAL_CONFIRMATION_REMARK_COL]).trim(),
          user: safeStr(row[OL_FINAL_CONFIRMATION_USER_COL]).trim(),
          timestamp: safeStr(row[OL_FINAL_CONFIRMATION_TIMESTAMP_COL]).trim(),
          autoApproved: safeStr(row[OL_INSPECTION_APPROVAL_USER_COL]).trim() === 'Auto — No Estimate/Technician Cost',
          /* True while this row is waiting at 4.5 — including the Purchased /
             Location Change moves that land here with NO Stage 4A approval.
             The record page used to infer "4.5 is current" from 4A =
             Approved alone, so those moves showed Stage 5 instead. */
          pending: _isPendingFinalConfirmation(row),
          /* Reached 4.5 by a move: Stage 4 / 4A / Gate In did not happen. */
          viaMove: _fcLandedByMove(row),
          table: _readFinalConfirmationTableForRow(row)
        }
      } : {}),
      /* Stage 1's own Remark (col_14) — explicit request 2026-11-16 ("remaks
         send back stage and emails show for inside"): this endpoint never
         exposed col_14 at all before, so the record detail page had nothing
         to show a sent-back note from, even though the Dashboard list
         already shows it (getOffLeaseDashboardData's own _classifyOffLeaseStages
         puts every stage's remark on its `stages[]` entry the same way).
         Added only for s===1, where the col_14 send-back invariant lives —
         see getOffLeaseData's own doc comment on that same invariant. */
      ...(s === 1 ? { remark: safeStr(row[14]).trim() } : {})
    });
  }
  res.stages = stages;

  /* PERF FIX 2026-10-28 ("very much time to loading"): the Accounts API
     round trip and _fillBlanksFromDeployed's own Deployed-sheet read (a
     SEPARATE full read from the one _buildContainerStageTatMap already did
     above for entryAt — confirmed live, each taking 6-7s on a cold cache)
     don't depend on each other at all — res.outstanding and the
     size/type/location/dates fields are disjoint. Run them together instead
     of paying both in sequence.

     Invoices for the report come from the Accounts & Collection API — the
     same call and the same response the Stage 1 panel renders, so the print
     view, PDF and Excel can never disagree with it. The Google Sheet is
     deliberately NOT consulted: no fallback, no merge. */
  const outstandingPromise = (async () => {
    try {
      const { getOutstandingForContainer } = await import('./accountsApi.service.js');
      return await getOutstandingForContainer(res.container || containerNo, res.clientName);
    } catch (e) {
      console.error('[OL-DETAIL] outstanding fetch failed:', e?.message || e);
      return null;
    }
  })();
  // Fill base fields still blank in the Off-Lease sheet (Rate, Location,
  // dates) from the Deployed sheet. Never the client — see helper's note.
  const [outstanding] = await Promise.all([outstandingPromise, _fillBlanksFromDeployed(res, want)]);
  res.outstanding = outstanding;

  const apLower = approval.toLowerCase();
  const stage1 = stages.find((s) => s.stage === 1);
  if (!stage1?.done) {
    res.currentStage = stageCaption(1);
    res.stageClass = 'stage';
  } else if (apLower === '') {
    res.currentStage = 'Pending Approval';
    res.stageClass = 'approval';
  } else if (apLower === 'rejected') {
    res.currentStage = 'Rejected — container stays on lease';
    res.stageClass = 'rejected';
  } else {
    /* By stage number, not array index — `stages` above skips retired stages
       that carry no data, so the sequence has gaps. A retired stage that IS
       present (historical data) must not count as "still pending" either. */
    /* Workflow order, skipping the first entry and any retired stage that only
       appears here because it holds historical data. */
    /* "Implied done" backward pass — same fix, same reasoning, as
       _classifyOffLeaseStages' own (see that function's 2026-08-28 doc
       comment): a stage with a REAL (non-bypass) status implies every stage
       before it must have been satisfied at some point, even when this
       function can't reconstruct exactly how. Missing this here (while the
       dashboard's own classifier already had it) is what caused this
       function to disagree with the dashboard — see this block's own BUG
       FOUND AND FIXED comment further up, next to `delivered`. */
    const activeStagesInOrder = OL_ACTIVE_STAGE_NUMS.map((n) => stages.find((s) => s.stage === n)).filter(Boolean);
    let lastRealIdx = -1;
    activeStagesInOrder.forEach((s, i) => { if (s.real) lastRealIdx = i; });
    activeStagesInOrder.forEach((s, i) => { s.impliedDone = i <= lastRealIdx; });

    const next = OL_ACTIVE_STAGE_NUMS.slice(1)
      .map((n) => stages.find((s) => s.stage === n))
      .find((s) => s && !s.done && !s.impliedDone);
    if (!next) { res.currentStage = 'Completed — container released'; res.stageClass = 'done'; }
    else { res.currentStage = stageCaption(next.stage); res.stageClass = 'stage'; }
  }

  /* Every send-back this record has had, newest first, with the moment the
     user clicked it — the record page shows the latest in the red "Sent back"
     box and all of them in the Activity timeline. Read from the Move History
     mirror in Mongo (no live Sheets call); a failure only leaves the dates
     out, it never fails the record. */
  try {
    const hist = await getMoveHistory(res.container || containerNo, res.leaseId || leaseId || '');
    res.sentBacks = hist
      .filter((h) => safeStr(h.event).trim() === 'SENT_BACK')
      .map((h) => ({
        at: h.timestamp, by: h.by, reason: h.reason,
        fromStage: h.fromStage, toStage: h.toStage, remarks: h.remarks
      }));
  } catch (e) {
    console.error('[OL-DETAIL] send-back history read failed:', e?.message || e);
    res.sentBacks = [];
  }

  return res;
}

/* =============================================
   PENDING APPROVAL QUEUE (between Stage 1 and Stage 2)
============================================= */
/**
 * `filter`: undefined/'' (default) = still-pending rows (blank Approval
 * Status) — the normal "Pending Approval" list. 'clientToClient' = the
 * OPPOSITE: rows already resolved via the "Client to Client" decision
 * (see saveOffLeaseApprovalClientToClient) — explicit request 2026-09-23,
 * "par stage samee stage pe hi dikhega" (it should still show, at the same
 * stage): unlike a normal Approve, that decision deliberately does NOT write
 * "approved" into the Approval Status column (so the container never
 * releases into Stage 2's queue — see the intimation-approval gate check in
 * getOffLeaseData), so without this second view those records would vanish
 * from Stage 1A entirely the moment they're decided, with nowhere left to
 * see them.
 */
export async function getOffLeaseApprovalData(user, preFetchedSheetData, filter) {
  await _ensureOffLeaseSheet();
  // Display-only list read — safe to serve from the Mongo mirror (Phase 1b).
  // preFetchedSheetData: see getOffLeaseData's opts.sheetData doc comment —
  // same "read once, share across every stage + approval count" fix.
  const { headers, rows } = preFetchedSheetData || await getSheetDataFromMongo(OL_SHEET);
  if (!rows.length) return { headers: [], data: [], count: 0 };

  const gate = await _offLeaseAccessGate(user);

  const stage1StatusCol = _findOlColumn(headers, 'stage 1 status');
  const approvalStatusCol = _findOlColumnMulti(headers, ['intimation approval status', 'intimation appt status', 'approval status']);
  if (stage1StatusCol < 0 || approvalStatusCol < 0) {
    console.error(`[OL-APPROVAL] ERROR: stage1StatusCol=${stage1StatusCol} approvalStatusCol=${approvalStatusCol}`);
    return { headers: [], data: [], count: 0 };
  }

  /* 336 ("Container Photos") appended for the approver's own view — explicit
     request 2026-09-23, see OL_CONTAINER_PHOTOS_COL. Not a date column, and
     its label carries no rate/amount keyword, so it needs no other special
     handling here: renderCellValue on the frontend already turns any
     URL-shaped cell into a clickable "Open file" link on its own. 337
     ("Client to Client — New Client Name") is blank on every normal pending
     row, only ever filled by the clientToClient decision itself — harmless
     to always include. */
  // 319/317/318 (Return Transportation PO Required/PO/Amount, OL_RETURN_PO_COLS
  // — moved to Stage 1's own form 2026-09-18) appended for the approver's own
  // view — explicit request 2026-10-03 ("transport po yes no amount and fil
  // show Stage 1 A"). "Amount" matches the system-wide rate/amount hide rule
  // (isRateOrAmountHeader, frontend/src/utils) just like "Rate" above already
  // does — ApprovalDetail.jsx pulls that ONE column out explicitly, by this
  // same header text, as a deliberate exception rather than widening the
  // generic filter.
  // 353 (SD Amount, OL_SD_AMOUNT_COL) appended 2026-10-29, same "approver's
  // own view" reasoning as 336/337/319/317/318 above — explicit request
  // ("add the sd amounts").
  const displayIndices = [0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 12, 13, 14, 15, 336, 337, 319, 317, 318, 353];
  const dateCols = new Set([7, 8, 10, 11, 13]);
  const displayHeaders = [
    'Container No', 'Lease ID', 'Size', 'Type', 'Client Code', 'Client Name',
    'Location', 'Deployed Date', 'Valid Upto',
    'OL Intimation Date', 'Expected Off-Lease Date', 'Email Notification', 'Final Billing Date',
    'Stage 1 Remark', 'Stage 1 Completed On', 'Container Photos', 'Client to Client — New Client Name',
    'Return Transportation PO Required', 'Return Transportation PO', 'Return Transportation PO Amount',
    'SD Amount'
  ];

  // Stage 1's own completion timestamp — 2 columns before its status column,
  // the same convention every other stage in this file follows (see
  // OL_STAGE_INFO's statusCol comments). Every row reaching this function
  // has already passed the s1Status === 'completed' check below, so this is
  // always the real moment the case entered Stage 1A, never a guess.
  const s1TsCol = stage1StatusCol - 2;
  const approvalBudget = SLA_MS.approval;
  const wantClientToClient = filter === 'clientToClient';

  const finalData = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row[0] || String(row[0]).trim() === '') continue;

    if (gate && !gate(safeStr(row[5]))) continue;

    const s1Status = row[stage1StatusCol];
    if (!s1Status || String(s1Status).trim().toLowerCase() !== 'completed') continue;

    const apprStatus = String(row[approvalStatusCol] || '').trim().toLowerCase();
    if (wantClientToClient) { if (apprStatus !== 'client to client') continue; }
    else if (apprStatus !== '') continue;

    const displayRow = displayIndices.map((ci) => (dateCols.has(ci) ? fmtCell(row[ci]) : safeStr(row[ci])));

    /* TAT — meaningful only for the still-pending view (every row there is a
       live "Running" duration against the 1h approval budget); the
       Client to Client view shows already-resolved rows, so there's no
       "waiting" duration left to report. */
    let tat = null;
    if (!wantClientToClient) {
      const start = parseStamp(safeStr(row[s1TsCol]).trim());
      if (start) {
        const elapsed = Date.now() - start.getTime();
        tat = {
          startedAt: start.toISOString(),
          budget: budgetLabel(approvalBudget),
          elapsed: humanize(elapsed),
          elapsedMs: elapsed,
          delayed: elapsed > approvalBudget,
          overdueBy: elapsed > approvalBudget ? humanize(elapsed - approvalBudget) : '',
          completed: false
        };
      }
    }
    finalData.push({ row: displayRow, _rowNum: i + 2, tat });
  }

  return { headers: displayHeaders, data: finalData, count: finalData.length, tatBudget: budgetLabel(approvalBudget) };
}

/** Seeds Stage 4A's editable item list from Stage 4's own saved Inspection/
 *  Machine Check data — only used the FIRST time a row is read with
 *  OL_INSPECTION_APPROVAL_ITEMS_COL still blank; once Akash saves anything
 *  at all, the saved JSON is used as-is from then on, never reseeded, so
 *  his edits/added rows are never silently overwritten by a stale re-seed
 *  on a later queue read. Skips a point with nothing recorded at all (both
 *  status and estimate blank) — same "don't pad the view with rows nobody
 *  touched" rule _sendOffLeaseInspectionEmail's own pointRows filter
 *  already uses. */
export function _seedInspectionApprovalItems(row) {
  const items = [];
  /* `section` — explicit follow-up 2026-12-02 ("yah bhi dikh na chhaiye
     hai yaha pe show hona chhaiye", pointing at the record page's own
     "Repair Estimate Summary" table, lookupModel.js's buildEstimateTotals):
     Akash's queue shows that SAME familiar Section/Item/Condition/Remarks/
     Amount breakdown (frontend reuses EstimateSummaryTable directly), which
     needs a `section` label per line — 'Inspection' / 'Machine Check' /
     'Labour', matching buildEstimateTotals' own grouping exactly so the two
     views can never disagree about which point belongs to which section. */
  for (const [points, section] of [[OL_INSPECTION_POINTS, 'Inspection'], [OL_MACHINE_POINTS, 'Machine Check']]) {
    for (const p of points) {
      const status = safeStr(row[p.status]).trim();
      // _olEstimateCell, not fmtNumCell — see its doc comment: legacy text
      // still sits in some of these estimate columns and must not surface
      // as a figure.
      const originalEstimate = _olEstimateCell(row[p.estimate]);
      if (!status && !originalEstimate) continue;
      const photo = safeStr(row[p.photo]).trim();
      items.push({ section, item: p.item, status, originalEstimate, photo, akashAmount: '', remark: '' });
    }
  }
  /* Technician Cost (OL_TECHNICIAN_COST_COL) — explicit follow-up 2026-12-02
     ("yah table mai techinicl cost bhi add hai kya"): NOT one of
     OL_INSPECTION_POINTS/OL_MACHINE_POINTS, so the loop above never sees
     it — same gap _olInspectionEstimateTotal's own 2026-11-13 BUG FOUND
     AND FIXED comment describes for the Stage 5 Cost Reference card. Same
     "counts on its own, independent of whether any checklist point was
     faulted" rule that function uses (hours > 0 OR cost > 0), not folded
     into the loop above since it isn't a checklist point at all. Section
     'Labour', matching buildEstimateTotals' own line for this exact cost. */
  const hours = Number(safeStr(row[OL_TECHNICIAN_HOURS_COL]).trim());
  const cost = Number(safeStr(row[OL_TECHNICIAN_COST_COL]).trim().replace(/,/g, ''));
  if ((Number.isFinite(hours) && hours > 0) || (Number.isFinite(cost) && cost > 0)) {
    items.push({
      section: 'Labour',
      item: `Technician (${fmtNumCell(row[OL_TECHNICIAN_HOURS_COL])} hr @ ₹${OL_TECHNICIAN_RATE_PER_HOUR}/hr)`,
      status: '',
      originalEstimate: fmtNumCell(row[OL_TECHNICIAN_COST_COL]),
      akashAmount: '',
      remark: ''
    });
  }
  return items;
}

/** Stage 4A (Inspection Approval) pending queue — explicit request
 *  2026-12-02 ("stage 4 ke baad stage 4A inspection approval stage add").
 *  Mirrors getOffLeaseApprovalData's own shape, scoped to Stage 4 (internal
 *  OL_INSPECTION_INTERNAL) instead of Stage 1: a row qualifies once
 *  Inspection Checklist is Completed AND OL_INSPECTION_APPROVAL_STATUS_COL
 *  is still blank. NOT a hard gate on anything past this stage (confirmed
 *  explicitly — Stage 5/Final Billing can start in parallel, unlike Stage
 *  1A blocking Stage 2), so getOffLeaseData's own gating is untouched. */
export async function getOffLeaseInspectionApprovalData(user, preFetchedSheetData) {
  await _ensureOffLeaseSheet();
  const { rows } = preFetchedSheetData || await getSheetDataFromMongo(OL_SHEET);
  if (!rows.length) return { data: [], count: 0 };

  const gate = await _offLeaseAccessGate(user);
  const inspInfo = OL_STAGE_INFO[OL_INSPECTION_INTERNAL];
  const budget = SLA_MS.approval; // reuses the same 1h budget as Stage 1A — no Stage-4A-specific budget defined yet

  const finalData = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row[0] || String(row[0]).trim() === '') continue;
    if (gate && !gate(safeStr(row[5]))) continue;

    const inspStatus = safeStr(row[inspInfo.statusCol]).trim().toLowerCase();
    if (inspStatus !== 'completed') continue;
    const apprStatus = safeStr(row[OL_INSPECTION_APPROVAL_STATUS_COL]).trim();
    if (apprStatus !== '') continue;

    let items = [];
    try { items = JSON.parse(safeStr(row[OL_INSPECTION_APPROVAL_ITEMS_COL]) || '[]'); } catch (e) { items = []; }
    if (!items.length) items = _seedInspectionApprovalItems(row);

    const tsCol = inspInfo.statusCol - 2;
    const start = parseStamp(safeStr(row[tsCol]).trim());
    let tat = null;
    if (start) {
      const elapsed = Date.now() - start.getTime();
      tat = {
        startedAt: start.toISOString(), budget: budgetLabel(budget), elapsed: humanize(elapsed), elapsedMs: elapsed,
        delayed: elapsed > budget, overdueBy: elapsed > budget ? humanize(elapsed - budget) : '', completed: false
      };
    }

    finalData.push({ container: safeStr(row[0]), clientName: safeStr(row[5]), leaseId: safeStr(row[1]), _rowNum: i + 2, items, tat });
  }

  return { data: finalData, count: finalData.length, tatBudget: budgetLabel(budget) };
}

/** Stage 4A's own no-login review link — explicit request 2026-12-04 ("link
 *  kiya tho bina login password ke dirct woh open hoye and approval and
 *  edit kar skte hai"), same signed-token mechanism as the Refund review
 *  link (refunds.service.js's _mintRefundReviewLink) — see
 *  env.inspectionApprovalLinkSecret's own doc comment for why this one
 *  defaults to the already-working refund secret instead of degrading to
 *  "disabled". Bound to BOTH rowNum and containerNo (not rowNum alone) —
 *  this sheet allows duplicate container numbers across rows, so the extra
 *  check costs nothing and catches a token somehow minted against a stale
 *  row position. 60 days, same as the refund link: an indefinitely-sitting
 *  link in an inbox/chat, not a short-lived handoff. */
const INSPECTION_APPROVAL_REVIEW_BASE_URL = 'https://lease.crystalgrp.xyz/inspection-approval-review';
const INSPECTION_APPROVAL_REVIEW_TOKEN_TTL_SECS = 60 * 60 * 24 * 60;

function _mintInspectionApprovalReviewLink(rowNum, containerNo) {
  if (!env.inspectionApprovalLinkSecret) return null;
  const token = signLink({ rowNum, containerNo }, 'inspection', env.inspectionApprovalLinkSecret, INSPECTION_APPROVAL_REVIEW_TOKEN_TTL_SECS);
  return `${INSPECTION_APPROVAL_REVIEW_BASE_URL}?rowNum=${rowNum}&containerNo=${encodeURIComponent(containerNo)}&token=${encodeURIComponent(token)}`;
}

function _verifyInspectionApprovalReviewToken(token, rowNum, containerNo) {
  if (!env.inspectionApprovalLinkSecret) throw accessDenied('Review links are not enabled on this server.');
  let payload;
  try {
    payload = verifyLink(token, 'inspection', env.inspectionApprovalLinkSecret);
  } catch (e) {
    /* Distinguished 2026-12-05 (explicit report: "the approval link that is
     * being generated is incorrect in sheet") — logged server-side only
     * (the user-facing message stays the same generic wording either way,
     * same as the refund review link's own identical catch) so a genuinely
     * expired link (TTL run out) can be told apart, in the logs, from a bad
     * signature — the latter only happens if env.inspectionApprovalLinkSecret
     * (or its REFUND_REVIEW_SECRET fallback — see that var's own doc
     * comment in config/env.js) changed value between when this specific
     * token was minted and now, which invalidates every outstanding link at
     * once and needs fixing at the env-var level, not in this code. */
    console.warn(`[INSPECTION-APPROVAL-LINK] verify failed for row ${rowNum}/${containerNo}: ${e?.message || e}`);
    throw accessDenied('This review link is invalid or has expired.');
  }
  if (Number(payload.rowNum) !== Number(rowNum) || safeStr(payload.containerNo).trim() !== safeStr(containerNo).trim()) {
    throw accessDenied('This review link does not match the requested entry.');
  }
}

/** Mints (or re-mints — tokens are stateless, a fresh one is just as valid)
 *  the review link for one specific pending Stage 4A row — called from an
 *  authenticated "Copy Review Link" button on the real queue
 *  (InspectionApprovalQueue.jsx), so a real LMS permission check still
 *  applies here even though the resulting link itself needs none. */
export async function getInspectionApprovalReviewLink(containerNo, knownRow, userEmail) {
  await checkActionPermission('offleaseinspectionapproval', userEmail);
  const { rows } = await getSheetDataFromMongo(OL_SHEET);
  const rn = _resolveOlRow(rows, containerNo, knownRow);
  if (rn === -1) throw new AppError(`Not found: ${containerNo}`);
  const link = _mintInspectionApprovalReviewLink(rn, containerNo);
  if (!link) throw new AppError('Review links are not enabled on this server.', 503);
  return link;
}

/** Rewrites the live Sheet's review-link cell with a freshly minted token —
 *  outbox replay target for the self-heal in getInspectionApprovalEntryForReview
 *  below; never called directly. `rowNum` is validated the same way every
 *  other Off-Lease write is (_resolveOlRow) before anything is written. */
export async function relinkInspectionApprovalSheetWrite(rowNum, containerNo, newLink) {
  const { rows } = await getSheetData(OL_SHEET);
  const rn = _resolveOlRow(rows, containerNo, rowNum);
  if (rn === -1) return 'OK';
  await batchUpdateValues([
    { range: `'${OL_SHEET}'!${colLetter(OL_INSPECTION_APPROVAL_REVIEW_LINK_COL)}${rn}`, values: [[newLink]] }
  ]);
  return 'OK';
}

/** Bulk admin repair (2026-12-05, explicit request: "yahi link mujhe sheet pe
 *  chahiye" — every pending Stage 4A row's Sheet cell should already hold a
 *  WORKING review link, not wait for Akash to open a broken one first and
 *  trigger the one-row-at-a-time self-heal above). Re-mints and rewrites the
 *  review link for every row currently showing 'Pending' in the Inspection
 *  Approval column, in one pass — covers every link gone stale for any
 *  reason (a secret rotation, the historical triple-mint bug) at once. */
export async function relinkAllPendingInspectionApprovals() {
  /* BUG FOUND AND FIXED 2026-12-07 (explicit report: the button ran, said
     nothing, and the sheet still held the old links — confirmed by decoding
     every link's `iat`: 18 of 20 unchanged). This read used to be
     getSheetData — a LIVE Sheets call — so whenever the app was inside its
     Google quota lockout the read threw and the whole function aborted
     before writing a single cell. All-or-nothing, and the one moment you
     most want to repair links in bulk (lots of rows, lots of recent API
     traffic) is exactly when that lockout is most likely to be active.
     Nothing here needs live data: container number and the Pending label
     both live in the Mongo mirror, which is position-keyed `row_<i>` — the
     same index this loop already uses for rn (i + 2) and the mirror patch
     key, so the mapping is unchanged. Only the WRITE needs the API now. */
  /* Same guard as the per-row self-heal: on a dev server this would rewrite
     EVERY pending row's link with dev-signed tokens in one pass — the worst
     possible version of the localhost/production tug-of-war this flag
     exists to stop. See env.reviewLinkWritesDisabled. */
  if (env.reviewLinkWritesDisabled) {
    throw new AppError('This server is configured not to rewrite shared review links (OL_REVIEW_LINK_READONLY). Run this on production.', 409);
  }
  const { rows } = await getSheetDataFromMongo(OL_SHEET);
  const cellUpdates = [];
  const mongoPatches = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (safeStr(row[OL_INSPECTION_APPROVAL_PENDING_LABEL_COL]).trim() !== 'Pending') continue;
    const containerNo = safeStr(row[0]).trim();
    if (!containerNo) continue;
    const rn = i + 2;
    const freshLink = _mintInspectionApprovalReviewLink(rn, containerNo);
    if (!freshLink) continue;
    cellUpdates.push({ range: `'${OL_SHEET}'!${colLetter(OL_INSPECTION_APPROVAL_REVIEW_LINK_COL)}${rn}`, values: [[freshLink]] });
    mongoPatches.push({ key: `row_${i}`, link: freshLink });
  }
  if (cellUpdates.length) await batchUpdateValues(cellUpdates);
  for (const p of mongoPatches) {
    try { await patchMongoMirrorRowByKey(OL_SHEET, p.key, { [OL_INSPECTION_APPROVAL_REVIEW_LINK_COL]: p.link }); } catch (e) { /* best-effort, matches every other mirror patch in this file */ }
  }
  return `Refreshed ${cellUpdates.length} pending Inspection Approval review link(s).`;
}

/**
 * Keeps every pending Stage 4A row's review link WORKING, without anyone
 * pressing anything.
 *
 * Explicit question 2026-12-08: "but why i have to click that button in sync
 * status again and again". Because nothing did this on a schedule — the
 * bulk relink (above) and the per-row self-heal were the only two repair
 * paths, and both need a human to notice a link is dead first. Akash is the
 * one who notices, which means the failure is always discovered by the
 * person it blocks.
 *
 * A link goes bad for three reasons, and this one job covers all three:
 *
 *  1. SIGNED BY A DIFFERENT SERVER. localhost and production hold different
 *     INSPECTION_APPROVAL_LINK_SECRET values but write to the SAME live
 *     sheet — proved 2026-12-08 by verifying every pending row's token
 *     locally: 15 of 20 were dev-signed and therefore dead for Akash.
 *  2. THE ROW MOVED. The token carries rowNum, and
 *     _verifyInspectionApprovalReviewToken rejects it if the row no longer
 *     holds that container. Insert or delete one row in the sheet and every
 *     link below it breaks at once.
 *  3. RE-OPENED WITHOUT A LINK. A row decided and then sent back to Pending
 *     can land with an empty link cell (seen 2026-12-07 on row 6 /
 *     CICU4881946).
 *
 * Cheap enough to run often: the scan is pure Mongo + local HMAC, no Sheets
 * read at all, and it writes ONLY the cells that are actually broken — a
 * healthy sheet costs zero API calls. Mirrors relinkAllPendingInspectionApprovals'
 * single batched write for the repairs it does make.
 */
export async function healStalePendingInspectionApprovalLinks() {
  if (!env.inspectionApprovalLinkSecret) return { checked: 0, repaired: 0, skipped: 'no secret configured' };
  /* Never from a dev box — re-minting here is cause (1) above, not a cure. */
  if (env.reviewLinkWritesDisabled) return { checked: 0, repaired: 0, skipped: 'OL_REVIEW_LINK_READONLY' };

  const { rows } = await getSheetDataFromMongo(OL_SHEET);
  const cellUpdates = [];
  const mongoPatches = [];
  let checked = 0;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (safeStr(row[OL_INSPECTION_APPROVAL_PENDING_LABEL_COL]).trim() !== 'Pending') continue;
    const containerNo = safeStr(row[0]).trim();
    if (!containerNo) continue;
    checked++;

    const rn = i + 2;
    const link = safeStr(row[OL_INSPECTION_APPROVAL_REVIEW_LINK_COL]).trim();

    /* Healthy means: there IS a link, its token verifies under the secret
       THIS server signs with, and its payload still points at this exact
       row and container. Anything else gets replaced. */
    let healthy = false;
    if (link) {
      const m = link.match(/[?&]token=([^&]+)/);
      if (m) {
        try {
          const payload = verifyLink(decodeURIComponent(m[1]), 'inspection', env.inspectionApprovalLinkSecret);
          healthy = Number(payload.rowNum) === rn && safeStr(payload.containerNo).trim() === containerNo;
        } catch (e) { healthy = false; }
      }
    }
    if (healthy) continue;

    const freshLink = _mintInspectionApprovalReviewLink(rn, containerNo);
    if (!freshLink) continue;
    cellUpdates.push({ range: `'${OL_SHEET}'!${colLetter(OL_INSPECTION_APPROVAL_REVIEW_LINK_COL)}${rn}`, values: [[freshLink]] });
    mongoPatches.push({ key: `row_${i}`, link: freshLink, rn, containerNo });
  }

  if (!cellUpdates.length) return { checked, repaired: 0 };

  await batchUpdateValues(cellUpdates);
  for (const p of mongoPatches) {
    try { await patchMongoMirrorRowByKey(OL_SHEET, p.key, { [OL_INSPECTION_APPROVAL_REVIEW_LINK_COL]: p.link }); } catch (e) { /* best-effort, as everywhere else here */ }
  }
  console.log(`[INSPECTION-APPROVAL-LINK] healed ${cellUpdates.length}/${checked} pending review link(s): ${mongoPatches.map((p) => `${p.rn}/${p.containerNo}`).join(', ')}`);
  return { checked, repaired: cellUpdates.length };
}

/** GET for the no-login review page — mirrors getRefundEntryForReview's own
 *  doc comment: reads the Mongo mirror by exact `row_N` key (never a
 *  container-number match — this sheet allows duplicates), never a live
 *  Sheets read on every open. */
export async function getInspectionApprovalEntryForReview(rowNum, containerNo, token) {
  const wantKey = `row_${rowNum - 2}`;
  const found = (await getMongoRowsWithKeys(OL_SHEET)).find((r) => r.key === wantKey);

  try {
    _verifyInspectionApprovalReviewToken(token, rowNum, containerNo);
  } catch (verifyErr) {
    // STALE-LINK SELF-HEAL (2026-12-05, explicit report: "the approval link
    // ... is incorrect in sheet" / "link not working") — a token can go bad
    // for reasons that have nothing to do with the entry itself still being
    // genuinely pending (e.g. the signing secret changed on the server
    // since this specific token was minted, invalidating every outstanding
    // link at once — see _verifyInspectionApprovalReviewToken's own doc
    // comment). Rather than leave Akash stuck re-reading the same dead link
    // off the sheet forever, if this row/container is still a real, pending
    // Stage 4A entry, mint a brand-new token under the CURRENT secret and
    // push it to both Mongo and the live Sheet cell right now — same
    // Mongo-first + outbox-replay pattern as every other write here. The
    // requester with the bad link still gets a clear error (this was never
    // meant to let an unverified token view/approve anything), but the next
    // time anyone opens the link from the sheet, it will actually work.
    const row = found?.row;
    const stillPending = row
      && safeStr(row[0]).trim() === safeStr(containerNo).trim()
      && safeStr(row[OL_INSPECTION_APPROVAL_PENDING_LABEL_COL]).trim() === 'Pending';
    if (stillPending) {
      /* A dev server must not re-mint into the SHARED live sheet — it signs
         with a different secret, so "healing" the cell here is what breaks
         the row for Akash on production. See env.reviewLinkWritesDisabled. */
      if (env.reviewLinkWritesDisabled) {
        console.warn(`[INSPECTION-APPROVAL-LINK] self-heal SKIPPED for row ${rowNum}/${containerNo} — OL_REVIEW_LINK_READONLY is set on this server.`);
        throw accessDenied('This link was signed by a different server than the one serving this page, so it cannot be verified here. Open it on production instead — this server is configured not to rewrite shared review links.');
      }
      try {
        const freshLink = _mintInspectionApprovalReviewLink(rowNum, containerNo);
        if (freshLink) {
          await patchMongoMirrorRowByKey(OL_SHEET, wantKey, { [OL_INSPECTION_APPROVAL_REVIEW_LINK_COL]: freshLink });
          await enqueueSheetReplay('offlease.relinkInspectionApproval', [rowNum, containerNo, freshLink]);
        }
      } catch (healErr) {
        console.warn(`[INSPECTION-APPROVAL-LINK] self-heal failed for row ${rowNum}/${containerNo}: ${healErr?.message || healErr}`);
      }
      /* Deliberately NOT returning the fresh token in this response: the
         token IS the credential, so handing a working one to whoever just
         presented an unverifiable one would make the signature check
         decorative. It goes to the sheet, which only staff can read. */
      throw accessDenied('This link had gone stale. A fresh one was just written to the Off-Lease Tracking sheet for this container — reopen it from there (give it a few seconds to sync) and it will work. Retrying this same link will keep failing.');
    }
    throw verifyErr;
  }

  if (!found) throw notFound(`Row ${rowNum} not found`);
  const row = found.row;
  if (safeStr(row[0]).trim() !== safeStr(containerNo).trim()) {
    throw accessDenied('This review link does not match the requested entry.');
  }

  const apprStatus = safeStr(row[OL_INSPECTION_APPROVAL_STATUS_COL]).trim();
  let items = [];
  try { items = JSON.parse(safeStr(row[OL_INSPECTION_APPROVAL_ITEMS_COL]) || '[]'); } catch (e) { items = []; }
  if (!items.length) items = _seedInspectionApprovalItems(row);

  return {
    container: safeStr(row[0]), clientName: safeStr(row[5]), leaseId: safeStr(row[1]),
    rowNum, status: apprStatus, items
  };
}

/**
 * Who gets recorded in the Stage 4A "approved by" column for a decision
 * taken through the no-login review link.
 *
 * This used to be the fixed string 'Akash (via review link)' — a label,
 * not an address, which the approval row then carried for ever (explicit
 * request 2026-12-16 to record the real email instead). There is no
 * recipient to read it off: the link is written into the Off-Lease
 * Tracking sheet (OL_INSPECTION_APPROVAL_REVIEW_LINK_COL), not emailed to
 * anyone, so whoever opens it is only ever identified by the token.
 *
 * Two honest sources, in order:
 *   1. The session, when the reviewer happens to be signed in to the LMS
 *      in the same browser. optionalAuth runs before this route (app.js),
 *      so req.user is already resolved — nothing extra is asked of them,
 *      and the decision itself still rides on the token, not the session.
 *   2. env.offleaseInspectionApproverEmail, the configured Stage 4A
 *      approver (aa@crystalgroup.in, confirmed 2026-12-16), for the
 *      common case of opening the link straight from the sheet with no
 *      session at all.
 *
 * If neither is available it records the bare provenance rather than
 * inventing an address: a name in an email column is worse than an
 * admitted blank, because every later reader treats that column as one.
 */
export function _inspectionApprovalActor(actorEmail) {
  const fromSession = safeStr(actorEmail).trim();
  if (fromSession.includes('@')) return fromSession.toLowerCase();
  const configured = safeStr(env.offleaseInspectionApproverEmail).trim();
  if (configured.includes('@')) return configured.toLowerCase();
  return 'via review link';
}

/** No-login decision for the review page — the verified token IS the
 *  authorization, same shape as decideRefundApprovalViaLink. actorEmail
 *  is the signed-in reviewer when there is one; see
 *  _inspectionApprovalActor for what gets recorded when there is not. */
export async function decideInspectionApprovalViaLink(rowNum, containerNo, status, remarks, items, token, actorEmail) {
  _verifyInspectionApprovalReviewToken(token, rowNum, containerNo);
  return saveOffLeaseInspectionApprovalActionFast(
    containerNo, status, _inspectionApprovalActor(actorEmail), remarks, items, rowNum,
    { skipPermissionCheck: true }
  );
}

/** Stage 4A decision — explicit request 2026-12-02. Akash is the sole
 *  approver (confirmed explicitly — one person, one step, unlike Stage 1A's
 *  separate multi-stage chain elsewhere in this app). `items` is his final
 *  edited/added line-item list (see OL_INSPECTION_APPROVAL_ITEMS_COL's own
 *  doc comment) — saved regardless of decision, so a rejected row still
 *  keeps whatever he'd already filled in once Stage 4 is resubmitted and it
 *  comes back to him. Reject reopens Stage 4 for correction (confirmed
 *  explicitly) — same "Sent Back" marker + reopen shape as Stage 1A's own
 *  saveOffLeaseSendBackFromApproval, folded into this one call since there
 *  is no separate "send back" action in this simpler flow: Reject IS the
 *  send-back. */
export async function saveOffLeaseInspectionApprovalAction(containerNo, status, userEmail, remarks, items, knownRow, opts = {}) {
  if (!opts.skipPermissionCheck) await checkActionPermission('offleaseinspectionapproval', userEmail);
  const decision = String(status || '').trim();
  if (decision !== 'Approved' && decision !== 'Rejected') throw new AppError('Status must be Approved or Rejected');

  return withSheetLock(OL_SHEET, async () => {
    const { rows } = await getSheetData(OL_SHEET);
    const rn = _resolveOlRow(rows, containerNo, knownRow);
    if (rn === -1) throw new AppError(`Not found: ${containerNo}`);
    const row = rows[rn - 2] || [];
    if (safeStr(row[OL_INSPECTION_APPROVAL_STATUS_COL]).trim() !== '') return 'ALREADY_PROCESSED';

    /* The moment Akash actually decided, carried in on opts.decidedAtIso
       from the Fast path (2026-12-14). Without it this function, which
       normally runs from the outbox replay, re-stamps the approval columns
       at replay time while the Mongo mirror already holds the real moment —
       two different times for one decision. Falls back to now for any
       caller that does not supply it, including entries queued before this
       shipped. */
    const decidedAt = _resolveStampAt(opts.decidedAtIso);
    const stamp = dmyTime(decidedAt);
    const itemsJson = JSON.stringify(_withFinalAmounts(items));
    const finalStatus = decision === 'Rejected' ? 'Sent Back' : 'Approved';
    const finalRemark = safeStr(remarks).trim() || (decision === 'Rejected' ? 'Sent back for correction.' : '');
    const cellUpdates = [
      { range: `'${OL_SHEET}'!${colLetter(OL_INSPECTION_APPROVAL_ITEMS_COL)}${rn}`, values: [[itemsJson]] },
      { range: `'${OL_SHEET}'!${colLetter(OL_INSPECTION_APPROVAL_TIMESTAMP_COL)}${rn}`, values: [[stamp]] },
      { range: `'${OL_SHEET}'!${colLetter(OL_INSPECTION_APPROVAL_USER_COL)}${rn}`, values: [[userEmail || '']] },
      { range: `'${OL_SHEET}'!${colLetter(OL_INSPECTION_APPROVAL_STATUS_COL)}${rn}`, values: [[finalStatus]] },
      { range: `'${OL_SHEET}'!${colLetter(OL_INSPECTION_APPROVAL_REMARK_COL)}${rn}`, values: [[finalRemark]] },
      // No longer pending — the sheet-reading-staff status column now shows
      // the real outcome ('Approved'/'Sent Back') instead of going blank,
      // per explicit follow-up 2026-12-04 ("jo approval hua hai woh bhi
      // approved dikhne chhaiye hai"); the link clears either way since
      // there's nothing left to review via it.
      { range: `'${OL_SHEET}'!${colLetter(OL_INSPECTION_APPROVAL_PENDING_LABEL_COL)}${rn}`, values: [[finalStatus]] },
      { range: `'${OL_SHEET}'!${colLetter(OL_INSPECTION_APPROVAL_REVIEW_LINK_COL)}${rn}`, values: [['']] }
    ];
    if (decision === 'Rejected') {
      // Reopen Stage 4 — same reopen shape as every other send-back in this file.
      cellUpdates.push({ range: `'${OL_SHEET}'!${colLetter(OL_STAGE_INFO[OL_INSPECTION_INTERNAL].statusCol)}${rn}`, values: [['']] });
    }
    /* Clear Stage 4.5's own "Sent Back" marker — explicit request
       2026-12-03: re-approving here is exactly what it means to have
       addressed a Stage 4.5 rejection, so that row leaves "Send Back
       Pending" and lands back in "Final Confirmation" fresh, same
       clear-on-resubmit shape saveOffLeaseStage uses for Stage 4A itself. */
    if (decision === 'Approved' && safeStr(row[OL_FINAL_CONFIRMATION_STATUS_COL]).trim() === 'Sent Back') {
      cellUpdates.push(
        { range: `'${OL_SHEET}'!${colLetter(OL_FINAL_CONFIRMATION_STATUS_COL)}${rn}`, values: [['']] },
        { range: `'${OL_SHEET}'!${colLetter(OL_FINAL_CONFIRMATION_TIMESTAMP_COL)}${rn}`, values: [['']] },
        { range: `'${OL_SHEET}'!${colLetter(OL_FINAL_CONFIRMATION_USER_COL)}${rn}`, values: [['']] },
        { range: `'${OL_SHEET}'!${colLetter(OL_FINAL_CONFIRMATION_REMARK_COL)}${rn}`, values: [['']] }
      );
    }
    await batchUpdateValues(cellUpdates);

    const mirrorPatch = {
      [`row.${OL_INSPECTION_APPROVAL_ITEMS_COL}`]: itemsJson,
      [`row.${OL_INSPECTION_APPROVAL_TIMESTAMP_COL}`]: stamp,
      [`row.${OL_INSPECTION_APPROVAL_USER_COL}`]: userEmail || '',
      [`row.${OL_INSPECTION_APPROVAL_STATUS_COL}`]: finalStatus,
      [`row.${OL_INSPECTION_APPROVAL_REMARK_COL}`]: finalRemark,
      [`row.${OL_INSPECTION_APPROVAL_PENDING_LABEL_COL}`]: finalStatus,
      [`row.${OL_INSPECTION_APPROVAL_REVIEW_LINK_COL}`]: ''
    };
    if (decision === 'Rejected') mirrorPatch[`row.${OL_STAGE_INFO[OL_INSPECTION_INTERNAL].statusCol}`] = '';
    if (decision === 'Approved' && safeStr(row[OL_FINAL_CONFIRMATION_STATUS_COL]).trim() === 'Sent Back') {
      mirrorPatch[`row.${OL_FINAL_CONFIRMATION_STATUS_COL}`] = '';
      mirrorPatch[`row.${OL_FINAL_CONFIRMATION_TIMESTAMP_COL}`] = '';
      mirrorPatch[`row.${OL_FINAL_CONFIRMATION_USER_COL}`] = '';
      mirrorPatch[`row.${OL_FINAL_CONFIRMATION_REMARK_COL}`] = '';
    }
    await getCollection(OL_SHEET).updateOne({ key: `row_${rn - 2}` }, { $set: { ...mirrorPatch, updatedAt: new Date() } }).catch((e) => {
      console.error('[OL-4A] mirror patch failed (reconcile will correct):', e?.message || e);
    });
    cacheRemove(`mongo_raw_v1:${OL_SHEET}`);

    /* Decision notification — explicit request 2026-12-07. Sent from the
       LIVE function rather than the Fast path on purpose: this is the one
       place that runs exactly once in BOTH modes (directly under
       DATA_SOURCE=central, and via the outbox replay otherwise), so the mail
       can neither be sent twice nor skipped. A retry of a half-failed replay
       re-enters through the ALREADY_PROCESSED guard above and returns before
       reaching here, so a retry cannot duplicate the mail either.
       Best-effort — an approval that is already written to the sheet must
       never be rolled back by a mail-server problem. */
    try {
      await _sendInspectionApprovalDecisionEmail(row, safeStr(row[0]) || containerNo, finalStatus, items, userEmail, finalRemark);
    } catch (e) {
      console.error('[OL-4A-EMAIL]', e?.message || e);
    }
    /* Approved only: the client gets the inspection report (request 2027-01-01).
       Same once-only spot as the decision mail above, so it cannot go twice. */
    if (decision === 'Approved') {
      try {
        await _sendInspectionReportToClient(row, safeStr(row[0]) || containerNo, items);
      } catch (e) {
        console.error('[OL-CLIENT-REPORT]', e?.message || e);
      }
    }

    /* A Rejected decision here IS a send-back (see this function's own doc
       comment) — it reopens Stage 4 — so it gets a dated history entry like
       every other send-back path. Approved does not: nothing is being sent
       back, and the approval columns already carry that decision. Logged
       from the LIVE function for the same reason the decision email is,
       one line above: this is the one place that runs exactly once in both
       central and outbox modes. */
    if (decision === 'Rejected') {
      await _logOffLeaseSendBack({
        row, containerNo,
        fromStage: OL_CAPTION_INSPECTION_APPROVAL,
        toStage: stageCaption(OL_INSPECTION_INTERNAL),
        reason: 'Inspection Approval Rejected',
        remarks: finalRemark, by: userEmail, at: decidedAt
      });
    }

    return 'OK';
  });
}

/** Mongo-first fast path for Stage 4A — same trade-off as every other Fast
 *  path in this file. */
export async function saveOffLeaseInspectionApprovalActionFast(containerNo, status, userEmail, remarks, items, knownRow, opts = {}) {
  if (isCentral()) return saveOffLeaseInspectionApprovalAction(containerNo, status, userEmail, remarks, items, knownRow, opts);
  if (!opts.skipPermissionCheck) await checkActionPermission('offleaseinspectionapproval', userEmail);
  const decision = String(status || '').trim();
  if (decision !== 'Approved' && decision !== 'Rejected') throw new AppError('Status must be Approved or Rejected');

  const docs = await getMongoRowsWithKeys(OL_SHEET);
  const found = _resolveOlMongoDoc(docs, containerNo, knownRow);
  if (!found) throw new AppError(`Not found: ${containerNo}`);
  if (safeStr(found.row[OL_INSPECTION_APPROVAL_STATUS_COL]).trim() !== '') return 'ALREADY_PROCESSED';

  // The real moment of the decision — threaded to the replay via opts below.
  const decidedAt = new Date();
  const stamp = dmyTime(decidedAt);
  const itemsJson = JSON.stringify(_withFinalAmounts(items));
  const finalStatus = decision === 'Rejected' ? 'Sent Back' : 'Approved';
  const finalRemark = safeStr(remarks).trim() || (decision === 'Rejected' ? 'Sent back for correction.' : '');
  const patch = {
    [`row.${OL_INSPECTION_APPROVAL_ITEMS_COL}`]: itemsJson,
    [`row.${OL_INSPECTION_APPROVAL_TIMESTAMP_COL}`]: stamp,
    [`row.${OL_INSPECTION_APPROVAL_USER_COL}`]: userEmail || '',
    [`row.${OL_INSPECTION_APPROVAL_STATUS_COL}`]: finalStatus,
    [`row.${OL_INSPECTION_APPROVAL_REMARK_COL}`]: finalRemark,
    [`row.${OL_INSPECTION_APPROVAL_PENDING_LABEL_COL}`]: finalStatus,
    [`row.${OL_INSPECTION_APPROVAL_REVIEW_LINK_COL}`]: ''
  };
  if (decision === 'Rejected') patch[`row.${OL_STAGE_INFO[OL_INSPECTION_INTERNAL].statusCol}`] = '';
  if (decision === 'Approved' && safeStr(found.row[OL_FINAL_CONFIRMATION_STATUS_COL]).trim() === 'Sent Back') {
    patch[`row.${OL_FINAL_CONFIRMATION_STATUS_COL}`] = '';
    patch[`row.${OL_FINAL_CONFIRMATION_TIMESTAMP_COL}`] = '';
    patch[`row.${OL_FINAL_CONFIRMATION_USER_COL}`] = '';
    patch[`row.${OL_FINAL_CONFIRMATION_REMARK_COL}`] = '';
  }

  await getCollection(OL_SHEET).updateOne({ key: found.key }, { $set: { ...patch, updatedAt: new Date() } });
  const resolvedRow = knownRow ?? (parseInt(found.key.replace('row_', ''), 10) + 2);
  // `opts` included — the replay target is the live saveOffLeaseInspectionApprovalAction
  // itself, which needs skipPermissionCheck too: 'Akash (via review link)' is
  // a label, not a real checkActionPermission-able user (same reasoning as
  // refunds.service.js's own decideRefundApprovalFast replay call).
  /* decidedAtIso rides along inside opts, which this replay already
     carries — no signature change, and an older deployment simply ignores
     the unknown key and stamps at replay time as it does today. */
  await enqueueSheetReplay('offlease.saveOffLeaseInspectionApprovalAction', [containerNo, status, userEmail, remarks, items, resolvedRow, { ...opts, decidedAtIso: decidedAt.toISOString() }], { actor: userEmail });
  return 'OK';
}

/** Stage 4.5 (Final Confirmation) queue — explicit request 2026-12-03.
 *  Returns every row where Stage 4A (Akash) has Approved, regardless of
 *  which of the two tabs it belongs in — `status` on each row is '' (shows
 *  in "Final Confirmation") or 'Sent Back' (shows in "Send Back Pending");
 *  the frontend splits these into its own two tabs locally rather than two
 *  separate API calls, since it's the same underlying query either way. */
export async function getOffLeaseFinalConfirmationData(user, preFetchedSheetData) {
  await _ensureOffLeaseSheet();
  const { rows } = preFetchedSheetData || await getSheetDataFromMongo(OL_SHEET);
  if (!rows.length) return { data: [], count: 0 };

  const gate = await _offLeaseAccessGate(user);
  const finalData = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row[0] || String(row[0]).trim() === '') continue;
    if (gate && !gate(safeStr(row[5]))) continue;

    /* A "Purchased" Move To Stage lands HERE, not at Final Billing —
       explicit request 2026-12-08 ("stage 4.5 mai jayega stage 5 mai nahi,
       Stage 4.5 Final Confirmation ismai haa"). It cannot arrive through
       the normal door: that door is Stage 4A Approved, and a sold container
       deliberately skips Gate In and Inspection entirely (see
       _prepareMoveToStage), so its Inspection Approval status stays blank
       forever and the check below would exclude it permanently. This is a
       SECOND, independent way into the same queue — not a relaxation of the
       4A rule for anyone else.
       Note the amounts Stage 4.5 exists to settle (Repair Estimate /
       Transport Bill / SD / Outstanding) are exactly what a sale still
       needs agreed with the client, which is why this is the right queue
       for it rather than a shortcut straight to billing. */
    const landsHereByMove = OL_FINAL_CONFIRMATION_MOVE_REASONS.has(safeStr(row[OL_MOVE_REASON_COL]).trim());
    const apprStatus = safeStr(row[OL_INSPECTION_APPROVAL_STATUS_COL]).trim();
    if (apprStatus !== 'Approved' && !landsHereByMove) continue;
    const fcStatus = safeStr(row[OL_FINAL_CONFIRMATION_STATUS_COL]).trim();
    if (fcStatus !== '' && fcStatus !== 'Sent Back') continue; // 'Confirmed' — fully done, drop from both tabs

    /* BUG FOUND AND FIXED 2026-12-05 (explicit report: Draeger India's OF0002/
     * OF0003, already sitting at Stage 6B/Accounts Approval, were still
     * showing in this "51" Final Confirmation queue): nothing gates Stage 5
     * (Final Billing) or anything after it on OL_FINAL_CONFIRMATION_STATUS_COL
     * ever being set (see saveOffLeaseStage/Fast — no such check exists for
     * stageNum 5), so a container entered before this Stage 4.5 feature
     * shipped (2026-12-03), or pushed through by any other path, can reach
     * Stage 6/6A/6B/6C/7/8 while this column stays permanently blank — which
     * the check above alone reads as "still pending Final Confirmation"
     * forever. Stage 5 (Final Billing, OL_STAGE_INFO[5]) already being
     * Completed is unambiguous proof the container moved on regardless of
     * this status column, since every later stage (6/7/8) requires Stage 5
     * complete first — so that alone is enough to exclude it here, without
     * needing to separately check each later stage's own status column. */
    if (safeStr(row[OL_STAGE_INFO[5].statusCol]).trim() === 'Completed') continue;

    const table = _readFinalConfirmationTableForRow(row);

    finalData.push({
      container: safeStr(row[0]),
      clientName: safeStr(row[5]),
      leaseId: safeStr(row[1]),
      _rowNum: i + 2,
      status: fcStatus,
      remark: safeStr(row[OL_FINAL_CONFIRMATION_REMARK_COL]).trim(),
      user: safeStr(row[OL_FINAL_CONFIRMATION_USER_COL]).trim(),
      timestamp: safeStr(row[OL_FINAL_CONFIRMATION_TIMESTAMP_COL]).trim(),
      table
    });
  }

  return { data: finalData, count: finalData.length };
}

/** Stage 4.5 decision — explicit request 2026-12-03. Internal team member
 *  confirms with the client themselves (phone/email/WhatsApp, outside this
 *  app — confirmed explicitly, no client-facing link) and records the
 *  outcome here. Reject reopens Stage 4A (same "Reject reopens the stage
 *  before it" shape Stage 4A itself uses for Stage 4) — Akash re-approving
 *  clears this stage's own "Sent Back" marker (see the clear block in
 *  saveOffLeaseInspectionApprovalAction(Fast) above), moving the row back
 *  into "Final Confirmation" fresh rather than leaving it stuck. */
export async function saveOffLeaseFinalConfirmationAction(containerNo, status, userEmail, remarks, knownRow, decidedAtIso = '') {
  await checkActionPermission('offleasefinalconfirmation', userEmail);
  const decision = String(status || '').trim();
  if (decision !== 'Approved' && decision !== 'Rejected') throw new AppError('Status must be Approved or Rejected');

  return withSheetLock(OL_SHEET, async () => {
    const { rows } = await getSheetData(OL_SHEET);
    const rn = _resolveOlRow(rows, containerNo, knownRow);
    if (rn === -1) throw new AppError(`Not found: ${containerNo}`);
    const row = rows[rn - 2] || [];
    if (safeStr(row[OL_FINAL_CONFIRMATION_STATUS_COL]).trim() !== '') return 'ALREADY_PROCESSED';
    if (decision === 'Approved') _assertFinalConfirmationInvoicesReady(row);

    /* The real moment of the decision, from the Fast path — same reasoning
       as Stage 4A just above: without it the sheet is stamped at replay
       time while the Mongo mirror holds the true moment. */
    const decidedAt = _resolveStampAt(decidedAtIso);
    const stamp = dmyTime(decidedAt);
    const finalStatus = decision === 'Rejected' ? 'Sent Back' : 'Confirmed';
    const finalRemark = safeStr(remarks).trim() || (decision === 'Rejected' ? 'Sent back for correction.' : '');
    const cellUpdates = [
      { range: `'${OL_SHEET}'!${colLetter(OL_FINAL_CONFIRMATION_TIMESTAMP_COL)}${rn}`, values: [[stamp]] },
      { range: `'${OL_SHEET}'!${colLetter(OL_FINAL_CONFIRMATION_USER_COL)}${rn}`, values: [[userEmail || '']] },
      { range: `'${OL_SHEET}'!${colLetter(OL_FINAL_CONFIRMATION_STATUS_COL)}${rn}`, values: [[finalStatus]] },
      { range: `'${OL_SHEET}'!${colLetter(OL_FINAL_CONFIRMATION_REMARK_COL)}${rn}`, values: [[finalRemark]] }
    ];
    if (decision === 'Rejected') {
      // Reopen Stage 4A — Akash reviews/corrects again before this reaches Final Confirmation a second time.
      cellUpdates.push({ range: `'${OL_SHEET}'!${colLetter(OL_INSPECTION_APPROVAL_STATUS_COL)}${rn}`, values: [['']] });
    }
    await batchUpdateValues(cellUpdates);

    const mirrorPatch = {
      [`row.${OL_FINAL_CONFIRMATION_TIMESTAMP_COL}`]: stamp,
      [`row.${OL_FINAL_CONFIRMATION_USER_COL}`]: userEmail || '',
      [`row.${OL_FINAL_CONFIRMATION_STATUS_COL}`]: finalStatus,
      [`row.${OL_FINAL_CONFIRMATION_REMARK_COL}`]: finalRemark
    };
    if (decision === 'Rejected') mirrorPatch[`row.${OL_INSPECTION_APPROVAL_STATUS_COL}`] = '';
    await getCollection(OL_SHEET).updateOne({ key: `row_${rn - 2}` }, { $set: { ...mirrorPatch, updatedAt: new Date() } }).catch((e) => {
      console.error('[OL-4.5] mirror patch failed (reconcile will correct):', e?.message || e);
    });
    cacheRemove(`mongo_raw_v1:${OL_SHEET}`);

    /* Rejected here sends the record back to Stage 4A for a fresh review,
       so it is a send-back and gets its own dated entry. Stage 4.5's own
       timestamp column holds the latest decision only, and Stage 4A
       re-approving blanks this whole quad (see the clear block in
       saveOffLeaseInspectionApprovalAction) — the history copy is the one
       that survives that. */
    if (decision === 'Rejected') {
      await _logOffLeaseSendBack({
        row, containerNo,
        fromStage: OL_CAPTION_FINAL_CONFIRMATION,
        toStage: OL_CAPTION_INSPECTION_APPROVAL,
        reason: 'Final Confirmation Rejected',
        remarks: finalRemark, by: userEmail, at: decidedAt
      });
    }

    return 'OK';
  });
}

/** Mongo-first fast path for Stage 4.5 — same trade-off as every other Fast
 *  path in this file. */
export async function saveOffLeaseFinalConfirmationActionFast(containerNo, status, userEmail, remarks, knownRow) {
  if (isCentral()) return saveOffLeaseFinalConfirmationAction(containerNo, status, userEmail, remarks, knownRow);
  await checkActionPermission('offleasefinalconfirmation', userEmail);
  const decision = String(status || '').trim();
  if (decision !== 'Approved' && decision !== 'Rejected') throw new AppError('Status must be Approved or Rejected');

  const docs = await getMongoRowsWithKeys(OL_SHEET);
  const found = _resolveOlMongoDoc(docs, containerNo, knownRow);
  if (!found) throw new AppError(`Not found: ${containerNo}`);
  if (safeStr(found.row[OL_FINAL_CONFIRMATION_STATUS_COL]).trim() !== '') return 'ALREADY_PROCESSED';
  if (decision === 'Approved') _assertFinalConfirmationInvoicesReady(found.row);

  // The real moment of the decision — passed to the replay below.
  const decidedAt = new Date();
  const stamp = dmyTime(decidedAt);
  const finalStatus = decision === 'Rejected' ? 'Sent Back' : 'Confirmed';
  const finalRemark = safeStr(remarks).trim() || (decision === 'Rejected' ? 'Sent back for correction.' : '');
  const patch = {
    [`row.${OL_FINAL_CONFIRMATION_TIMESTAMP_COL}`]: stamp,
    [`row.${OL_FINAL_CONFIRMATION_USER_COL}`]: userEmail || '',
    [`row.${OL_FINAL_CONFIRMATION_STATUS_COL}`]: finalStatus,
    [`row.${OL_FINAL_CONFIRMATION_REMARK_COL}`]: finalRemark
  };
  if (decision === 'Rejected') patch[`row.${OL_INSPECTION_APPROVAL_STATUS_COL}`] = '';

  await getCollection(OL_SHEET).updateOne({ key: found.key }, { $set: { ...patch, updatedAt: new Date() } });
  const resolvedRow = knownRow ?? (parseInt(found.key.replace('row_', ''), 10) + 2);
  await enqueueSheetReplay('offlease.saveOffLeaseFinalConfirmationAction', [containerNo, status, userEmail, remarks, resolvedRow, decidedAt.toISOString()], { actor: userEmail });
  return 'OK';
}

/** Stage 4.5's table save — explicit request 2026-12-04. Separate from
 *  saveOffLeaseFinalConfirmationAction(Fast) above on purpose: the team
 *  member fills this table in progressively (talking to the client over
 *  several calls/emails isn't one atomic action) and only hits Confirm/
 *  Send Back once it's done — so this has no decision/ALREADY_PROCESSED
 *  gate of its own and can be saved any number of times while the row sits
 *  in "Final Confirmation". */
export async function saveOffLeaseFinalConfirmationTable(containerNo, table, userEmail, knownRow) {
  await _checkFinalConfirmationTablePermission(userEmail);

  return withSheetLock(OL_SHEET, async () => {
    const { rows } = await getSheetData(OL_SHEET);
    const rn = _resolveOlRow(rows, containerNo, knownRow);
    if (rn === -1) throw new AppError(`Not found: ${containerNo}`);
    const prevRow = rows[rn - 2] || [];
    let prevTable = [];
    try { prevTable = JSON.parse(safeStr(prevRow[OL_FINAL_CONFIRMATION_TABLE_COL]) || '[]'); } catch (e) { prevTable = []; }
    const stamped = _fcStampTicks(prevTable, table, userEmail);
    const tableJson = JSON.stringify(stamped);

    await batchUpdateValues([
      { range: `'${OL_SHEET}'!${colLetter(OL_FINAL_CONFIRMATION_TABLE_COL)}${rn}`, values: [[tableJson]] }
    ]);
    if (!isOutboxReplay()) { _notifyAccountsInvoiceTicked(prevRow, containerNo, rn, prevTable, stamped, userEmail); _notifyCrmPiUploaded(prevRow, containerNo, prevTable, stamped); }
    /* An outbox replay only brings the SHEET up to date: Mongo already holds the
       newer truth (the mail result and the history are appended to it while the
       replay waits in the queue), and re-writing the older table over it is what
       left the page stuck on "Sending…". */
    if (!isOutboxReplay()) {
      await getCollection(OL_SHEET).updateOne({ key: `row_${rn - 2}` }, { $set: { [`row.${OL_FINAL_CONFIRMATION_TABLE_COL}`]: tableJson, updatedAt: new Date() } }).catch((e) => {
        console.error('[OL-4.5-TABLE] mirror patch failed (reconcile will correct):', e?.message || e);
      });
    }
    cacheRemove(`mongo_raw_v1:${OL_SHEET}`);

    return 'OK';
  });
}

/** Mongo-first fast path for the Stage 4.5 table — same trade-off as every
 *  other Fast path in this file. */
export async function saveOffLeaseFinalConfirmationTableFast(containerNo, table, userEmail, knownRow) {
  if (isCentral()) return saveOffLeaseFinalConfirmationTable(containerNo, table, userEmail, knownRow);
  await _checkFinalConfirmationTablePermission(userEmail);

  const docs = await getMongoRowsWithKeys(OL_SHEET);
  const found = _resolveOlMongoDoc(docs, containerNo, knownRow);
  if (!found) throw new AppError(`Not found: ${containerNo}`);

  let prevTable = [];
  try { prevTable = JSON.parse(safeStr(found.row[OL_FINAL_CONFIRMATION_TABLE_COL]) || '[]'); } catch (e) { prevTable = []; }
  const stamped = _fcStampTicks(prevTable, table, userEmail);
  const tableJson = JSON.stringify(stamped);
  await getCollection(OL_SHEET).updateOne({ key: found.key }, { $set: { [`row.${OL_FINAL_CONFIRMATION_TABLE_COL}`]: tableJson, updatedAt: new Date() } });
  const resolvedRow = knownRow ?? (parseInt(found.key.replace('row_', ''), 10) + 2);
  /* Mailed here (the user's own save), never from the outbox replay above —
     the replay re-runs the central function, which would mail a second time. */
  _notifyAccountsInvoiceTicked(found.row, containerNo, resolvedRow, prevTable, stamped, userEmail);
  _notifyCrmPiUploaded(found.row, containerNo, prevTable, stamped);
  await enqueueSheetReplay('offlease.saveOffLeaseFinalConfirmationTable', [containerNo, stamped, userEmail, resolvedRow], { actor: userEmail });
  return 'OK';
}

/** "Damage Estimate Report" — explicit request 2026-12-02 ("estimate jo bhi
 *  container ka hai client name container location type and total estimate
 *  kon konse damge hai filed with image"): every container whose Inspection
 *  Checklist is Completed AND has at least one recorded damage (a fault
 *  status OR a non-zero estimate on any point — a clean "all Good" checklist
 *  is left out entirely, same as the ask only wants containers that
 *  actually have damage), with Client Name/Container/Location/Size/Type,
 *  the total estimate (sum across every damaged point), and the damaged
 *  points themselves (item, status, estimate, photo URL) so the report can
 *  show the actual damage photo inline. Covers every container on file, not
 *  just ones currently pending anywhere — a full historical report. */
function _numEstimate(v) {
  const n = Number(String(fmtNumCell(v) || '').replace(/,/g, ''));
  return Number.isFinite(n) ? n : 0;
}

export async function getOffLeaseDamageEstimateReport(user) {
  await _ensureOffLeaseSheet();
  const { rows } = await getSheetDataFromMongo(OL_SHEET);
  const gate = await _offLeaseAccessGate(user);
  const inspInfo = OL_STAGE_INFO[OL_INSPECTION_INTERNAL];

  const out = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row[0] || String(row[0]).trim() === '') continue;
    if (gate && !gate(safeStr(row[5]))) continue;

    const inspStatus = safeStr(row[inspInfo.statusCol]).trim().toLowerCase();
    if (inspStatus !== 'completed') continue;

    const items = [];
    let total = 0;
    for (const [points, section] of [[OL_INSPECTION_POINTS, 'Inspection'], [OL_MACHINE_POINTS, 'Machine Check']]) {
      for (const p of points) {
        const status = safeStr(row[p.status]).trim();
        const estimate = _numEstimate(row[p.estimate]);
        if (!_olIsFaultStatus(status) && estimate <= 0) continue; // no damage on this point — skip
        items.push({ section, item: p.item, status, estimate, photo: safeStr(row[p.photo]).trim() });
        total += estimate;
      }
    }
    /* Technician Cost — explicit follow-up 2026-12-02 ("yah table mai
       techinicl cost bhi add hai kya"), same gap/fix as
       _seedInspectionApprovalItems' own identical addition just above (see
       its doc comment for the full "counts on its own" reasoning this
       mirrors from _olInspectionEstimateTotal). */
    const techHours = Number(safeStr(row[OL_TECHNICIAN_HOURS_COL]).trim());
    const techCost = Number(safeStr(row[OL_TECHNICIAN_COST_COL]).trim().replace(/,/g, ''));
    if ((Number.isFinite(techHours) && techHours > 0) || (Number.isFinite(techCost) && techCost > 0)) {
      const costVal = Number.isFinite(techCost) ? techCost : 0;
      items.push({
        section: 'Labour',
        item: `Technician (${fmtNumCell(row[OL_TECHNICIAN_HOURS_COL])} hr @ ₹${OL_TECHNICIAN_RATE_PER_HOUR}/hr)`,
        status: '',
        estimate: costVal,
        photo: ''
      });
      total += costVal;
    }
    if (!items.length) continue; // nothing damaged on this container at all — leave it out of the report

    out.push({
      container: safeStr(row[0]),
      leaseId: safeStr(row[1]),
      clientName: safeStr(row[5]),
      location: safeStr(row[6]),
      size: safeStr(row[2]),
      type: safeStr(row[3]),
      totalEstimate: total,
      items,
      _rowNum: i + 2
    });
  }

  out.sort((a, b) => b.totalEstimate - a.totalEstimate);
  return { data: out, count: out.length, grandTotal: out.reduce((s, r) => s + r.totalEstimate, 0) };
}

/* REMOVED 2026-09-18 (explicit request): getOffLeaseStage11InvoiceData and
   saveOffLeaseStage1Invoice — the "Stage 1.1 (Invoice)" feature (Invoice No/
   Amount/Upload/Date/Remarks, "+ Add Invoice") is dropped entirely. It was
   never the intended design; the real gap it was meant to fill turned out to
   be a new internal Stage 10 ("LR & Return Transportation"), which itself
   was REMOVED 2026-09-22 (explicit request) 4 days later — Invoice gone for
   good this time, not moved anywhere else. */

export async function saveOffLeaseApprovalAction(containerNo, status, userEmail, remarks = '', knownRow) {
  await checkActionPermission('offleaseapproval', userEmail);

  return withSheetLock(OL_SHEET, async () => {
    if (!containerNo || String(containerNo).trim() === '') throw new AppError('Container number is required');
    await _ensureOffLeaseSheet();
    const { headers, rows } = await getSheetData(OL_SHEET);
    const rn = _resolveOlRow(rows, containerNo, knownRow);
    if (rn === -1) throw new AppError(`Not found: ${containerNo}`);

    const statusCol = _findOlColumnMulti(headers, ['intimation approval status', 'intimation appt status', 'approval status']);
    const timestampCol = _findOlColumnMulti(headers, ['intimation approval timestamp', 'intimation appt timestamp']);
    const userCol = _findOlColumnMulti(headers, ['intimation approval user', 'intimation appt user']);
    const remarkCol = _findOlColumnMulti(headers, ['intimation approval remark', 'intimation appt remark', 'approval remark']);

    if (statusCol < 0 || timestampCol < 0 || userCol < 0) {
      console.error(`[OL-APPROVAL] ERROR: statusCol=${statusCol} timestampCol=${timestampCol} userCol=${userCol}`);
      throw new AppError('Approval columns not found in sheet. Please check headers.');
    }

    const row = rows[rn - 2] || [];
    const curStatus = row[statusCol];
    if (curStatus && String(curStatus).trim().toLowerCase() !== '') return 'ALREADY_PROCESSED';

    const updates = [
      { range: `'${OL_SHEET}'!${colLetter(statusCol)}${rn}`, values: [[status || '']] },
      { range: `'${OL_SHEET}'!${colLetter(timestampCol)}${rn}`, values: [[dmyTime(new Date())]] },
      { range: `'${OL_SHEET}'!${colLetter(userCol)}${rn}`, values: [[userEmail || '']] }
    ];
    /* User-supplied remarks (RejectModal, same shape as Hold's) — Rejected
       falls back to an auto-generated sentence when none was given (e.g. the
       bulk-reject path, which has no per-row prompt); Approved (CHANGED
       2026-09-23, explicit request: Approve now goes through the same
       remarks-first modal) only writes a remark when one was actually
       entered — an approval needs no default explanation the way a
       rejection does. */
    if (remarkCol >= 0) {
      const isRejected = status && status.toLowerCase() === 'rejected';
      const rmk = safeStr(remarks).trim();
      if (isRejected) {
        updates.push({ range: `'${OL_SHEET}'!${colLetter(remarkCol)}${rn}`, values: [[rmk || `Rejected on ${fmtDMYHM(new Date())} by ${userEmail || 'unknown'}`]] });
      } else if (rmk) {
        updates.push({ range: `'${OL_SHEET}'!${colLetter(remarkCol)}${rn}`, values: [[rmk]] });
      }
    }
    await batchUpdateValues(updates);
    console.log(`[OL-APPROVAL] Saved: rn=${rn} status=${status} user=${userEmail}`);

    /* INSTANT SYNC — update only this container in Master the moment approve/reject happens */
    try {
      const syncRes = await _syncOffLeaseRowToMaster(rn, status);
      console.log(`[OL-APPROVAL] instant sync result: ${syncRes}`);
    } catch (e) {
      console.error('[OL-APPROVAL] instant sync FAIL:', e?.message || e);
    }

    return 'OK';
  });
}

/**
 * Mongo-first fast path for saveOffLeaseApprovalAction — same design as
 * saveOffLeaseStageFast above. Deliberately does NOT perform the Master
 * workbook sync (_syncOffLeaseRowToMaster) — that's a second live-Sheets
 * side effect on top of OL_SHEET itself, left entirely to the background
 * replay of the original function, which still runs it for real within one
 * outbox poll interval.
 */
export async function saveOffLeaseApprovalActionFast(containerNo, status, userEmail, remarks = '', knownRow) {
  // DATA_SOURCE=central: no mirror/outbox split — run the authoritative write directly.
  if (isCentral()) return saveOffLeaseApprovalAction(containerNo, status, userEmail, remarks, knownRow);
  await checkActionPermission('offleaseapproval', userEmail);

  if (!containerNo || String(containerNo).trim() === '') throw new AppError('Container number is required');

  const { headers } = await getSheetDataFromMongo(OL_SHEET);
  const docs = await getMongoRowsWithKeys(OL_SHEET);
  const found = _resolveOlMongoDoc(docs, containerNo, knownRow);
  if (!found) throw new AppError(`Not found: ${containerNo}`);

  const statusCol = _findOlColumnMulti(headers, ['intimation approval status', 'intimation appt status', 'approval status']);
  const timestampCol = _findOlColumnMulti(headers, ['intimation approval timestamp', 'intimation appt timestamp']);
  const userCol = _findOlColumnMulti(headers, ['intimation approval user', 'intimation appt user']);
  const remarkCol = _findOlColumnMulti(headers, ['intimation approval remark', 'intimation appt remark', 'approval remark']);

  if (statusCol < 0 || timestampCol < 0 || userCol < 0) {
    throw new AppError('Approval columns not found in sheet. Please check headers.');
  }

  const curStatus = found.row[statusCol];
  if (curStatus && String(curStatus).trim().toLowerCase() !== '') return 'ALREADY_PROCESSED';

  const patch = {
    [`row.${statusCol}`]: status || '',
    [`row.${timestampCol}`]: dmyTime(new Date()),
    [`row.${userCol}`]: userEmail || ''
  };
  // Same Approved-can-also-carry-a-remark change as saveOffLeaseApprovalAction
  // above — see that function's own doc comment.
  if (remarkCol >= 0) {
    const isRejected = status && status.toLowerCase() === 'rejected';
    const rmk = safeStr(remarks).trim();
    if (isRejected) {
      patch[`row.${remarkCol}`] = rmk || `Rejected on ${fmtDMYHM(new Date())} by ${userEmail || 'unknown'}`;
    } else if (rmk) {
      patch[`row.${remarkCol}`] = rmk;
    }
  }
  await getCollection(OL_SHEET).updateOne({ key: found.key }, { $set: { ...patch, updatedAt: new Date() } });
  const resolvedRow = knownRow ?? (parseInt(found.key.replace('row_', ''), 10) + 2);
  await enqueueSheetReplay('offlease.saveOffLeaseApprovalAction', [containerNo, status, userEmail, remarks, resolvedRow], { actor: userEmail });

  return 'OK';
}

/**
 * Stage 1A's "Client to Client" decision — a 4th outcome alongside Approve/
 * Send Back/Reject, explicit request 2026-09-23: the container is going
 * straight to a different client instead of physically returning, so there
 * is nothing left for Stage 2 onward to do. Deliberately writes "Client to
 * Client" into the Approval Status column, NOT "Approved" — the
 * intimation-approval gate every later stage checks in getOffLeaseData
 * requires that column to read exactly "approved" (case-insensitive) before
 * releasing a row into its queue, so this value keeps the record out of
 * Stage 2+ entirely ("stage aage nahi badega"), while still updating the
 * Master workbook to Off-Lease via _syncOffLeaseRowToMaster, same as a real
 * Approve — the container HAS genuinely gone off-lease. The record stays
 * visible on Stage 1A afterward via getOffLeaseApprovalData's
 * filter='clientToClient' view ("par stage samee stage pe hi dikhega"),
 * not lost by falling out of Pending Approval.
 *
 * Live-only (no separate Fast/Mongo-first path) — this is a much
 * lower-frequency decision than Approve/Reject, so the small extra latency
 * of a live Sheets read here isn't worth a second code path to keep in sync.
 */
export async function saveOffLeaseApprovalClientToClient(containerNo, clientName, remarks, userEmail, knownRow) {
  await checkActionPermission('offleaseapproval', userEmail);
  const name = safeStr(clientName).trim();
  if (!name) throw new AppError('Client Name is required');

  return withSheetLock(OL_SHEET, async () => {
    if (!containerNo || String(containerNo).trim() === '') throw new AppError('Container number is required');
    await _ensureOffLeaseSheet();
    const { headers, rows } = await getSheetData(OL_SHEET);
    const rn = _resolveOlRow(rows, containerNo, knownRow);
    if (rn === -1) throw new AppError(`Not found: ${containerNo}`);

    const statusCol = _findOlColumnMulti(headers, ['intimation approval status', 'intimation appt status', 'approval status']);
    const timestampCol = _findOlColumnMulti(headers, ['intimation approval timestamp', 'intimation appt timestamp']);
    const userCol = _findOlColumnMulti(headers, ['intimation approval user', 'intimation appt user']);
    const remarkCol = _findOlColumnMulti(headers, ['intimation approval remark', 'intimation appt remark', 'approval remark']);

    if (statusCol < 0 || timestampCol < 0 || userCol < 0) {
      console.error(`[OL-APPROVAL] ERROR: statusCol=${statusCol} timestampCol=${timestampCol} userCol=${userCol}`);
      throw new AppError('Approval columns not found in sheet. Please check headers.');
    }

    const row = rows[rn - 2] || [];
    const curStatus = row[statusCol];
    if (curStatus && String(curStatus).trim() !== '') return 'ALREADY_PROCESSED';

    const updates = [
      { range: `'${OL_SHEET}'!${colLetter(statusCol)}${rn}`, values: [['Client to Client']] },
      { range: `'${OL_SHEET}'!${colLetter(timestampCol)}${rn}`, values: [[dmyTime(new Date())]] },
      { range: `'${OL_SHEET}'!${colLetter(userCol)}${rn}`, values: [[userEmail || '']] },
      { range: `'${OL_SHEET}'!${colLetter(OL_CLIENT_TO_CLIENT_NAME_COL)}${rn}`, values: [[name]] }
    ];
    const rmk = safeStr(remarks).trim();
    if (rmk && remarkCol >= 0) updates.push({ range: `'${OL_SHEET}'!${colLetter(remarkCol)}${rn}`, values: [[rmk]] });
    await batchUpdateValues(updates);
    console.log(`[OL-APPROVAL] Client to Client: rn=${rn} newClient=${name} user=${userEmail}`);

    /* Mirror into Mongo immediately — this is a live-only write (no Fast/
       Mongo-first path), so without this the record would keep showing as
       "Pending" for up to 5 minutes (the reconcile cadence) despite already
       being decided on the real sheet. Best-effort: reconcile is still the
       source of truth. */
    try {
      const patch = {
        [`row.${statusCol}`]: 'Client to Client',
        [`row.${OL_CLIENT_TO_CLIENT_NAME_COL}`]: name
      };
      if (rmk && remarkCol >= 0) patch[`row.${remarkCol}`] = rmk;
      await getCollection(OL_SHEET).updateOne({ key: `row_${rn - 2}` }, { $set: { ...patch, updatedAt: new Date() } });
    } catch (e) {
      console.error('[OL-APPROVAL] Client to Client mirror patch failed (reconcile will correct):', e?.message || e);
    }

    try {
      const syncRes = await _syncOffLeaseRowToMaster(rn, 'Client to Client');
      console.log(`[OL-APPROVAL] Client to Client instant sync result: ${syncRes}`);
    } catch (e) {
      console.error('[OL-APPROVAL] Client to Client instant sync FAIL:', e?.message || e);
    }

    return 'OK';
  });
}

/** Mongo-first twin of saveOffLeaseApprovalClientToClient — patches the
 * mirror instantly and queues the real sheet write, so a live Sheets quota
 * hiccup never aborts this form submission. */
export async function saveOffLeaseApprovalClientToClientFast(containerNo, clientName, remarks, userEmail, knownRow) {
  await checkActionPermission('offleaseapproval', userEmail);
  const name = safeStr(clientName).trim();
  if (!name) throw new AppError('Client Name is required');
  if (!containerNo || String(containerNo).trim() === '') throw new AppError('Container number is required');

  const { headers } = await getSheetDataFromMongo(OL_SHEET);
  const docs = await getMongoRowsWithKeys(OL_SHEET);
  const found = _resolveOlMongoDoc(docs, containerNo, knownRow);
  if (!found) throw new AppError(`Not found: ${containerNo}`);

  const statusCol = _findOlColumnMulti(headers, ['intimation approval status', 'intimation appt status', 'approval status']);
  const timestampCol = _findOlColumnMulti(headers, ['intimation approval timestamp', 'intimation appt timestamp']);
  const userCol = _findOlColumnMulti(headers, ['intimation approval user', 'intimation appt user']);
  const remarkCol = _findOlColumnMulti(headers, ['intimation approval remark', 'intimation appt remark', 'approval remark']);

  if (statusCol < 0 || timestampCol < 0 || userCol < 0) {
    console.error(`[OL-APPROVAL] ERROR: statusCol=${statusCol} timestampCol=${timestampCol} userCol=${userCol}`);
    throw new AppError('Approval columns not found in sheet. Please check headers.');
  }

  const curStatus = found.row[statusCol];
  if (curStatus && String(curStatus).trim() !== '') return 'ALREADY_PROCESSED';

  const rmk = safeStr(remarks).trim();
  const patch = {
    [`row.${statusCol}`]: 'Client to Client',
    [`row.${timestampCol}`]: dmyTime(new Date()),
    [`row.${userCol}`]: userEmail || '',
    [`row.${OL_CLIENT_TO_CLIENT_NAME_COL}`]: name
  };
  if (rmk && remarkCol >= 0) patch[`row.${remarkCol}`] = rmk;

  await getCollection(OL_SHEET).updateOne({ key: found.key }, { $set: { ...patch, updatedAt: new Date() } });
  const resolvedRow = knownRow ?? (parseInt(found.key.replace('row_', ''), 10) + 2);
  await enqueueSheetReplay('offlease.saveOffLeaseApprovalClientToClient', [containerNo, clientName, remarks, userEmail, resolvedRow], { actor: userEmail });
  console.log(`[OL-APPROVAL] Client to Client (fast): rn=${resolvedRow} newClient=${name} user=${userEmail}`);

  try {
    const syncRes = await _syncOffLeaseRowToMaster(resolvedRow, 'Client to Client');
    console.log(`[OL-APPROVAL] Client to Client instant sync result: ${syncRes}`);
  } catch (e) {
    console.error('[OL-APPROVAL] Client to Client instant sync FAIL:', e?.message || e);
  }

  return 'OK';
}

/**
 * Reverses a Rejected decision from Stage 1's own Reject tab: clears the
 * Intimation Approval Status/Timestamp/User/Remark columns AND Stage 1's
 * own status column — unlike Hold's Send Back (which only ever touches its
 * own bolt-on columns), this one deliberately also reopens Stage 1 itself,
 * not just the approval decision. A rejection means something about the
 * original intimation needs correcting, so sending it back to a blank
 * approval verdict but a still-"Completed" Stage 1 would only let it be
 * re-approved unchanged — the whole point of Send Back here is to let it be
 * revised and resubmitted. The underlying field VALUES are left exactly as
 * they were (only the status column clears), so reopening the Stage 1 form
 * shows what was there before, ready to edit rather than blank.
 *
 * Permission checked against Stage 1 ('offlease1'), same as Hold — the
 * destination is Stage 1's own pending queue, not the Approval desk.
 */
export async function saveOffLeaseSendRejectedToStage1(containerNo, userEmail, knownRow, sentBackAtIso = '') {
  await checkActionPermission('offlease1', userEmail);
  return withSheetLock(OL_SHEET, async () => {
    if (!containerNo || String(containerNo).trim() === '') throw new AppError('Container number is required');
    await _ensureOffLeaseSheet();
    const { headers, rows } = await getSheetData(OL_SHEET);
    const rn = _resolveOlRow(rows, containerNo, knownRow);
    if (rn === -1) throw new AppError(`Not found: ${containerNo}`);

    const statusCol = _findOlColumnMulti(headers, ['intimation approval status', 'intimation appt status', 'approval status']);
    const timestampCol = _findOlColumnMulti(headers, ['intimation approval timestamp', 'intimation appt timestamp']);
    const userCol = _findOlColumnMulti(headers, ['intimation approval user', 'intimation appt user']);
    const remarkCol = _findOlColumnMulti(headers, ['intimation approval remark', 'intimation appt remark', 'approval remark']);
    if (statusCol < 0) throw new AppError('Approval columns not found in sheet. Please check headers.');

    const row = rows[rn - 2] || [];
    if (String(row[statusCol]).trim().toLowerCase() !== 'rejected') {
      throw new AppError('This record is not rejected — nothing to send back.');
    }

    const stage1StatusCol = OL_STAGE_INFO[1].statusCol;
    const cols = [statusCol, timestampCol, userCol, remarkCol, stage1StatusCol].filter((c) => c >= 0);
    const cellUpdates = cols.map((c) => ({ range: `'${OL_SHEET}'!${colLetter(c)}${rn}`, values: [['']] }));
    await batchUpdateValues(cellUpdates);

    try {
      const patch = {};
      for (const c of cols) patch[`row.${c}`] = '';
      const r = await getCollection(OL_SHEET).updateOne({ key: `row_${rn - 2}` }, { $set: patch });
      if (!r.matchedCount) console.warn(`[OL-REJECT] mirror row_${rn - 2} not found for ${containerNo} — next reconcile will pick it up`);
    } catch (e) {
      console.error('[OL-REJECT] mirror update failed (reconcile will correct):', e?.message || e);
    }

    /* Dated history entry (explicit request 2026-12-30: "ab se send back ka
       bhi history rakho"). This path clears the whole approval quad, the
       rejection remark included, so without this row nothing would show that
       the record was ever rejected and sent back. */
    await _logOffLeaseSendBack({
      row, containerNo,
      fromStage: 'Stage 1A · Intimation Approval (Rejected)',
      toStage: stageCaption(1),
      reason: 'Rejected Send Back',
      remarks: remarkCol >= 0 ? safeStr(row[remarkCol]) : '', by: userEmail, at: sentBackAtIso
    });

    return 'OK';
  });
}

/** Mongo-first fast path — same trade-off as the other Fast paths in this file. */
export async function saveOffLeaseSendRejectedToStage1Fast(containerNo, userEmail, knownRow) {
  // DATA_SOURCE=central: no mirror/outbox split — run the authoritative write directly.
  if (isCentral()) return saveOffLeaseSendRejectedToStage1(containerNo, userEmail, knownRow);
  await checkActionPermission('offlease1', userEmail);
  if (!containerNo || String(containerNo).trim() === '') throw new AppError('Container number is required');

  const { headers } = await getSheetDataFromMongo(OL_SHEET);
  const docs = await getMongoRowsWithKeys(OL_SHEET);
  const found = _resolveOlMongoDoc(docs, containerNo, knownRow);
  if (!found) throw new AppError(`Not found: ${containerNo}`);

  const statusCol = _findOlColumnMulti(headers, ['intimation approval status', 'intimation appt status', 'approval status']);
  const timestampCol = _findOlColumnMulti(headers, ['intimation approval timestamp', 'intimation appt timestamp']);
  const userCol = _findOlColumnMulti(headers, ['intimation approval user', 'intimation appt user']);
  const remarkCol = _findOlColumnMulti(headers, ['intimation approval remark', 'intimation appt remark', 'approval remark']);
  if (statusCol < 0) throw new AppError('Approval columns not found in sheet. Please check headers.');

  if (String(found.row[statusCol]).trim().toLowerCase() !== 'rejected') {
    throw new AppError('This record is not rejected — nothing to send back.');
  }

  const stage1StatusCol = OL_STAGE_INFO[1].statusCol;
  const cols = [statusCol, timestampCol, userCol, remarkCol, stage1StatusCol].filter((c) => c >= 0);
  const patch = {};
  for (const c of cols) patch[`row.${c}`] = '';

  await getCollection(OL_SHEET).updateOne({ key: found.key }, { $set: { ...patch, updatedAt: new Date() } });
  const resolvedRow = knownRow ?? (parseInt(found.key.replace('row_', ''), 10) + 2);
  /* 4th arg = the moment of the click, so the history row keeps it even when
     the replay runs late. An older worker ignores the extra argument. */
  await enqueueSheetReplay('offlease.saveOffLeaseSendRejectedToStage1', [containerNo, userEmail, resolvedRow, new Date().toISOString()], { actor: userEmail });

  return 'OK';
}

/**
 * Rejecting Stage 1.2 (Approval) now CANCELS the off-lease request entirely,
 * rather than merely marking it Rejected (that older behaviour is still
 * available separately via saveOffLeaseSendRejectedToStage1, for anyone who
 * wants to revise and resubmit intimation instead — this function is a
 * different, more final action). Explicit request 2026-09-11: "click reject
 * then not show off-lease and show lease expiry."
 *
 * Effects, all in one sheet-locked pass:
 *  1. The Deployed sheet's Off-Lease stamp (Update/Status, cols V/W — the
 *     exact two cells addToOffLeaseTracking wrote) is reverted to blank, so
 *     the container is a normal active lease again and reappears in Lease
 *     Expiry's own pending list (that page explicitly excludes anything
 *     whose Status reads "Off-Lease").
 *  2. The ENTIRE Off-Lease Tracking row is cleared (not deleted — clearing
 *     avoids shifting every row below it, the same reasoning
 *     saveOffLeaseSendRejectedToStage1 already uses for its own narrower
 *     clear). Every off-lease queue/view (getOffLeaseData,
 *     getOffLeaseDashboardData, getOffLeaseContainerDetail, ...) starts its
 *     per-row loop with `if (!row[0] ...) continue`, so a blank Container No
 *     alone is enough to make the row invisible everywhere — clearing the
 *     rest of the row too is just not leaving stale data behind.
 *  3. Shivani is emailed the rejection (_sendOffLeaseRejectionEmail).
 *
 * Deliberately fully live (not the Mongo-first Fast pattern the rest of this
 * approval flow uses) — rejections are rare, and coordinating a
 * Deployed-sheet revert + a full-row clear + an email through the
 * outbox-replay mechanism (built for replaying ONE simple write) is not
 * worth the complexity for an action this infrequent.
 */
export async function saveOffLeaseRejectAndCancel(containerNo, userEmail, remarks = '', knownRow) {
  await checkActionPermission('offleaseapproval', userEmail);

  return withSheetLock(OL_SHEET, async () => {
    if (!containerNo || String(containerNo).trim() === '') throw new AppError('Container number is required');
    await _ensureOffLeaseSheet();
    const { rows } = await getSheetData(OL_SHEET);
    const rn = _resolveOlRow(rows, containerNo, knownRow);
    if (rn === -1) throw new AppError(`Not found: ${containerNo}`);

    const row = rows[rn - 2] || [];
    const clientName = safeStr(row[5]);

    // 1. Revert the Deployed sheet's Off-Lease stamp — re-resolved by
    // container + this row's own client (same disambiguation
    // _lookupDeployedForOffLease already does elsewhere for a reused
    // container number), not container alone.
    try {
      const { found: deployedRow, targetRow: deployedTargetRow } = await _lookupDeployedForOffLease(containerNo, undefined, undefined, clientName);
      if (deployedRow) {
        await _ensureDeployedEmailIdHeader();
        await batchUpdateValues([
          { range: `'${SHEETS.DEPLOYED}'!V${deployedTargetRow}`, values: [['']] },
          { range: `'${SHEETS.DEPLOYED}'!W${deployedTargetRow}`, values: [['']] },
          { range: `'${SHEETS.DEPLOYED}'!${colLetter(DEPLOYED_EMAIL_ID_COL)}${deployedTargetRow}`, values: [['']] }
        ]);
        try {
          await getCollection(SHEETS.DEPLOYED).updateOne({ key: `row_${deployedTargetRow - 2}` }, { $set: { 'row.21': '', 'row.22': '', [`row.${DEPLOYED_EMAIL_ID_COL}`]: '' } });
        } catch (e) { console.error('[OL-REJECT-CANCEL] Deployed mirror patch failed (reconcile will correct):', e?.message || e); }
      } else {
        console.error(`[OL-REJECT-CANCEL] Could not find a matching Deployed row for ${containerNo} / ${clientName} — Off-Lease Tracking row still cleared, but Lease Expiry may not show it again until this is fixed by hand.`);
      }
    } catch (e) {
      console.error('[OL-REJECT-CANCEL] Deployed revert failed:', e?.message || e);
    }

    // 2. Send the rejection notice BEFORE clearing the row — needs the
    // row's own data (client name, location, ...).
    try {
      await _sendOffLeaseRejectionEmail(row, remarks, userEmail);
    } catch (e) {
      console.error('[OL-REJECT-EMAIL]', e?.message || e);
    }

    // 3. Clear the whole Off-Lease Tracking row.
    const width = Math.max(OL_HEADERS.length, row.length);
    const blankRow = new Array(width).fill('');
    await updateRange(OL_SHEET, `A${rn}:${colLetter(width - 1)}${rn}`, [blankRow]);
    try {
      await getCollection(OL_SHEET).updateOne({ key: `row_${rn - 2}` }, { $set: { row: blankRow, updatedAt: new Date() } });
    } catch (e) {
      console.error('[OL-REJECT-CANCEL] Off-Lease Tracking mirror clear failed (reconcile will correct):', e?.message || e);
    }

    return 'OK';
  });
}

/**
 * "Send Back" from the Stage 1.2 (Approval) desk — a softer alternative to
 * Reject: unlike saveOffLeaseRejectAndCancel, this does NOT cancel the
 * off-lease request or touch the Deployed sheet at all. It just reopens
 * Stage 1 for editing (clearing Stage 1's own status column) and carries the
 * reviewer's remarks onto Stage 1's own Remark field (col_14), so whoever
 * reopens Stage 1 sees exactly what needs fixing before resubmitting.
 * Explicit request 2026-09-11: "add the send back option stage 1.2, send
 * back and remarks, the stage 1 move then edit access."
 *
 * Distinct from the older saveOffLeaseSendRejectedToStage1: that one only
 * ever fires AFTER a row has already been marked Rejected (from Stage 1's
 * own Reject sub-tab) — this one is a direct, one-step action right from the
 * Approval queue, and never marks anything Rejected at all.
 */
export async function saveOffLeaseSendBackFromApproval(containerNo, userEmail, remarks = '', knownRow, sentBackAtIso = '') {
  await checkActionPermission('offleaseapproval', userEmail);

  return withSheetLock(OL_SHEET, async () => {
    if (!containerNo || String(containerNo).trim() === '') throw new AppError('Container number is required');
    await _ensureOffLeaseSheet();
    const { headers, rows } = await getSheetData(OL_SHEET);
    const rn = _resolveOlRow(rows, containerNo, knownRow);
    if (rn === -1) throw new AppError(`Not found: ${containerNo}`);

    const stage1StatusCol = OL_STAGE_INFO[1].statusCol;
    const row = rows[rn - 2] || [];
    const curStatus = row[stage1StatusCol];
    if (!curStatus || String(curStatus).trim() === '') {
      throw new AppError('Stage 1 is not completed yet — nothing pending approval to send back.');
    }

    /* The moment the user actually clicked Send Back, not the moment this
       function runs — on the ordinary path it runs from the outbox replay,
       which during a Sheets quota outage can be hours later. Without this,
       the Intimation Approval Timestamp written below (and the one already
       in the Mongo mirror) record two DIFFERENT times for one send-back.
       Falls back to now when a caller does not supply it, which is what
       every pre-2026-12-14 queued entry will do. */
    const sentBackAt = _resolveStampAt(sentBackAtIso);
    const rmk = safeStr(remarks).trim() || `Sent back to Stage 1 on ${fmtDMYHM(sentBackAt)} by ${userEmail || 'unknown'}`;
    const cellUpdates = [
      { range: `'${OL_SHEET}'!${colLetter(stage1StatusCol)}${rn}`, values: [['']] },
      { range: `'${OL_SHEET}'!${colLetter(14)}${rn}`, values: [[rmk]] }
    ];
    const mirrorPatch = { [`row.${stage1StatusCol}`]: '', 'row.14': rmk };

    /* Mark it on the Intimation Approval columns too — explicit request
       2026-10-01 ("show the send-back remark and clearly indicate that the
       request was sent back from Stage 1A"), reusing the SAME real sheet
       columns the Approve/Reject decision already writes (no new columns —
       see getOffLeaseStageDetail's Stage 1 doc comment for the read side).
       'Sent Back' is a new value alongside the existing Approved/Rejected,
       not a new column. Cleared back to blank the moment Stage 1 is
       resubmitted (see saveOffLeaseStage's stage-1 branch) so the banner
       disappears once addressed and Pushpa's queue can decide on it again —
       the "ALREADY_PROCESSED" guard in saveOffLeaseApprovalAction(Fast)
       depends on this column going back to blank, same as it would after a
       brand-new, never-yet-decided Stage 1 submission. */
    const apStatusCol = _findOlColumnMulti(headers, ['intimation approval status', 'intimation appt status', 'approval status']);
    const apTimestampCol = _findOlColumnMulti(headers, ['intimation approval timestamp', 'intimation appt timestamp']);
    const apUserCol = _findOlColumnMulti(headers, ['intimation approval user', 'intimation appt user']);
    const apRemarkCol = _findOlColumnMulti(headers, ['intimation approval remark', 'intimation appt remark', 'approval remark']);
    const apStamp = dmyTime(sentBackAt);
    if (apStatusCol >= 0) { cellUpdates.push({ range: `'${OL_SHEET}'!${colLetter(apStatusCol)}${rn}`, values: [['Sent Back']] }); mirrorPatch[`row.${apStatusCol}`] = 'Sent Back'; }
    if (apTimestampCol >= 0) { cellUpdates.push({ range: `'${OL_SHEET}'!${colLetter(apTimestampCol)}${rn}`, values: [[apStamp]] }); mirrorPatch[`row.${apTimestampCol}`] = apStamp; }
    if (apUserCol >= 0) { cellUpdates.push({ range: `'${OL_SHEET}'!${colLetter(apUserCol)}${rn}`, values: [[userEmail || '']] }); mirrorPatch[`row.${apUserCol}`] = userEmail || ''; }
    if (apRemarkCol >= 0) { cellUpdates.push({ range: `'${OL_SHEET}'!${colLetter(apRemarkCol)}${rn}`, values: [[rmk]] }); mirrorPatch[`row.${apRemarkCol}`] = rmk; }

    await batchUpdateValues(cellUpdates);

    try {
      await getCollection(OL_SHEET).updateOne(
        { key: `row_${rn - 2}` },
        { $set: { ...mirrorPatch, updatedAt: new Date() } }
      );
    } catch (e) {
      console.error('[OL-SEND-BACK] mirror patch failed (reconcile will correct):', e?.message || e);
    }

    /* Dated history entry — see _logOffLeaseSendBack. The approval columns
       above DO hold a timestamp, but only the latest one: Pushpa deciding
       again after the resubmission overwrites it, and resubmitting Stage 1
       blanks the whole quad outright (see the clear block in
       saveOffLeaseStage). This is the copy that survives both. */
    await _logOffLeaseSendBack({
      row, containerNo,
      fromStage: 'Stage 1A · Intimation Approval',
      toStage: stageCaption(1),
      reason: 'Approval Send Back',
      remarks: rmk, by: userEmail, at: sentBackAt
    });

    return 'OK';
  });
}

/** Mongo-first fast path for Send Back from Approval — same trade-off as
 *  saveOffLeaseApprovalActionFast just above (whose header-column-resolution
 *  setup this mirrors line for line): this was the one Off-Lease approval-
 *  desk action still doing a synchronous live Sheets write, so it failed
 *  outright instead of queuing whenever the shared Sheets quota circuit
 *  breaker was already tripped. Writes the same columns
 *  saveOffLeaseSendBackFromApproval does, straight to the Mongo mirror, then
 *  queues the real function above to replay onto the live Sheet. */
export async function saveOffLeaseSendBackFromApprovalFast(containerNo, userEmail, remarks = '', knownRow) {
  await checkActionPermission('offleaseapproval', userEmail);
  if (!containerNo || String(containerNo).trim() === '') throw new AppError('Container number is required');

  const { headers } = await getSheetDataFromMongo(OL_SHEET);
  const docs = await getMongoRowsWithKeys(OL_SHEET);
  const found = _resolveOlMongoDoc(docs, containerNo, knownRow);
  if (!found) throw new AppError(`Not found: ${containerNo}`);

  const stage1StatusCol = OL_STAGE_INFO[1].statusCol;
  const curStatus = found.row[stage1StatusCol];
  if (!curStatus || String(curStatus).trim() === '') {
    throw new AppError('Stage 1 is not completed yet — nothing pending approval to send back.');
  }

  /* The real moment of the send-back, as the user experienced it — the
     replay queued below can run much later (see addMoveHistoryEntry's `at`). */
  const sentBackAt = new Date();
  const rmk = safeStr(remarks).trim() || `Sent back to Stage 1 on ${fmtDMYHM(sentBackAt)} by ${userEmail || 'unknown'}`;
  const patch = { [`row.${stage1StatusCol}`]: '', 'row.14': rmk };

  const apStatusCol = _findOlColumnMulti(headers, ['intimation approval status', 'intimation appt status', 'approval status']);
  const apTimestampCol = _findOlColumnMulti(headers, ['intimation approval timestamp', 'intimation appt timestamp']);
  const apUserCol = _findOlColumnMulti(headers, ['intimation approval user', 'intimation appt user']);
  const apRemarkCol = _findOlColumnMulti(headers, ['intimation approval remark', 'intimation appt remark', 'approval remark']);
  const apStamp = dmyTime(sentBackAt);
  if (apStatusCol >= 0) patch[`row.${apStatusCol}`] = 'Sent Back';
  if (apTimestampCol >= 0) patch[`row.${apTimestampCol}`] = apStamp;
  if (apUserCol >= 0) patch[`row.${apUserCol}`] = userEmail || '';
  if (apRemarkCol >= 0) patch[`row.${apRemarkCol}`] = rmk;

  await getCollection(OL_SHEET).updateOne({ key: found.key }, { $set: { ...patch, updatedAt: new Date() } });
  const resolvedRow = knownRow ?? (parseInt(found.key.replace('row_', ''), 10) + 2);
  /* sentBackAt travels with the replay so the sheet records the same
     instant the mirror just did — see the live function for why they used
     to differ. */
  await enqueueSheetReplay('offlease.saveOffLeaseSendBackFromApproval', [containerNo, userEmail, remarks, resolvedRow, sentBackAt.toISOString()], { actor: userEmail });

  return 'OK';
}

/**
 * "Send Back" from Stage 5 (Billing Reconciliation) to Stage 1 — same shape
 * and philosophy as saveOffLeaseSendBackFromApproval above (does not cancel
 * the off-lease request or touch the Deployed sheet), extended to also
 * reopen Stage 5 itself: by the time reconciliation is underway the
 * container has already passed Stage 1, so unlike the Approval-desk version
 * (nothing downstream exists yet at that point) a correction here needs BOTH
 * ends reset — Stage 1 for the actual fix, Stage 5 so the corrected data
 * re-enters the Billing queue for a fresh review rather than sitting
 * permanently "complete" against numbers that may no longer match. Explicit
 * request 2026-09-16: "add the send back button and remarks, move stage 1,
 * then stage 1 edit the data then submitted, then show stage 5."
 *
 * Only Stage 5's STATUS (col 44) is cleared — its own already-entered
 * figures (outstanding amount, billed-till date, etc., in
 * OL_STAGE5_EXTRA_COLS) are left exactly as they were, same as how the
 * approval version leaves Stage 1's timestamp/user stamps untouched.
 * Nothing is deleted, only unmarked as complete; whoever reopens Stage 5
 * after the Stage 1 fix sees the old figures pre-filled and corrects what
 * needs correcting.
 *
 * The send-back note is written to col_316 — Stage 5's own user-facing
 * "Remark" field (stageFields.js), the same box visible on the form itself
 * — not to columns 29-44's legacy auto-quad (that range predates
 * OL_STAGE5_EXTRA_COLS and Stage 5's real fields no longer read/write it;
 * see OL_STAGE5_EXTRA_COLS' own doc comment for why they moved). Using the
 * field that's actually rendered means the note is genuinely visible to
 * whoever reopens Stage 5, not buried in a column nothing displays.
 */
/**
 * REWORKED 2026-11-13 (explicit, repeated request across many different
 * records: "form nahi bhi fill kiya na tho bhi dikh na chahiye hai Send
 * Back to Stage 1" — the button, and this action, must work even when
 * Stage 5 was never filled in/saved). Previously required Stage 5 to
 * already carry a real status (added 2026-11-12 after a report that
 * clicking it on an UNSAVED Stage 5 errored) — that guard is now removed:
 * this always clears Stage 1 AND Stage 5 back to blank, whatever Stage 5's
 * own status currently is (clearing an already-blank column is simply a
 * no-op on that one cell). The container goes back to Stage 1 either way,
 * which is the actual, explicitly-requested behavior.
 */
export async function saveOffLeaseSendBackFromBilling(containerNo, userEmail, remarks = '', knownRow, sentBackAtIso = '') {
  await checkActionPermission('offlease5', userEmail);

  return withSheetLock(OL_SHEET, async () => {
    if (!containerNo || String(containerNo).trim() === '') throw new AppError('Container number is required');
    await _ensureOffLeaseSheet();
    const { rows } = await getSheetData(OL_SHEET);
    const rn = _resolveOlRow(rows, containerNo, knownRow);
    if (rn === -1) throw new AppError(`Not found: ${containerNo}`);

    const stage1StatusCol = OL_STAGE_INFO[1].statusCol;
    const stage5StatusCol = OL_STAGE_INFO[5].statusCol;
    const stage5RemarkCol = OL_STAGE5_EXTRA_COLS[11]; // col_316 — Stage 5's own "Remark" form field

    const rmk = safeStr(remarks).trim() || `Sent back to Stage 1 on ${fmtDMYHM(new Date())} by ${userEmail || 'unknown'}`;
    const cellUpdates = [
      { range: `'${OL_SHEET}'!${colLetter(stage1StatusCol)}${rn}`, values: [['']] },
      { range: `'${OL_SHEET}'!${colLetter(14)}${rn}`, values: [[rmk]] },
      { range: `'${OL_SHEET}'!${colLetter(stage5StatusCol)}${rn}`, values: [['']] },
      { range: `'${OL_SHEET}'!${colLetter(stage5RemarkCol)}${rn}`, values: [[rmk]] }
    ];
    await batchUpdateValues(cellUpdates);

    try {
      await getCollection(OL_SHEET).updateOne(
        { key: `row_${rn - 2}` },
        {
          $set: {
            [`row.${stage1StatusCol}`]: '', 'row.14': rmk,
            [`row.${stage5StatusCol}`]: '', [`row.${stage5RemarkCol}`]: rmk,
            updatedAt: new Date()
          }
        }
      );
    } catch (e) {
      console.error('[OL-SEND-BACK] mirror patch failed (reconcile will correct):', e?.message || e);
    }

    /* Audit the send-back — explicit request 2026-12-11 ("stage 1.1 2
       hours tat time"). Stage 1.1 (Billing Send Back) needs a real "when
       did Final Billing push this back" moment to measure its 2-hour TAT
       from, and this row carries none: the send-back CLEARS Stage 1's and
       Stage 5's status columns and writes its note into two remark cells,
       not one of which holds a timestamp.

       Rather than add yet another column to a sheet already 424 wide (and
       while the 420-vs-422 numbering question is still open), it goes in
       the append-only Move History log, which exists for precisely this
       ("STAGE 2 'MOVE TO STAGE' / 'SEND BACK' AUDIT TRAIL") and already
       outlives the clearing of the live row.

       `at` is the moment the Fast path wrote to Mongo, not now — see
       addMoveHistoryEntry's own doc comment for why that matters here.

       Best-effort, like every other addMoveHistoryEntry call site: this
       must never fail the send-back itself. The cost of a failure is that
       Stage 1.1 reads "—" for that record, which is the honest answer when
       the moment genuinely was not recorded. Records sent back BEFORE this
       shipped have no entry either, for the same reason. */
    try {
      const sbRow = rows[rn - 2] || [];
      await addMoveHistoryEntry({
        containerNo, leaseId: safeStr(sbRow[1]), clientName: safeStr(sbRow[5]),
        event: 'SENT_BACK', reason: 'Billing Send Back', commentType: '', remarks: rmk, date: '',
        fromStage: stageCaption(OL_BILLING_INTERNAL),
        toStage: stageCaption(1),
        by: userEmail,
        at: sentBackAtIso
      });
    } catch (e) {
      console.error('[OL-SEND-BACK] history log failed (non-fatal):', e?.message || e);
    }

    return 'OK';
  });
}

/** Mongo-first fast path for Send Back from Billing — explicit report
 *  2026-12-03 ("yah stage mai send back bhi kar raha hu tho aa raha hai",
 *  live on Stage 5/Billing Reconciliation's Ledger upload form): this was
 *  the one remaining Off-Lease action still doing a synchronous live
 *  Sheets read+write, so Send Back failed outright with the raw quota
 *  error instead of queuing, same bug class as every other Fast-path
 *  conversion in this file — see saveOffLeaseSendBackFromApprovalFast just
 *  above, whose shape this mirrors line for line. Writes the same columns
 *  saveOffLeaseSendBackFromBilling does, straight to the Mongo mirror,
 *  then queues the real function above to replay onto the live Sheet. */
export async function saveOffLeaseSendBackFromBillingFast(containerNo, userEmail, remarks = '', knownRow) {
  await checkActionPermission('offlease5', userEmail);
  if (!containerNo || String(containerNo).trim() === '') throw new AppError('Container number is required');

  const docs = await getMongoRowsWithKeys(OL_SHEET);
  const found = _resolveOlMongoDoc(docs, containerNo, knownRow);
  if (!found) throw new AppError(`Not found: ${containerNo}`);

  const stage1StatusCol = OL_STAGE_INFO[1].statusCol;
  const stage5StatusCol = OL_STAGE_INFO[5].statusCol;
  const stage5RemarkCol = OL_STAGE5_EXTRA_COLS[11]; // col_316 — Stage 5's own "Remark" form field

  /* The moment of the click — travels with the replay below. It was used there
     without ever being declared, which threw after the Mongo write and left
     the sheet replay un-queued. */
  const sentBackAt = new Date();
  const rmk = safeStr(remarks).trim() || `Sent back to Stage 1 on ${fmtDMYHM(sentBackAt)} by ${userEmail || 'unknown'}`;
  const patch = {
    [`row.${stage1StatusCol}`]: '', 'row.14': rmk,
    [`row.${stage5StatusCol}`]: '', [`row.${stage5RemarkCol}`]: rmk
  };

  await getCollection(OL_SHEET).updateOne({ key: found.key }, { $set: { ...patch, updatedAt: new Date() } });
  const resolvedRow = knownRow ?? (parseInt(found.key.replace('row_', ''), 10) + 2);
  /* 5th arg (sentBackAtIso) is new 2026-12-11. A worker still running the
     4-argument version ignores it and logs no history entry — the send-back
     itself replays identically either way. */
  await enqueueSheetReplay('offlease.saveOffLeaseSendBackFromBilling', [containerNo, userEmail, remarks, resolvedRow, sentBackAt.toISOString()], { actor: userEmail });

  return 'OK';
}

/** INSTANT single-row sync: one OL Tracking row -> Master Sheet (a SEPARATE
 *  spreadsheet, EXTERNAL_SPREADSHEETS.MASTER_WORKBOOK), immediately.
 *  APPROVED (or CLIENT TO CLIENT — explicit request 2026-09-23: the
 *  container genuinely has gone off-lease, just straight to a different
 *  client instead of physically returning, so Master must show the same
 *  Off-Lease status either way) -> L/M = "Offlease" + AC = date +
 *  container_master_logs row. REJECTED -> L/M = "Lease" (stays on lease).
 *  AC/logs/Deployed untouched. In both cases ED = "Marked" so the hourly job
 *  (out of this port's scope) does not reprocess it. */
export async function _syncOffLeaseRowToMaster(rn, status) {
  const isApproved = ['approved', 'client to client'].includes(String(status).trim().toLowerCase());
  const ssId = EXTERNAL_SPREADSHEETS.MASTER_WORKBOOK.ssId;

  const olRow = (await getRange(OL_SHEET, `A${rn}:L${rn}`))[0] || [];
  const container = String(olRow[0] || '').trim(); // A
  if (!container) return 'NO_CONTAINER';

  try { await getSheetId(SHEETS.MASTER_SHEET, ssId); } catch (e) { throw new AppError('Master Sheet not found'); }

  const want = normKey(container);
  const colA = await getRange(SHEETS.MASTER_SHEET, 'A2:A', ssId);
  let masterRow = -1;
  for (let i = 0; i < colA.length; i++) {
    if (normKey(colA[i][0]) === want) { masterRow = i + 2; break; }
  }

  if (masterRow === -1) {
    console.log(`[OL-SYNC] NO MATCH for '${container}'`);
    if (!isApproved) await updateCell(OL_SHEET, rn, OL_MARKED_COL_1BASED - 1, 'Marked');
    return 'NO_MASTER_MATCH';
  }
  console.log(`[OL-SYNC] MATCH '${container}' -> Master row ${masterRow}`);

  if (!isApproved) {
    // Rejected intimation -> leave Master Sheet completely untouched (per
    // explicit request 2026-08-08). Previously this wrote 'Lease' to L/M
    // unconditionally, which could clobber whatever the real current status
    // was if it had changed for an unrelated reason since the intimation
    // was raised. A rejection is a no-op on Master Sheet by design now —
    // only the Off-Lease Tracking row's own status/Marked flag changes.
    await updateCell(OL_SHEET, rn, OL_MARKED_COL_1BASED - 1, 'Marked');
    console.log(`[OL-SYNC] REJECTED -> Master Sheet untouched (by design) | ${container}`);
    return 'OK-REJECT-NOOP';
  }

  const size = olRow[2]; // C
  const type = olRow[3]; // D
  const cCode = olRow[4]; // E
  const cName = olRow[5]; // F
  /* OFF-LEASE DATE: prefer "OL Date" (L); if blank use "OL Intimation Date" (K) */
  let olDate = olRow[11];
  if (olDate === '' || olDate == null) olDate = olRow[10];

  const lm = (await getRange(SHEETS.MASTER_SHEET, `L${masterRow}:M${masterRow}`, ssId))[0] || [];
  const mStatus = String(lm[0] || '').trim().toLowerCase();
  const mCurrent = String(lm[1] || '').trim().toLowerCase();

  /* If Master already shows "Stock" in both Status and Current, the
     container is physically in stock — approving Off-Lease intimation must
     NOT flip Status/Current to "Offlease" there; only AC is recorded. */
  if (mStatus === 'stock' && mCurrent === 'stock') {
    await updateCell(SHEETS.MASTER_SHEET, masterRow, 28, olDate, ssId); // AC
    await updateCell(OL_SHEET, rn, OL_MARKED_COL_1BASED - 1, 'Marked');
    console.log(`[OL-SYNC] STOCK -> Status/Current left as Stock, date only | ${container}`);
    return 'OK-OFFLEASE-STOCK';
  }

  await batchUpdateValues([
    { range: `'${SHEETS.MASTER_SHEET}'!L${masterRow}`, values: [['Offlease']] },
    { range: `'${SHEETS.MASTER_SHEET}'!M${masterRow}`, values: [['Offlease']] },
    { range: `'${SHEETS.MASTER_SHEET}'!AC${masterRow}`, values: [[olDate]] }
  ], ssId);

  // Log — only if container_master_logs actually exists (mirrors original's `if (logSheet)` guard).
  // NOTE: intentionally NOT wrapped in its own try/catch — like the original, a failed
  // log append here aborts before the Marked flag is set below, so the row is retried
  // by the hourly job even though L/M/AC were already written (preserved quirk).
  let logExists = true;
  try { await getSheetId(SHEETS.CONTAINER_MASTER_LOGS, ssId); } catch (e) { logExists = false; }
  if (logExists) {
    const logRow = new Array(16).fill('');
    logRow[0] = dmyTime(new Date());
    logRow[2] = 'Offlease';
    logRow[3] = container;
    logRow[4] = type;
    logRow[5] = size;
    logRow[6] = `${String(cCode || '')} ${String(cName || '')}`.trim();
    logRow[7] = type;
    logRow[14] = 'Offlease';
    logRow[15] = 'Offlease';
    await appendRow(SHEETS.CONTAINER_MASTER_LOGS, logRow, ssId);
  }

  await updateCell(OL_SHEET, rn, OL_MARKED_COL_1BASED - 1, 'Marked');
  return 'OK-OFFLEASE';
}

/* =============================================
   NEW LEASE (Approved) -> DEPLOYED SHEET
============================================= */

/** Turn a cell into a compare-safe key (Date -> timestamp, else trim + lowercase). */
export function _cellKey(v) {
  if (v instanceof Date && !isNaN(v.getTime())) return String(v.getTime());
  return (v == null ? '' : v).toString().trim().toLowerCase();
}

/** A contract in the Deployed sheet is identified by Container + Deployed
 *  Date (G) + Valid Upto (H) — cannot dedup on container alone, since the
 *  same container may be re-leased later with different dates. */
export function _deployedKey(container, deployedDate, validUpto) {
  return normKey(container) + '|' + _cellKey(deployedDate) + '|' + _cellKey(validUpto);
}

export async function copyApprovedData() {
  // persist auto-approve (getApproveData is read-only on load; this runs from the hourly trigger)
  try { await runAutoApproval(); } catch (e) { console.error('copyApprovedData->runAutoApproval:', e?.message || e); }

  // sourceRows MUST stay a live read: the write below (statusUpdate.push(i +
  // 2)) reuses each row's position IN THIS SAME ARRAY as the live sheet's row
  // number — a Mongo-sourced row order isn't guaranteed to match the live
  // sheet, and reusing its positions for that write would silently mark the
  // wrong row "Moved" (see [[lms_row_number_write_safety]]).
  const { rows: sourceRows } = await getSheetData(SHEETS.NEW_LEASE, undefined, 'A1:AD');
  if (!sourceRows.length) return;

  /* DUPLICATE GUARD — a contract already present in the Deployed sheet is
     skipped (still marked "Moved" so it doesn't retry every hour). Read-only
     membership check (never a row-number write target) — safe to serve from
     the Mongo mirror, halving this hourly job's live Sheets read footprint. */
  const seen = {};
  const { rows: existingRows } = await getSheetDataFromMongo(SHEETS.DEPLOYED);
  for (const r of existingRows) {
    const ec = r[0];
    if (!ec || String(ec).trim() === '') continue;
    seen[_deployedKey(ec, r[6], r[7])] = true; // G, H
  }

  const output = [];
  const statusUpdate = [];
  let skipped = 0;

  sourceRows.forEach((row, i) => {
    if (row[26] === 'Approved' && row[29] !== 'Moved') { // AA = Approved AND AD not Moved
      const key = _deployedKey(row[0], row[12], row[13]); // Deployed G<-New Lease M, H<-New Lease N
      if (seen[key]) { statusUpdate.push(i + 2); skipped++; return; }
      seen[key] = true;

      output.push([
        row[0],  // A
        row[2],  // C
        row[10], // K
        row[11], // L
        row[9],  // J
        '',      // Blank
        row[12], // M
        row[13], // N
        row[14], // O
        row[8],  // I
        row[15], // P
        row[7],  // H
        row[16], // Q
        row[6],  // G
        row[17]  // R
      ]);
      statusUpdate.push(i + 2);
    }
  });

  if (output.length) await appendRows(SHEETS.DEPLOYED, output);

  // Mark AD = Moved (copied rows AND skipped duplicates)
  if (statusUpdate.length) {
    const updates = statusUpdate.map((r) => ({ range: `'${SHEETS.NEW_LEASE}'!AD${r}`, values: [['Moved']] }));
    await batchUpdateValues(updates);
  }

  console.log(`[COPY-APPROVED] deployed ${output.length} | skipped duplicate ${skipped}`);
}
