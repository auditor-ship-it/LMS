/**
 * REFUNDS (OFF-LEASE BILLS) — explicit request 2026-09-30.
 *
 * A vendor-bill submission form, in its own sheet ("Offlease Bills " —
 * trailing space is real, see sheets.config.js). Submission itself follows
 * this codebase's other append-only logs (offleaseRemarks/offleaseMoveHistory/
 * stage9): write straight to Sheets, then appendMongoMirrorRow patches the
 * Mongo mirror instantly. Unlike those pure logs, a submitted row is no
 * longer untouched afterward — the sequential HOD -> Accounts -> CEO
 * (CEO conditional on the SD Amount to be Refunded — see STAGES' own doc
 * comment, reworked 2026-10-07) approval workflow below updates that SAME
 * row's own approval columns in place as each stage decides, the same
 * row-by-position ("row_N") pattern expiry.service.js's decideRenewalApproval
 * already uses for the Renew & Document approval workflow.
 *
 * Timestamp and the submitting user's email are captured server-side, not
 * taken from the request body — the "User" field on the form is a free-text
 * name (who the bill is being raised for/by), a separate thing from the
 * authenticated caller recorded here for audit.
 */
import { appendRow, insertSheetIfMissing, batchUpdateValues, getSheetData, updateRange, colLetter, ensureColumnCount } from './googleSheets.service.js';
import { getSheetDataFromMongo, appendMongoMirrorRow, patchMongoMirrorRow, getMongoRowsWithKeys } from './mongoSheetData.service.js';
import { SHEETS } from '../config/sheets.config.js';
import { safeStr } from '../utils/format.js';
import { splitContainers } from '../utils/normalize.js';
import { AppError, notFound, accessDenied } from '../utils/AppError.js';
import { withSheetLock } from '../utils/sheetMutex.js';
import { checkActionPermission } from './permissions.service.js';
import { sendMail } from './email.service.js';
import { signLink, verifyLink } from '../utils/linkSigning.js';
import { env } from '../config/env.js';
import { getInspectionRepairCostLookup, autoSkipZeroRefundPaymentFor, markOffLeaseSdRefundApproved, markOffLeaseSdRefundRejected, markOffLeaseSdRefundSubmitted, stampBillingMultipleFast } from './offlease.service.js';
import { isCentral } from './centralSheets.service.js';
/* Dated send-back trail — explicit request 2026-12-14 ("jo bhi stage se
   send back hota hai uska bhi date store hona chhaiye hai mango db and
   sheet pe"). SD Refunds is the one send-back outside offlease.service.js,
   and the only one on a different sheet; it logs to the SAME Off-Lease Move
   History the other paths use, keyed by the container(s) this bill covers,
   so a record's full send-back history reads as one list however it was
   sent back. No import cycle: offleaseMoveHistory.service.js imports only
   sheet/mongo/format helpers, never this file or offlease.service.js. */
import { addMoveHistoryEntry, _resolveStampAt } from './offleaseMoveHistory.service.js';
import { enqueueSheetReplay } from './outbox.service.js';

const REFUNDS_SHEET = SHEETS.REFUNDS;

/* Every stage notifies the SAME placeholder inbox for now — explicit
 * instruction 2026-09-30 ("same ceo and accounts emails send mails same
 * emails id support@crystalgroup.in"): real, distinct HOD/CEO/Accounts
 * mailboxes aren't set up yet, so all three stages' notifications go here
 * until that changes. */
const APPROVAL_NOTIFY_EMAIL = 'support@crystalgroup.in';

/* Exact header sequence/names given 2026-09-30 for columns 0-21 — matches
 * an external reference sheet the user is aligning this to. The approval
 * columns (22-33) are appended after, unaffected by this reordering. */
export const REFUNDS_HEADERS = [
  'Timestamp', 'Submitted By Email', 'User', 'Invoice Number', 'Invoice Date',
  'Bill received by User', 'Name of Vendor', 'Full Amount', 'Amount to Payment',
  'Payment Due Date', 'Payment Type', 'Payment Terms', 'Invoice with Supporting/Statement',
  'PI', 'Department', 'Ledger Head',
  'SD Amount to be Refunded', 'SD Calculation', 'Cancelled Cheque',
  'Client Email Confirmation', 'Client Ledger', 'Attachments Link',
  'HOD Approval Status', 'HOD Approval Remarks', 'HOD Approval Date', 'HOD Approver Email',
  'CEO Approval Status', 'CEO Approval Remarks', 'CEO Approval Date', 'CEO Approver Email',
  'Accounts Approval Status', 'Accounts Approval Remarks', 'Accounts Approval Date', 'Accounts Approver Email',
  /* Added 2026-10-01, explicit request — a no-login review link, written
   * directly into the sheet (and emailed) the moment each stage becomes
   * actionable, matching the reference "Bill & Compliance Portal" the user
   * pointed at. See mintRefundReviewLink/decideRefundApprovalViaLink below. */
  'HOD Review Link', 'CEO Review Link', 'Accounts Review Link',
  /* Added 2026-10-01, explicit request ("add the stage 6 SD refunds"): links
   * a bill to the Off-Lease container it belongs to, so Stage 6 (SD Refunds,
   * internal stage 11 — see offlease.service.js's OL_STAGE_INFO) can show
   * and gate on THIS container's own refund rather than the whole queue.
   * Required going forward (addRefundEntry below); earlier rows predate this
   * and are simply blank here, same as every other column added this day. */
  'Container No',
  /* Added 2026-10-03, explicit request ("save this backend container no and
   * Client name and offlease id"): when a refund is raised from Off-Lease
   * Stage 6, StageDetailModal.jsx already knows the container's Client Name
   * and Lease ID (Off-Lease ID) from the row it opened — captured here too
   * so the bill is traceable without re-looking the container up. Blank for
   * refunds raised from the standalone SD Refunds page, which has no
   * container context to pull these from. */
  'Client Name', 'Off-Lease ID',
  // 40/41 are written by Off-Lease Stage 8 (offlease.service.js) and were
  // already on the live sheet; listed so the calculation columns land after them.
  'VR NO', 'UTR',
  /* Added 2026-12-23, explicit request: the Stage 6 refund calculation.
   * Net Payable = Total Bills Invoice - TDS Deducted;
   * Total Received = SD Amount + Transport + Total Invoice Received;
   * Refund (the existing 'SD Amount to be Refunded') = Total Received - Net Payable. */
  'Total Bills Invoice', 'TDS Deducted', 'Net Payable', 'Transport', 'Total Invoice Received', 'Total Received'
];
const CALC_COL = 42; // first of the six calculation columns above

/** Server-side twin of frontend utils/refundCalc.js. Returns null when none of
 *  the four inputs was sent (a plain, hand-typed refund — the old behaviour). */
export function computeRefundBreakdown(payload) {
  const raw = (k) => safeStr(payload?.[k]).replace(/,/g, '').trim();
  const keys = ['totalBillsInvoice', 'tdsDeducted', 'transport', 'totalInvoiceReceived'];
  if (!keys.some((k) => raw(k) !== '')) return null;
  const n = (v) => { const x = Number(v); return Number.isFinite(x) ? x : 0; };
  const r2 = (x) => Math.round(x * 100) / 100;
  const bills = n(raw('totalBillsInvoice')); const tds = n(raw('tdsDeducted'));
  const transport = n(raw('transport')); const received = n(raw('totalInvoiceReceived'));
  const sd = n(raw('invoiceAmount'));
  const netPayable = r2(bills - tds);
  const totalReceived = r2(sd + transport + received);
  return { bills, tds, transport, received, netPayable, totalReceived, refund: r2(totalReceived - netPayable) };
}
const CONTAINER_NO_COL = 37;
const CLIENT_NAME_COL = 38;
const OFFLEASE_ID_COL = 39;

/* Sequential stage order, REWORKED 2026-10-07 (explicit request — "Change
 * Stage 6 Approval Flow"): HOD (6A) -> Accounts (6B) -> CEO (6C), with CEO
 * CONDITIONAL on the Amount to Pay. `next` is the stage whose Status gets set
 * to 'Pending' the moment this one is Approved — that's what makes the NEXT
 * stage actionable; nothing else in this file threads that state through, it
 * all falls out of "read whichever stage's Status is currently 'Pending'".
 *
 * accounts.next is 'ceo' here, but decideRefundApproval overrides it to null
 * at decide-time whenever _isCeoRequired(row's Amount to Pay) is false — see
 * that function's own doc comment for the exact boundary. hod.next is
 * unconditionally 'accounts' (previously 'ceo', before Accounts was
 * reinserted into the chain); ceo.next stays null — CEO, when it runs at
 * all, is always final.
 *
 * HISTORY: Accounts was removed from the chain 2026-10-03 ("HOD and CEO
 * approv only"), then reinserted here 2026-10-07 in a different position
 * (between HOD and CEO, not after CEO) — same column positions throughout,
 * since no data had ever been written to them while removed. The threshold
 * DIRECTION was flipped the same day (explicit correction, "Above ₹1 lakh ->
 * CEO approval REQUIRED; ₹1 lakh or below -> CEO automatically SKIPPED") —
 * an earlier version of this had it backwards (small amounts requiring CEO,
 * large ones skipping it). */
const CEO_APPROVAL_THRESHOLD = 100000; // ₹1,00,000 — AT this amount CEO is skipped; only ABOVE it requires CEO.

/** True when this bill's Amount to Pay requires CEO sign-off (> threshold).
 *  Evaluated on the ACTUAL NUMERIC amount, never text comparison — per the
 *  request's own "Important" section. An unparseable/blank amount defaults
 *  to CEO REQUIRED (the safer, more-oversight default) rather than silently
 *  skipping a sign-off because the figure couldn't be read — an amount we
 *  can't read is never known to be small. */
function _isCeoRequired(amountToPay) {
  const n = Number(safeStr(amountToPay).replace(/,/g, '').trim());
  return !(Number.isFinite(n) && n <= CEO_APPROVAL_THRESHOLD);
}

const STAGES = {
  hod: { label: 'HOD', permission: 'refundsApprovalHod', statusCol: 22, remarksCol: 23, dateCol: 24, approverCol: 25, reviewLinkCol: 34, next: 'accounts' },
  ceo: { label: 'CEO', permission: 'refundsApprovalCeo', statusCol: 26, remarksCol: 27, dateCol: 28, approverCol: 29, reviewLinkCol: 35, next: null },
  accounts: { label: 'Accounts', permission: 'refundsApprovalAccounts', statusCol: 30, remarksCol: 31, dateCol: 32, approverCol: 33, reviewLinkCol: 36, next: 'ceo' }
};

/** Widens the live sheet's header row to match REFUNDS_HEADERS whenever the
 *  array grows past what's already there — BUG FOUND AND FIXED 2026-09-30
 *  (Team Accounts hit this exact "exceeds grid limits" failure earlier the
 *  same day; see roles.service.js's _ensureTeamHeaderWidth for the full
 *  story) taught that the values API cannot write outside a sheet's actual
 *  grid dimensions, so ensureColumnCount must run before writing new header
 *  cells, not just when the new columns happen to already exist. Runs once
 *  per process (cheap no-op after that, matching ensureRolesSeeded's own
 *  `seeded` flag pattern), called from both write paths below. */
let refundsHeaderChecked = false;
async function _ensureRefundsHeaderWidth() {
  if (refundsHeaderChecked) return;
  refundsHeaderChecked = true;
  const { headers } = await getSheetData(REFUNDS_SHEET).catch(() => ({ headers: [] }));
  if (!headers.length) return; // sheet doesn't exist yet — insertSheetIfMissing (on first append) handles that case
  if (headers.length >= REFUNDS_HEADERS.length) return;
  const startCol = headers.length;
  const missing = REFUNDS_HEADERS.slice(startCol);
  await ensureColumnCount(REFUNDS_SHEET, REFUNDS_HEADERS.length);
  await updateRange(REFUNDS_SHEET, `${colLetter(startCol)}1:${colLetter(REFUNDS_HEADERS.length - 1)}1`, [missing]);
}

/* No-login review links — explicit request 2026-10-01 ("without any login
 * the link should be there"), matching the reference Bill & Compliance
 * Portal's own HOD/CEO/Accounts Review Link columns. Same signed-token
 * mechanism as the Sales CRM handoff (utils/jwtLite.js), own dedicated
 * secret (env.refundReviewSecret) — see env.js's own comment for why a
 * shared secret would be wrong here. Returns null (not a broken link) when
 * the secret isn't configured, so callers can fall back to the old
 * session-required page instead of emailing/writing an unusable URL. */
const REFUND_REVIEW_BASE_URL = 'https://lease.crystalgrp.xyz/refund-review';
// 60 days, not the Sales CRM handoff's short-lived few minutes — these links
// sit in a sheet cell and an inbox indefinitely until someone actually acts
// on them, which can plausibly take weeks for a slow-moving approval.
const REFUND_REVIEW_TOKEN_TTL_SECS = 60 * 60 * 24 * 60;

function _mintRefundReviewLink(rowNum, stage) {
  if (!env.refundReviewSecret) return null;
  const token = signLink({ rowNum, stage }, 'refund', env.refundReviewSecret, REFUND_REVIEW_TOKEN_TTL_SECS);
  return `${REFUND_REVIEW_BASE_URL}?rowNum=${rowNum}&stage=${stage}&token=${encodeURIComponent(token)}`;
}

/** Throws if `token` doesn't verify, is expired, or doesn't match this exact
 *  rowNum+stage pair (a HOD link can't be replayed against the CEO stage, or
 *  against a different row, even if somehow still validly signed). */
function _verifyRefundReviewToken(token, rowNum, stage) {
  if (!env.refundReviewSecret) throw accessDenied('Review links are not enabled on this server.');
  let payload;
  try {
    payload = verifyLink(token, 'refund', env.refundReviewSecret);
  } catch (e) {
    throw accessDenied('This review link is invalid or has expired.');
  }
  if (Number(payload.rowNum) !== Number(rowNum) || payload.stage !== stage) {
    throw accessDenied('This review link does not match the requested entry.');
  }
}

const isMissingSheet = (e) => String(e?.message || '').includes('Unable to parse range');

const pad2 = (n) => String(n).padStart(2, '0');
const dmyTime = (d) => `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}/${d.getFullYear()} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;

function _mapRow(r, rowNum) {
  const hodStatus = safeStr(r[STAGES.hod.statusCol]);
  const ceoStatus = safeStr(r[STAGES.ceo.statusCol]);
  const accountsStatus = safeStr(r[STAGES.accounts.statusCol]);
  /* CEO threshold reads column 8 ("Amount to Pay"), not the legacy column 16
   * ("SD Amount to be Refunded") — that old column was retired 2026-10-01
   * (RefundSubmitForm.jsx) when the submission form stopped collecting it;
   * the form's "SD Amount to be Refunded *" field is actually bound to
   * amountToPay (col 8) today, so that's the real, populated figure. Column
   * 16 stays permanently blank on every row submitted since, which made
   * _isCeoRequired's blank-defaults-to-required fallback silently force
   * every bill through CEO review regardless of amount — BUG FOUND AND FIXED
   * 2026-10-07 while verifying a live submission above the threshold. */
  /* BUG FOUND AND FIXED 2026-11-21 (explicit report, live on TRIU6617353/
   * OF0090 — "1 lakh le nichhe hai amt tho yah pending kyu dikh raha hai",
   * record page shows 100% complete/SD Refunds Completed, but the dashboard
   * still filtered it under "Stage 6C · CEO approval pending"): this row's
   * own "Amount to Pay" (col 8) has since been corrupted into a date-like
   * string ("02/09/2101 00:00:00" — Invoice Amount, col 7, the same), so
   * _isCeoRequired(r[8]) now reads NaN and falls back to "required" on
   * every read, even though CEO was legitimately, durably decided "Skipped"
   * back when the real amount was readable (this row's own CEO Approval
   * Remarks literally says so: "CEO approval automatically skipped because
   * Amount to Pay is ₹1,00,000 or below."). A later, unrelated corruption of
   * the amount cell must never retroactively un-skip an already-made,
   * durable decision — once ceoStatus is genuinely 'Skipped', trust that
   * over recomputing from whatever the amount cell currently holds. */
  const ceoRequired = ceoStatus.trim() === 'Skipped' ? false : _isCeoRequired(r[8]);

  /* Which stage (if any) is actionable right now — the frontend uses this to
   * decide whose Approve/Reject buttons to show on a given row, alongside
   * its own canAct(STAGES[stage].permission) check.
   *
   * REWORKED 2026-10-07: HOD -> Accounts -> CEO (conditional on amount — see
   * ceoRequired above). A row whose amount is at or below CEO_APPROVAL_THRESHOLD
   * is 'done' the moment Accounts approves — decideRefundApproval writes
   * 'Skipped' into CEO's own status/remarks right then (see its own comment),
   * so ceoStatus for such a row reads 'Skipped', never blank/'Pending'. */
  /* 'Sent Back' (added 2026-11-13, see decideRefundSendBack's own doc
   * comment) is terminal for THIS bill, same as 'Rejected' — the difference
   * is only in what it means for the Off-Lease container (Rejected: stays
   * closed; Sent Back: Stage 6 resets to pending for a corrected
   * resubmission), not in whether this particular entry has more steps. */
  const isTerminal = (s) => s === 'Rejected' || s === 'Sent Back';
  // 'Skipped' counts as done for HOD/Accounts too, not just CEO — explicit
  // request 2026-12-02 ("SD Amount to be Refunded its 0 then all stge
  // skipped and direct stage 8"): addRefundEntryFast writes 'Skipped' into
  // all three stages at submit time for a ₹0 refund (nothing for anyone to
  // actually review), so this must recognize that as settled the same way
  // it already recognized CEO's own existing 'Skipped' case (the
  // below-threshold-amount bypass, via ceoRequired) — otherwise such a row
  // showed stuck "waiting on HOD" forever despite having nothing pending.
  const isDone = (s) => s === 'Approved' || s === 'Skipped';
  let currentStage = 'done';
  if (isTerminal(hodStatus) || isTerminal(accountsStatus) || (ceoRequired && isTerminal(ceoStatus))) currentStage = 'rejected';
  else if (!isDone(hodStatus)) currentStage = 'hod';
  else if (!isDone(accountsStatus)) currentStage = 'accounts';
  else if (ceoRequired && !isDone(ceoStatus)) currentStage = 'ceo';

  return {
    _rowNum: rowNum,
    timestamp: safeStr(r[0]),
    userEmail: safeStr(r[1]),
    user: safeStr(r[2]),
    invoiceNumber: safeStr(r[3]),
    invoiceDate: safeStr(r[4]),
    billReceivedBy: safeStr(r[5]),
    vendorName: safeStr(r[6]),
    invoiceAmount: safeStr(r[7]),
    amountToPay: safeStr(r[8]),
    paymentDueDate: safeStr(r[9]),
    paymentType: safeStr(r[10]),
    paymentTerms: safeStr(r[11]),
    invoiceFileUrl: safeStr(r[12]),
    piFileUrl: safeStr(r[13]),
    department: safeStr(r[14]),
    ledgerHead: safeStr(r[15]),
    sdAmountToBeRefunded: safeStr(r[8]),
    sdCalculation: safeStr(r[17]),
    cancelledChequeUrl: safeStr(r[18]),
    clientEmailConfirmationUrl: safeStr(r[19]),
    clientLedgerUrl: safeStr(r[20]),
    attachmentsUrl: safeStr(r[21]),
    // Explicit request 2026-10-07 — the frontend needs to know whether CEO
    // even applies to THIS bill, to show/hide Stage 6C and its chip/card
    // rather than leaving it looking perpetually "future".
    ceoRequired,
    containerNo: safeStr(r[CONTAINER_NO_COL]),
    clientName: safeStr(r[CLIENT_NAME_COL]),
    offLeaseId: safeStr(r[OFFLEASE_ID_COL]),
    totalBillsInvoice: safeStr(r[CALC_COL]), tdsDeducted: safeStr(r[CALC_COL + 1]), netPayable: safeStr(r[CALC_COL + 2]),
    transport: safeStr(r[CALC_COL + 3]), totalInvoiceReceived: safeStr(r[CALC_COL + 4]), totalReceived: safeStr(r[CALC_COL + 5]),
    currentStage,
    hodStatus, hodRemarks: safeStr(r[STAGES.hod.remarksCol]), hodDate: safeStr(r[STAGES.hod.dateCol]), hodApprover: safeStr(r[STAGES.hod.approverCol]), hodReviewLink: safeStr(r[STAGES.hod.reviewLinkCol]),
    ceoStatus, ceoRemarks: safeStr(r[STAGES.ceo.remarksCol]), ceoDate: safeStr(r[STAGES.ceo.dateCol]), ceoApprover: safeStr(r[STAGES.ceo.approverCol]), ceoReviewLink: safeStr(r[STAGES.ceo.reviewLinkCol]),
    accountsStatus, accountsRemarks: safeStr(r[STAGES.accounts.remarksCol]), accountsDate: safeStr(r[STAGES.accounts.dateCol]), accountsApprover: safeStr(r[STAGES.accounts.approverCol]), accountsReviewLink: safeStr(r[STAGES.accounts.reviewLinkCol])
  };
}

/** Read access is broader than submit access — an HOD/CEO/Accounts approver
 *  clicking their email's deep link needs to see this list (and their own
 *  pending entry) without necessarily holding the base 'refunds' (submit)
 *  permission at all. Fails closed if the caller holds none of the four.
 *
 *  `email === null` means the public API (routes/public.routes.js's reuse()),
 *  not an unauthenticated LMS session — a request only reaches here at all
 *  once requirePublicApiKey has already confirmed the caller's key carries
 *  the 'refunds' domain scope, so this mirrors every other public-API read
 *  (leases, offlease, ...) in treating a null caller as "already authorized,
 *  show the unfiltered data" rather than re-running the internal per-email
 *  permission check against a caller that was never an LMS user to begin with. */
async function _assertCanViewRefunds(email) {
  if (email === null) return;
  const grants = await Promise.all([
    checkActionPermission('refunds', email).then(() => true, () => false),
    checkActionPermission('refundsApprovalHod', email).then(() => true, () => false),
    checkActionPermission('refundsApprovalCeo', email).then(() => true, () => false),
    checkActionPermission('refundsApprovalAccounts', email).then(() => true, () => false)
  ]);
  if (!grants.some(Boolean)) await checkActionPermission('refunds', email); // throws accessDenied
}

/** Every bill ever submitted, newest first. Mongo-mirror-backed, never live
 *  Sheets. `_rowNum` (the live sheet row, derived from the mirror's own
 *  position-keyed `row_N`) is what decideRefundApproval below re-targets and
 *  re-validates against a fresh live read before writing — same "Mongo for
 *  display, live re-read before a write" split this codebase uses
 *  everywhere else a row-accurate action follows a list read. */
/** Adds `inspectionRepairCost` (sum over the bill's containers, 0 when none)
 *  to every entry that carries the refund calculation. Best effort. */
async function _attachRepairCost(entries) {
  const withCalc = entries.filter((e) => e.totalBillsInvoice !== '' || e.tdsDeducted !== '' || e.transport !== '' || e.totalInvoiceReceived !== '');
  if (!withCalc.length) return entries;
  try {
    const cost = await getInspectionRepairCostLookup();
    for (const e of withCalc) {
      const cs = splitContainers(e.containerNo).map((c) => c.trim()).filter(Boolean);
      const ls = splitContainers(e.offLeaseId).map((l) => l.trim());
      e.inspectionRepairCost = String(cs.reduce((sum, c, i) => sum + (Number(cost(c, ls[i] || '')) || 0), 0));
    }
  } catch (err) { console.error('[REFUND-REPAIR-COST]', err?.message || err); }
  return entries;
}

export async function getRefundEntries(userEmail) {
  await _assertCanViewRefunds(userEmail);
  const { rows } = await getSheetDataFromMongo(REFUNDS_SHEET);
  const entries = rows
    .map((r, i) => _mapRow(r, i + 2))
    .filter((r) => r.invoiceNumber || r.vendorName);

  /* Self-heal, explicit follow-up 2026-11-21 ("yah hu hi nahi... iska kyu
   * nahi ho raha hai" — SZLU2011901/SZLU9446439 still showed "Released" on
   * the dashboard, not yet opened): getRefundEntriesForContainer's own
   * self-heal (see its doc comment) only fires once someone opens THAT one
   * container's Stage 6/7 — too narrow when the dashboard itself is what
   * surfaces the stuck "Released" state in the first place. This is the
   * function the dashboard's own refund-rows fetch (GET /api/refunds,
   * every PipelineDashboard.jsx load) actually calls, so hooking the same
   * self-heal in here catches every stuck bill the moment the dashboard is
   * simply opened — no need to drill into any one container first. Still
   * fire-and-forget/best-effort, still a no-op once genuinely Completed. */
  for (const entry of entries) {
    if (entry.currentStage !== 'done' || !entry.containerNo) continue;
    const containers = splitContainers(entry.containerNo).map((c) => c.trim()).filter(Boolean);
    const leaseIds = splitContainers(entry.offLeaseId).map((l) => l.trim());
    containers.forEach((container, idx) => {
      markOffLeaseSdRefundApproved(container, 'SD Refund approved (auto-healed on dashboard read)', leaseIds[idx] || '', { fastCheck: true })
        .catch((e) => console.error('[REFUND-SELF-HEAL]', container, e?.message || e));
    });
  }

  await _attachRepairCost(entries);
  return entries.reverse();
}

/** Whole-desk HOD/CEO pending counts, no permission gate — same "desk total
 *  shown to everyone" pattern as offlease.service.js's getOffLeaseStageCounts,
 *  used by My Task (Stage 6A/6B cards are visible to every login there, same
 *  as every other Off-Lease stage card, action itself still gated separately
 *  by refundsApprovalHod/Ceo on the page that actually does the approving). */
export async function getRefundStageCounts() {
  const { rows } = await getSheetDataFromMongo(REFUNDS_SHEET);
  const entries = rows.map((r, i) => _mapRow(r, i + 2)).filter((r) => r.invoiceNumber || r.vendorName);
  return {
    hod: entries.filter((r) => r.currentStage === 'hod').length,
    accounts: entries.filter((r) => r.currentStage === 'accounts').length,
    ceo: entries.filter((r) => r.currentStage === 'ceo').length
  };
}

/** Every refund entry for this container, most recent first — explicit
 *  request 2026-10-01, used by Off-Lease Stage 6 (SD Refunds, internal stage
 *  11 — see offlease.service.js's OL_STAGE_INFO) to show/gate on THIS
 *  container's own refund rather than the whole queue. No
 *  _assertCanViewRefunds gate here on purpose — the caller is already behind
 *  Off-Lease's own stage access control (a separate permission boundary from
 *  the standalone SD Refunds page). */
/**
 * BUG FOUND AND FIXED 2026-11-17 (explicit report, live on OF0020/OF0021/
 * OF0026/OF0038 — Container No and Off-Lease ID both empty/missing at Stage
 * 6A/6B/6C for a container that genuinely has a pending refund). A bulk
 * "Fill one SD Refund form for all" submission (BulkRefundModal) writes ONE
 * Offlease Bills row covering SEVERAL containers — Container No and
 * Off-Lease ID both land as one comma/newline-joined cell (same convention
 * as every other multi-container cell in this app — see splitContainers),
 * not one container per row. The exact-string match below used to compare
 * that WHOLE joined cell against one container's own plain number — never
 * equal — so this function returned NOTHING for any container that was part
 * of a bulk submission, no matter how real and pending its own refund was.
 *
 * Fixed by exploding a matching row into a PER-CONTAINER view: `containerNo`
 * narrowed to the exact container asked for, `offLeaseId` narrowed to that
 * same container's own paired lease ID (position-matched — the two cells
 * are written from the same ordered list at submit time) rather than the
 * whole joined string. Every caller of this function (ContainerDetailPage's
 * `refund`, StageDetailModal's `scopedSdRefunds`, OrderBookView's chips)
 * already assumes containerNo/offLeaseId are single values and does its own
 * exact-equality lease-scoping on them — fixing the shape HERE means none of
 * those callers need to change. A single-container row is unaffected
 * (splitting a string with no separator returns that same string, at index
 * 0, same offLeaseId as before).
 */
export async function getRefundEntriesForContainer(containerNo) {
  const want = safeStr(containerNo).trim().toUpperCase();
  if (!want) return [];
  const { rows } = await getSheetDataFromMongo(REFUNDS_SHEET);
  const out = [];
  rows.forEach((r, i) => {
    const mapped = _mapRow(r, i + 2);
    const containers = splitContainers(mapped.containerNo).map((c) => c.trim());
    const idx = containers.findIndex((c) => c.toUpperCase() === want);
    if (idx === -1) return;
    const leaseIds = splitContainers(mapped.offLeaseId).map((l) => l.trim());
    // allContainerNos/allOffLeaseIds carry the ORIGINAL, unsplit joined cells
    // (every container/lease on this bulk bill, not just this one) —
    // explicit request 2026-11-19 ("4 container ke liye yah approval hai tho
    // 4 container and offlease id dikh na chhaiye hai"): the approver needs
    // to see every container this one decision covers, not just the single
    // container whose page they opened it from.
    out.push({
      ...mapped, containerNo: containers[idx], offLeaseId: leaseIds[idx] || mapped.offLeaseId,
      allContainerNos: mapped.containerNo, allOffLeaseIds: mapped.offLeaseId
    });
  });

  /* Self-heal, explicit request 2026-11-21 ("manually mujhe complete kyu
   * likhna padh raha hai... auto complete aa jaye samjhe" — why do I have
   * to manually mark this, it should auto-complete): a bill that's already
   * fully HOD/Accounts/CEO approved (currentStage === 'done') but whose
   * Off-Lease Tracking Stage 6 never flipped to "Completed" — the exact
   * backlog state the 2026-11-21 bulk-containerNo bug left behind on
   * several bills approved before that fix — gets corrected automatically
   * the next time anyone simply OPENS this container's Stage 6/7 (which
   * calls this function). No manual script needed going forward.
   * Fire-and-forget, not awaited — this read must never slow down (or
   * fail because of) that write. markOffLeaseSdRefundApproved is already a
   * no-op once Stage 6 genuinely is "Completed" (checked inside it, after
   * its own live sheet read), so this is safe to call every time, just not
   * free — acceptable here since this only runs when a person actually
   * opens one container's own Stage 6/7, not on a dashboard-wide poll. */
  for (const entry of out) {
    if (entry.currentStage !== 'done') continue;
    markOffLeaseSdRefundApproved(entry.containerNo, 'SD Refund approved (auto-healed on read)', entry.offLeaseId, { fastCheck: true })
      .catch((e) => console.error('[REFUND-SELF-HEAL]', entry.containerNo, e?.message || e));
  }

  await _attachRepairCost(out);
  return out.reverse();
}

/** MONGO-FIRST — explicit, repeated request 2026-11-25/2026-12-01 ("as soon
 *  as they give us the form it should... submit within a second or two and
 *  after submitting it should get stored in the mongo DB and if the sheet
 *  API limit is hit then there should be a sync which will fill the sheet
 *  afterwards... the user should not be able to see this error"),
 *  live-confirmed on THIS exact form ("Google Sheets API rate limit was hit"
 *  on the SD Refund submission's own Submit). Everything live-Sheets
 *  (appendRow, the HOD review-link mint+write, the HOD notification email,
 *  AND the Off-Lease Stage 6 "Submitted" stamp — markOffLeaseSdRefundSubmitted
 *  is itself a live read+write, see its own doc comment) is deferred to
 *  addRefundEntrySheetWrite below. Only the Mongo mirror write happens
 *  synchronously, so the submitter gets an instant, durable save; Stage 6's
 *  queue simply keeps showing the container pending for up to one outbox
 *  poll cycle (~7s) longer than before, same acceptable lag every other
 *  Mongo-first conversion in this app already accepts. */
export async function addRefundEntryFast(payload, userEmail) {
  await checkActionPermission('refunds', userEmail);

  // User and Invoice Number no longer have required checks — explicit
  // request 2026-10-01 removed both from the submission form entirely (this
  // is an SD refund, not a vendor invoice tied to a named requester), so
  // they're always blank from here on. Still read below (stays blank via
  // safeStr) so old rows' data is untouched and neither column is going
  // anywhere.
  const user = safeStr(payload.user).trim();
  const vendorName = safeStr(payload.vendorName).trim();
  const invoiceAmount = safeStr(payload.invoiceAmount).trim();
  const amountToPay = safeStr(payload.amountToPay).trim();
  const department = safeStr(payload.department).trim();
  // Required going forward — explicit request 2026-10-01 ("add the stage 6
  // SD refunds"): this is what lets Off-Lease Stage 6 find and gate on a
  // container's own refund. Not validated against OL_SHEET here (a bill can
  // be raised before/without a matching Off-Lease record) — Stage 6 itself
  // just won't find anything to show until one is submitted with this
  // Container No.
  const containerNo = safeStr(payload.containerNo).trim();

  if (!vendorName) throw new AppError('Vendor Name is required');
  if (!invoiceAmount) throw new AppError('Invoice Amount is required');
  if (!amountToPay) throw new AppError('Amount to Pay is required');
  if (!department) throw new AppError('Department is required');
  if (!containerNo) throw new AppError('Container No is required');

  /* Refund calculation (2026-12-23): when the four calculation inputs were sent,
   * the server recomputes and refuses an Amount to Pay that does not match, so a
   * stale or hand-edited client can never save a refund the formula disagrees with. */
  const breakdown = computeRefundBreakdown(payload);
  if (breakdown) {
    if (breakdown.refund < 0) throw new AppError('The refund works out negative — check the amounts.');
    if (Math.abs(breakdown.refund - Number(amountToPay.replace(/,/g, ''))) > 0.009) {
      throw new AppError(`SD Amount to be Refunded must equal Total Received - Net Payable (${breakdown.refund}).`);
    }
  }

  /* Explicit request 2026-12-02 ("stage 6 fill and SD Amount to be Refunded
   * its 0 then all stge skipped and direct stage 8 and done mai rahega
   * samjhe"): a ₹0 refund has nothing for HOD, Accounts or CEO to actually
   * review — every stage starts 'Skipped' instead of the normal
   * 'Pending'/blank, and the Off-Lease Stage 6 stamp below (see
   * addRefundEntrySheetWrite) goes straight to 'Completed' rather than the
   * usual 'Submitted' interim state, so the container lands directly in
   * Stage 7/8's own queue. Evaluated on the actual numeric amount (same
   * safe-parse _isCeoRequired already uses), not text comparison — "0.00"/
   * "0" both count, a blank or unparseable amount does NOT (caught by the
   * `!amountToPay` required check just above, never reaches here as 0). */
  const amountToPayNum = Number(amountToPay.replace(/,/g, ''));
  const isZeroRefund = Number.isFinite(amountToPayNum) && amountToPayNum === 0;
  const autoSkipStamp = dmyTime(new Date());
  const autoSkipNote = 'Auto-skipped — SD Amount to be Refunded is ₹0';
  const approvalCols = isZeroRefund
    ? [
      'Skipped', autoSkipNote, autoSkipStamp, 'System', // HOD
      'Skipped', autoSkipNote, autoSkipStamp, 'System', // CEO
      'Skipped', autoSkipNote, autoSkipStamp, 'System'  // Accounts
    ]
    : [
      // HOD starts 'Pending' the moment this is submitted; CEO/Accounts
      // stay blank until HOD approves.
      'Pending', '', '', '',
      '', '', '', '',
      '', '', '', ''
    ];

  const row = [
    dmyTime(new Date()),
    userEmail || '',
    user,
    safeStr(payload.invoiceNumber).trim(),
    safeStr(payload.invoiceDate).trim(),
    safeStr(payload.billReceivedBy).trim(),
    vendorName,
    invoiceAmount,
    amountToPay,
    safeStr(payload.paymentDueDate).trim(),
    safeStr(payload.paymentType).trim(),
    safeStr(payload.paymentTerms).trim(),
    safeStr(payload.invoiceFileUrl).trim(),
    safeStr(payload.piFileUrl).trim(),
    department,
    safeStr(payload.ledgerHead).trim(),
    safeStr(payload.sdAmountToBeRefunded).trim(),
    safeStr(payload.sdCalculation).trim(),
    safeStr(payload.cancelledChequeUrl).trim(),
    safeStr(payload.clientEmailConfirmationUrl).trim(),
    safeStr(payload.clientLedgerUrl).trim(),
    safeStr(payload.attachmentsUrl).trim(),
    // Approval columns (HOD/CEO/Accounts status, remarks, date, approver) —
    // see approvalCols above.
    ...approvalCols,
    // Review Link columns (HOD/CEO/Accounts) — filled in later by
    // addRefundEntrySheetWrite once a real rowNum exists; a synthetic Mongo
    // mirror key isn't a real sheet row, so the link can't be minted yet.
    // Left blank for a zero-refund row too — nothing to review, so no link
    // is ever minted for it (see addRefundEntrySheetWrite's own guard).
    '', '', '',
    containerNo,
    safeStr(payload.clientName).trim(),
    safeStr(payload.offLeaseId).trim(),
    '', '', // VR NO, UTR — filled in by Off-Lease Stage 8
    ...(breakdown
      ? [breakdown.bills, breakdown.tds, breakdown.netPayable, breakdown.transport, breakdown.received, breakdown.totalReceived].map(String)
      : ['', '', '', '', '', ''])
  ];

  await appendMongoMirrorRow(REFUNDS_SHEET, row);

  const submittedContainers = splitContainers(containerNo).map((c) => c.trim()).filter(Boolean);
  const submittedLeaseIds = splitContainers(payload.offLeaseId).map((l) => l.trim());

  /* "Billing multiple" batch code — explicit request 2026-12-09. One bulk SD
     Refund covers several containers (Container No / Off-Lease ID are joined
     cells here), and this stamps one shared code on every one of their
     Off-Lease rows so the group stays identifiable and can be re-selected as
     a unit later. No-ops for a single-container bill. Best-effort: a failure
     must never fail the refund itself, exactly like markOffLeaseSdRefund*. */
  try {
    await stampBillingMultipleFast(submittedContainers, submittedLeaseIds, userEmail);
  } catch (e) {
    console.error('[REFUND-BILLING-MULTIPLE] could not stamp batch code:', e?.message || e);
  }

  await enqueueSheetReplay('refunds.addRefundEntrySheetWrite', [row, submittedContainers, submittedLeaseIds], { actor: userEmail });

  return { message: 'SAVED', entry: _mapRow(row, null) };
}

/** The outbox replay target for addRefundEntryFast above (registered in
 *  jobs/outboxRegistry.js) — the real live-Sheets writes only, the row
 *  already saved to its Mongo mirror by the fast path above (never touched
 *  again here — same "next scheduled reconcile cycle corrects any drift"
 *  reasoning offlease.service.js's addToOffLeaseTrackingSheetWrite doc
 *  comment gives for not re-patching an appended row's mirror doc from
 *  inside a replay). */
export async function addRefundEntrySheetWrite(row, submittedContainers, submittedLeaseIds) {
  await _ensureRefundsHeaderWidth();

  // Recomputed from the row itself (not threaded in as an extra argument) so
  // this replay stays self-sufficient — see addRefundEntryFast's own
  // isZeroRefund doc comment for the full reasoning; HOD's status is the
  // tell, already decided durably at submit time.
  const isZeroRefund = safeStr(row[STAGES.hod.statusCol]).trim() === 'Skipped';

  await withSheetLock(REFUNDS_SHEET, async () => {
    /* Append first, create only on failure — same reasoning as every other
       append-only log in this codebase: creating eagerly costs a full
       spreadsheets.get per save. */
    let rowNum;
    try {
      ({ rowNum } = await appendRow(REFUNDS_SHEET, row));
    } catch (e) {
      if (!isMissingSheet(e)) throw e;
      await insertSheetIfMissing(REFUNDS_SHEET, REFUNDS_HEADERS);
      ({ rowNum } = await appendRow(REFUNDS_SHEET, row));
    }

    // A zero-refund row has nothing for HOD to review — no review link, no
    // "pending" notification email (see isZeroRefund's own doc comment).
    if (!isZeroRefund) {
      // Mint + write the HOD review link now that the row number is known —
      // explicit request 2026-10-01 ("without any login the link should be
      // there"), written directly into the sheet, not just emailed.
      const hodLink = _mintRefundReviewLink(rowNum, 'hod');
      if (hodLink) {
        await updateRange(REFUNDS_SHEET, `${colLetter(STAGES.hod.reviewLinkCol)}${rowNum}:${colLetter(STAGES.hod.reviewLinkCol)}${rowNum}`, [[hodLink]]);
        row[STAGES.hod.reviewLinkCol] = hodLink;
      }

      try {
        await _sendRefundStageEmail('pending', 'hod', row, rowNum, { reviewLink: hodLink });
      } catch (e) { console.error('[REFUND-APPROVAL-EMAIL]', e.message); }
    }
  });

  // Off-Lease Stage 6 (SD Refunds) own queue — explicit request 2026-10-05:
  // a container with a refund now raised shouldn't stay listed as pending
  // in Stage 6's own queue (it belongs in Stage 6A/6B instead, same as a
  // submitted Stage 1 record drops out of Stage 1 once it's at 1A).
  // Best-effort inside markOffLeaseSdRefundSubmitted itself — never lets an
  // Off-Lease write failure undo an already-saved refund submission.
  // BUG FOUND AND FIXED 2026-11-21 (explicit report, live on TRIU6681671/
  // MYRU4519115/GESU9563904/SZLU9915829 — "yah stage 7 mai pending dikhega
  // samjhe", confirmed root cause: HOD+Accounts+CEO all genuinely Approved
  // already, but this bill's 4 containers stayed stuck at Stage 6
  // "Submitted" forever): a bulk "Fill one SD Refund form for all"
  // submission (BulkRefundModal) writes ONE joined containerNo/offLeaseId
  // cell covering SEVERAL containers — passing that whole joined string
  // straight to markOffLeaseSdRefundSubmitted (which matches by exact
  // normKey equality against a single OL_SHEET row's own container number)
  // matched NOTHING, so a bulk bill's containers never even got the
  // "Submitted" stamp this way (they got it from somewhere else, or stayed
  // blank) — and the SAME bug in decideRefundApproval below is the one
  // that actually blocked these 4 forever, since nothing ever marks them
  // "Completed" either. Split (addRefundEntryFast above, via splitContainers)
  // the same way every other multi-container cell in this app is split and
  // call once per container, position-matched to its own lease ID — a
  // single-container bill is unaffected (splitting a string with no
  // separator just returns that same string, at index 0).
  // A zero-refund row has nothing to approve — it goes straight to
  // 'Completed' (markOffLeaseSdRefundApproved) instead of the normal
  // 'Submitted' interim stamp, so the container lands directly in Stage
  // 7/8's own queue rather than sitting in 6A/6B/6C. See isZeroRefund's own
  // doc comment above.
  const markStage11 = isZeroRefund
    ? (container, leaseId) => markOffLeaseSdRefundApproved(container, 'SD Refund auto-completed — Amount to Pay is ₹0', leaseId)
    : (container, leaseId) => markOffLeaseSdRefundSubmitted(container, leaseId);

  for (let i = 0; i < submittedContainers.length; i++) {
    try {
      await markStage11(submittedContainers[i], submittedLeaseIds[i] || '');
    } catch (e) { console.error('[REFUND-SUBMIT-OL-MARK]', submittedContainers[i], e?.message || e); }
  }
  // ₹0 refund: there will never be a VR/UTR, so Stage 7 is skipped too and the
  // container goes straight to Stage 8 (explicit request 2026-12-18).
  if (isZeroRefund) await autoSkipZeroRefundPaymentFor(submittedContainers);
}

/**
 * Pushpa-approval-style sequential decision — explicit request 2026-09-30.
 * `stage` is 'hod' | 'ceo' | 'accounts', fixed by which stage's own
 * Approve/Reject button the caller clicked (RefundsPage.jsx), not chosen
 * here. Guarded on that stage's own Status column actually being 'Pending' —
 * the same INVALID_STATE convention decideRenewalApproval uses — so a stale
 * page (already decided by someone else, or not yet this stage's turn)
 * can't silently double-apply or jump the sequence.
 *
 * Live re-read, not the Mongo mirror — this is the write path; see
 * getRefundEntries' own doc comment for why the split exists.
 *
 * `opts.skipPermissionCheck` — set only by decideRefundApprovalViaLink below,
 * for a no-login review-link decision: the signed token (already verified by
 * the caller) IS the authorization there, standing in for a real LMS
 * permission check that has no email to check against. `callerEmail` is
 * still written into the Approver Email column either way — the link path
 * just passes a descriptive label ("HOD (via review link)") instead of a
 * real address.
 */
export async function decideRefundApproval(rowNum, stage, decision, remarks, callerEmail, opts = {}) {
  const cfg = STAGES[stage];
  if (!cfg) throw new AppError(`stage must be one of: ${Object.keys(STAGES).join(', ')}`);
  if (decision !== 'approved' && decision !== 'rejected') throw new AppError('decision must be "approved" or "rejected"');
  // Explicit request 2026-11-13 ("remarks required for approval and reject
  // and send back") — previously only a REJECT needed a reason; the
  // frontend already enforces this (RefundDecisionPanel.jsx), this is the
  // matching server-side guard so the no-login review-link path
  // (decideRefundApprovalViaLink) can't bypass it either.
  if (!safeStr(remarks).trim()) throw new AppError('Remarks are required.');
  if (!opts.skipPermissionCheck) await checkActionPermission(cfg.permission, callerEmail);
  await _ensureRefundsHeaderWidth();

  return withSheetLock(REFUNDS_SHEET, async () => {
    const { rows } = await getSheetData(REFUNDS_SHEET);
    const row = rows[rowNum - 2];
    if (!row) throw notFound(`Refund entry row ${rowNum} not found`);
    // Whose turn it is comes from the SAME chain-of-Approved-statuses logic
    // the frontend uses (_mapRow's currentStage), not a separate literal
    // 'Pending' marker on this one column — BUG FOUND AND FIXED 2026-10-07:
    // a row whose next-stage column was left blank instead of explicitly
    // 'Pending' (e.g. one touched by an older server process mid-rollout)
    // showed the right Approve/Reject screen in the UI (currentStage already
    // treats "blank" the same as "not yet Approved") but then failed here
    // with a false "already decided" — this makes the two checks agree.
    if (_mapRow(row, rowNum).currentStage !== stage) return 'INVALID_STATE';

    // Dynamic next-stage: HOD always hands off to Accounts, CEO (when it
    // runs) is always final, but Accounts hands off to CEO ONLY when this
    // bill's actual SD Amount requires it — see _isCeoRequired/STAGES' own
    // doc comment. Decided here, at decide-time, against the live row just
    // read, never against a stale/cached amount.
    const nextStage = (stage === 'accounts' && !_isCeoRequired(row[8])) ? null : cfg.next;

    const stamp = dmyTime(new Date());
    const status = decision === 'approved' ? 'Approved' : 'Rejected';
    const updates = [
      { range: `'${REFUNDS_SHEET}'!${colLetter(cfg.statusCol)}${rowNum}`, values: [[status]] },
      { range: `'${REFUNDS_SHEET}'!${colLetter(cfg.remarksCol)}${rowNum}`, values: [[remarks || '']] },
      { range: `'${REFUNDS_SHEET}'!${colLetter(cfg.dateCol)}${rowNum}`, values: [[stamp]] },
      { range: `'${REFUNDS_SHEET}'!${colLetter(cfg.approverCol)}${rowNum}`, values: [[callerEmail || '']] }
    ];
    // Approving hands it to the next stage by marking THAT stage 'Pending' —
    // this is the only place that ever happens, so "which stage is
    // actionable" always falls out of reading the Status columns themselves.
    // Mint the next stage's no-login review link now, same moment it becomes
    // actionable — explicit request 2026-10-01 ("as soon as a entry comes in
    // the CO approval there should be a link... in the same manner how is it
    // working right now like if the HOD approval is done only then it will
    // be added in the C approval").
    // Auto-skip remark — explicit request 2026-10-07: when Accounts approves
    // a bill whose Amount to Pay is at/below the threshold, CEO is skipped
    // entirely, and that must be system-recorded (status + remark), not left
    // looking like CEO simply never got to it. System-generated, never typed
    // by a user.
    const CEO_SKIP_REMARK = `CEO approval automatically skipped because Amount to Pay is ₹${CEO_APPROVAL_THRESHOLD.toLocaleString('en-IN')} or below.`;
    const isCeoSkip = stage === 'accounts' && decision === 'approved' && !nextStage;

    let nextLink = null;
    if (decision === 'approved' && nextStage) {
      updates.push({ range: `'${REFUNDS_SHEET}'!${colLetter(STAGES[nextStage].statusCol)}${rowNum}`, values: [['Pending']] });
      nextLink = _mintRefundReviewLink(rowNum, nextStage);
      if (nextLink) {
        updates.push({ range: `'${REFUNDS_SHEET}'!${colLetter(STAGES[nextStage].reviewLinkCol)}${rowNum}`, values: [[nextLink]] });
      }
    } else if (isCeoSkip) {
      updates.push({ range: `'${REFUNDS_SHEET}'!${colLetter(STAGES.ceo.statusCol)}${rowNum}`, values: [['Skipped']] });
      updates.push({ range: `'${REFUNDS_SHEET}'!${colLetter(STAGES.ceo.remarksCol)}${rowNum}`, values: [[CEO_SKIP_REMARK]] });
      updates.push({ range: `'${REFUNDS_SHEET}'!${colLetter(STAGES.ceo.dateCol)}${rowNum}`, values: [[stamp]] });
      updates.push({ range: `'${REFUNDS_SHEET}'!${colLetter(STAGES.ceo.approverCol)}${rowNum}`, values: [['System']] });
    }

    await batchUpdateValues(updates);
    await patchMongoMirrorRow(REFUNDS_SHEET, rowNum, updates);

    // Overlay what was just written onto the pre-write row read above, so the
    // notification email reflects the just-applied decision, not the stale
    // snapshot — same overlay technique offlease.service.js's stage-1
    // notification block and expiry.service.js use for the same reason.
    const updatedRow = row.slice();
    updatedRow[cfg.statusCol] = status;
    updatedRow[cfg.remarksCol] = remarks || '';
    updatedRow[cfg.dateCol] = stamp;
    updatedRow[cfg.approverCol] = callerEmail || '';
    if (decision === 'approved' && nextStage) {
      updatedRow[STAGES[nextStage].statusCol] = 'Pending';
      if (nextLink) updatedRow[STAGES[nextStage].reviewLinkCol] = nextLink;
    } else if (isCeoSkip) {
      updatedRow[STAGES.ceo.statusCol] = 'Skipped';
      updatedRow[STAGES.ceo.remarksCol] = CEO_SKIP_REMARK;
      updatedRow[STAGES.ceo.dateCol] = stamp;
      updatedRow[STAGES.ceo.approverCol] = 'System';
    }

    try {
      if (decision === 'rejected') {
        await _sendRefundStageEmail('rejected', stage, updatedRow, rowNum, { remarks });
      } else if (nextStage) {
        await _sendRefundStageEmail('pending', nextStage, updatedRow, rowNum, { reviewLink: nextLink });
      } else {
        await _sendRefundStageEmail('completed', stage, updatedRow, rowNum);
      }
    } catch (e) { console.error('[REFUND-APPROVAL-EMAIL]', e.message); }

    // Off-Lease Stage 6 (SD Refunds) unblock — explicit request 2026-10-01.
    // `!nextStage` means this WAS the final required stage for this bill's
    // amount bracket (Accounts, when CEO isn't required; CEO, when it is)
    // and it just got approved — only then is the refund actually done.
    // Best-effort inside markOffLeaseSdRefundApproved itself — never lets an
    // Off-Lease write failure undo an already-recorded approval.
    if (decision === 'approved' && !nextStage) {
      const containerNo = safeStr(updatedRow[CONTAINER_NO_COL]).trim();
      // offLeaseId threaded through 2026-11-04 (see markOffLeaseSdRefundApproved's
      // own doc comment) — a container number alone can match more than one
      // Off-Lease Tracking row.
      // BUG FOUND AND FIXED 2026-11-21 (explicit report, "yah stage 7 mai
      // pending dikhega samjhe", confirmed root cause: a bulk bill's
      // containerNo/offLeaseId are ONE joined cell — passing that whole
      // string to markOffLeaseSdRefundApproved (exact single-row match)
      // matched nothing, so EVERY container on a bulk-approved bill stayed
      // stuck at Stage 6 "Submitted" forever, never flipping to "Completed"
      // even once HOD+Accounts+CEO were all genuinely Approved — confirmed
      // live on TRIU6681671/MYRU4519115/GESU9563904/SZLU9915829. Same
      // splitContainers fix as markOffLeaseSdRefundSubmitted's own call
      // site above; a single-container bill is unaffected.
      const approvedContainers = splitContainers(containerNo).map((c) => c.trim()).filter(Boolean);
      const approvedLeaseIds = splitContainers(updatedRow[OFFLEASE_ID_COL]).map((l) => l.trim());
      for (let i = 0; i < approvedContainers.length; i++) {
        try {
          await markOffLeaseSdRefundApproved(approvedContainers[i], `SD Refund approved by ${callerEmail || cfg.label}`, approvedLeaseIds[i] || '');
        } catch (e) { console.error('[REFUND-APPROVE-OL-MARK]', approvedContainers[i], e?.message || e); }
      }
    }

    return 'OK';
  });
}

/**
 * MONGO-FIRST — explicit report 2026-11-18 ("this issue I am facing again
 * and again... the user should not be able to see this error, they can
 * submit and move ahead... whatever sheets whenever sheets API is hit for
 * any other feature as well... it should add the data afterwards"), live on
 * an HOD decision hitting a Sheets quota error. Same Mongo-first + outbox-
 * replay pattern this codebase already uses elsewhere (e.g. offlease
 * .service.js's saveOffLeaseApprovalActionFast, offleaseRemarks.service.js's
 * addOffLeaseRemark — see outbox.service.js's own header comment for the
 * design) — an HOD/Accounts/CEO decision was the one Refunds action that
 * never got it; see the new functions below.
 *
 * Re-derives the EXACT SAME `updates` array decideRefundApproval builds —
 * not a second guess at it — from the Mongo mirror row instead of a live
 * read, patches that mirror directly, and queues a replay of the real,
 * unchanged decideRefundApproval to do the actual live-Sheets write (plus
 * its own email notification and Off-Lease Stage 6 unlock) once Sheets is
 * reachable. The guard check (`currentStage !== stage` -> INVALID_STATE)
 * runs against the Mongo row here; the replay re-validates against the LIVE
 * row when it actually runs, same double-check the Off-Lease Fast functions
 * already rely on — the Mongo-ahead state here never short-circuits that.
 */
export async function decideRefundApprovalFast(rowNum, stage, decision, remarks, callerEmail, opts = {}) {
  const cfg = STAGES[stage];
  if (!cfg) throw new AppError(`stage must be one of: ${Object.keys(STAGES).join(', ')}`);
  if (decision !== 'approved' && decision !== 'rejected') throw new AppError('decision must be "approved" or "rejected"');
  if (!safeStr(remarks).trim()) throw new AppError('Remarks are required.');
  // DATA_SOURCE=central: no mirror/outbox split — run the authoritative write directly.
  if (isCentral()) return decideRefundApproval(rowNum, stage, decision, remarks, callerEmail, opts);
  if (!opts.skipPermissionCheck) await checkActionPermission(cfg.permission, callerEmail);

  const docs = await getMongoRowsWithKeys(REFUNDS_SHEET);
  const found = docs.find((d) => d.key === `row_${rowNum - 2}`);
  if (!found) throw notFound(`Refund entry row ${rowNum} not found`);
  const row = found.row;
  if (_mapRow(row, rowNum).currentStage !== stage) return 'INVALID_STATE';

  const nextStage = (stage === 'accounts' && !_isCeoRequired(row[8])) ? null : cfg.next;
  const stamp = dmyTime(new Date());
  const status = decision === 'approved' ? 'Approved' : 'Rejected';
  const updates = [
    { range: `'${REFUNDS_SHEET}'!${colLetter(cfg.statusCol)}${rowNum}`, values: [[status]] },
    { range: `'${REFUNDS_SHEET}'!${colLetter(cfg.remarksCol)}${rowNum}`, values: [[remarks || '']] },
    { range: `'${REFUNDS_SHEET}'!${colLetter(cfg.dateCol)}${rowNum}`, values: [[stamp]] },
    { range: `'${REFUNDS_SHEET}'!${colLetter(cfg.approverCol)}${rowNum}`, values: [[callerEmail || '']] }
  ];
  // Same CEO-skip/next-stage-unlock bookkeeping decideRefundApproval writes
  // — see that function's own doc comment for why. Review links are minted
  // by the REPLAY instead of here: _mintRefundReviewLink's token is only as
  // good as env.refundReviewSecret being set, and the live sheet cell is
  // what the email notification (also sent by the replay) actually points
  // to — nothing reads this one from Mongo before the replay runs anyway.
  const CEO_SKIP_REMARK = `CEO approval automatically skipped because Amount to Pay is ₹${CEO_APPROVAL_THRESHOLD.toLocaleString('en-IN')} or below.`;
  const isCeoSkip = stage === 'accounts' && decision === 'approved' && !nextStage;
  if (decision === 'approved' && nextStage) {
    updates.push({ range: `'${REFUNDS_SHEET}'!${colLetter(STAGES[nextStage].statusCol)}${rowNum}`, values: [['Pending']] });
  } else if (isCeoSkip) {
    updates.push({ range: `'${REFUNDS_SHEET}'!${colLetter(STAGES.ceo.statusCol)}${rowNum}`, values: [['Skipped']] });
    updates.push({ range: `'${REFUNDS_SHEET}'!${colLetter(STAGES.ceo.remarksCol)}${rowNum}`, values: [[CEO_SKIP_REMARK]] });
    updates.push({ range: `'${REFUNDS_SHEET}'!${colLetter(STAGES.ceo.dateCol)}${rowNum}`, values: [[stamp]] });
    updates.push({ range: `'${REFUNDS_SHEET}'!${colLetter(STAGES.ceo.approverCol)}${rowNum}`, values: [['System']] });
  }

  // MONGO FIRST — the decision is durable the instant this line completes,
  // regardless of Sheets' own quota state. Every reader of this entry
  // (RefundsPage, the Off-Lease Stage 6A/6B/6C panels) already reads the
  // Mongo mirror, not live Sheets, so this is already the real answer for
  // them from here on.
  await patchMongoMirrorRow(REFUNDS_SHEET, rowNum, updates);
  await enqueueSheetReplay('refunds.decideRefundApproval', [rowNum, stage, decision, remarks, callerEmail, opts], { actor: callerEmail });

  return 'OK';
}

/**
 * "Send Back" — explicit request 2026-11-13, a separate action from Reject:
 * Reject is final/closed (this bill stays rejected, no resubmission path).
 * Send Back ends THIS bill the same way (status 'Sent Back', terminal — see
 * _mapRow's own isTerminal), but ALSO resets the Off-Lease container's own
 * Stage 6 (SD Refunds) status back to blank via markOffLeaseSdRefundRejected
 * (same reset helper Reject deliberately does NOT call), so it reappears in
 * Stage 6's pending queue for a corrected bill to be resubmitted — confirmed
 * live on MYRU4519115/OF0020 ("add the send back button click the send back
 * and move stage 6"). Remarks are required, same as Approve/Reject (see
 * decideRefundApproval's own guard, same request).
 */
export async function decideRefundSendBack(rowNum, stage, remarks, callerEmail, opts = {}) {
  const cfg = STAGES[stage];
  if (!cfg) throw new AppError(`stage must be one of: ${Object.keys(STAGES).join(', ')}`);
  if (!safeStr(remarks).trim()) throw new AppError('Remarks are required.');
  if (!opts.skipPermissionCheck) await checkActionPermission(cfg.permission, callerEmail);
  await _ensureRefundsHeaderWidth();

  return withSheetLock(REFUNDS_SHEET, async () => {
    const { rows } = await getSheetData(REFUNDS_SHEET);
    const row = rows[rowNum - 2];
    if (!row) throw notFound(`Refund entry row ${rowNum} not found`);
    if (_mapRow(row, rowNum).currentStage !== stage) return 'INVALID_STATE';

    /* The moment the approver actually clicked, from the Fast path via
       opts (which this replay already carries). Without it the sheet is
       stamped whenever the outbox drains while the Mongo mirror already
       holds the real moment — two different dates for one send-back. Falls
       back to now for a direct caller, and for anything queued before
       2026-12-14. */
    const sentBackAt = _resolveStampAt(opts.sentBackAtIso);
    const stamp = dmyTime(sentBackAt);
    const status = 'Sent Back';
    const updates = [
      { range: `'${REFUNDS_SHEET}'!${colLetter(cfg.statusCol)}${rowNum}`, values: [[status]] },
      { range: `'${REFUNDS_SHEET}'!${colLetter(cfg.remarksCol)}${rowNum}`, values: [[remarks]] },
      { range: `'${REFUNDS_SHEET}'!${colLetter(cfg.dateCol)}${rowNum}`, values: [[stamp]] },
      { range: `'${REFUNDS_SHEET}'!${colLetter(cfg.approverCol)}${rowNum}`, values: [[callerEmail || '']] }
    ];
    await batchUpdateValues(updates);
    await patchMongoMirrorRow(REFUNDS_SHEET, rowNum, updates);

    const updatedRow = row.slice();
    updatedRow[cfg.statusCol] = status;
    updatedRow[cfg.remarksCol] = remarks;
    updatedRow[cfg.dateCol] = stamp;
    updatedRow[cfg.approverCol] = callerEmail || '';

    try {
      await _sendRefundStageEmail('sentback', stage, updatedRow, rowNum, { remarks });
    } catch (e) { console.error('[REFUND-APPROVAL-EMAIL]', e.message); }

    // Same splitContainers fix as the submitted/approved call sites above —
    // see decideRefundApproval's own BUG FOUND AND FIXED comment for the
    // full history; this is the same bug's third occurrence (Send Back).
    const containerNo = safeStr(updatedRow[CONTAINER_NO_COL]).trim();
    const sentBackContainers = splitContainers(containerNo).map((c) => c.trim()).filter(Boolean);
    const sentBackLeaseIds = splitContainers(updatedRow[OFFLEASE_ID_COL]).map((l) => l.trim());
    for (let i = 0; i < sentBackContainers.length; i++) {
      try {
        await markOffLeaseSdRefundRejected(sentBackContainers[i], sentBackLeaseIds[i] || '');
      } catch (e) { console.error('[REFUND-SENDBACK-OL-MARK]', sentBackContainers[i], e?.message || e); }

      /* One entry per container on the bill — a refund bill can cover
         several, and each is individually pushed back into Stage 6, so
         each needs the date on its own history. Best-effort like every
         other call to this: a send-back already written to the sheet must
         never be undone by a logging failure. */
      try {
        await addMoveHistoryEntry({
          containerNo: sentBackContainers[i],
          leaseId: sentBackLeaseIds[i] || '',
          clientName: '',
          event: 'SENT_BACK',
          reason: `SD Refund Send Back (${stage})`,
          commentType: '',
          remarks,
          date: '',
          fromStage: `SD Refunds · ${stage}`,
          toStage: 'Stage 6 · SD Refunds',
          by: callerEmail,
          at: sentBackAt
        });
      } catch (e) { console.error('[REFUND-SENDBACK-HISTORY]', sentBackContainers[i], e?.message || e); }
    }

    return 'OK';
  });
}

/** MONGO-FIRST counterpart of decideRefundSendBack — same pattern and same
 *  reasoning as decideRefundApprovalFast above; this one has no CEO-skip or
 *  next-stage branching to re-derive, just the 4-field status/remarks/date/
 *  approver write. */
export async function decideRefundSendBackFast(rowNum, stage, remarks, callerEmail, opts = {}) {
  const cfg = STAGES[stage];
  if (!cfg) throw new AppError(`stage must be one of: ${Object.keys(STAGES).join(', ')}`);
  if (!safeStr(remarks).trim()) throw new AppError('Remarks are required.');
  if (isCentral()) return decideRefundSendBack(rowNum, stage, remarks, callerEmail, opts);
  if (!opts.skipPermissionCheck) await checkActionPermission(cfg.permission, callerEmail);

  const docs = await getMongoRowsWithKeys(REFUNDS_SHEET);
  const found = docs.find((d) => d.key === `row_${rowNum - 2}`);
  if (!found) throw notFound(`Refund entry row ${rowNum} not found`);
  if (_mapRow(found.row, rowNum).currentStage !== stage) return 'INVALID_STATE';

  // The real moment of the send-back — carried to the replay in opts below.
  const sentBackAt = new Date();
  const stamp = dmyTime(sentBackAt);
  const updates = [
    { range: `'${REFUNDS_SHEET}'!${colLetter(cfg.statusCol)}${rowNum}`, values: [['Sent Back']] },
    { range: `'${REFUNDS_SHEET}'!${colLetter(cfg.remarksCol)}${rowNum}`, values: [[remarks]] },
    { range: `'${REFUNDS_SHEET}'!${colLetter(cfg.dateCol)}${rowNum}`, values: [[stamp]] },
    { range: `'${REFUNDS_SHEET}'!${colLetter(cfg.approverCol)}${rowNum}`, values: [[callerEmail || '']] }
  ];
  await patchMongoMirrorRow(REFUNDS_SHEET, rowNum, updates);
  /* sentBackAtIso rides inside opts, which this replay already carries —
     no signature change, and an older deployment ignores the unknown key
     and stamps at replay time exactly as it does today. */
  await enqueueSheetReplay('refunds.decideRefundSendBack', [rowNum, stage, remarks, callerEmail, { ...opts, sentBackAtIso: sentBackAt.toISOString() }], { actor: callerEmail });

  return 'OK';
}

/**
 * No-login read for the review page (RefundReviewPage.jsx) — verifies the
 * signed token, then live-reads the row exactly like the session-authenticated
 * path above (same write-path convention: fresh read, not the Mongo mirror,
 * since a decision may follow immediately after).
 */
/** Mongo-first — explicit report 2026-11-05 (live, on the no-login review
 *  page: "Google Sheets API rate limit was hit"): this used to read the live
 *  sheet (getSheetData) on every single open of a review link, hitting the
 *  same shared Sheets quota every other live read in this app already
 *  avoids. Reads the Mongo mirror instead, matching it by the row's own
 *  `row_N` key (getMongoRowsWithKeys) rather than positional array index —
 *  getSheetDataFromMongo's own plain array is NOT safe for this (see that
 *  function's header comment: Mongo's find() order isn't guaranteed to match
 *  sheet position), and rowNum here comes from the signed link token, so it
 *  must resolve the exact same row every time. */
export async function getRefundEntryForReview(rowNum, stage, token) {
  const cfg = STAGES[stage];
  if (!cfg) throw new AppError(`stage must be one of: ${Object.keys(STAGES).join(', ')}`);
  _verifyRefundReviewToken(token, rowNum, stage);

  const wantKey = `row_${rowNum - 2}`;
  const found = (await getMongoRowsWithKeys(REFUNDS_SHEET)).find((r) => r.key === wantKey);
  if (!found) throw notFound(`Refund entry row ${rowNum} not found`);
  const entry = _mapRow(found.row, rowNum);
  await _attachRepairCost([entry]);
  return entry;
}

/**
 * No-login decision for the review page — the verified token IS the
 * authorization (see decideRefundApproval's opts.skipPermissionCheck doc
 * comment above), so this never calls checkActionPermission.
 */
export async function decideRefundApprovalViaLink(rowNum, stage, decision, remarks, token) {
  const cfg = STAGES[stage];
  if (!cfg) throw new AppError(`stage must be one of: ${Object.keys(STAGES).join(', ')}`);
  _verifyRefundReviewToken(token, rowNum, stage);
  // 'sentback' (request 2026-12-23): the bill goes back to Stage 6 for correction — see decideRefundSendBack.
  if (decision === 'sentback') return decideRefundSendBackFast(rowNum, stage, remarks, `${cfg.label} (via review link)`, { skipPermissionCheck: true });
  return decideRefundApprovalFast(rowNum, stage, decision, remarks, `${cfg.label} (via review link)`, { skipPermissionCheck: true });
}

// Points at the dedicated approval page (RefundsApprovalPage.jsx), not the
// plain Refunds submission page — explicit request 2026-09-30 ("refund
// approval new tab and show navigation"), same "separate approval page"
// split as Renew & Document / Renew Approval Pending.
const REFUND_EMAIL_APP_URL = 'https://lease.crystalgrp.xyz/refunds-approval';

/** Colored pill matching the "Level/Status/Timestamp/Comment" Approval
 *  Status table the user asked to match — explicit request 2026-09-30
 *  ("show approval status, show all data"). */
function _approvalStatusPill(status) {
  const s = (status || '').trim();
  if (s === 'Approved') return '<span style="display:inline-block;padding:3px 10px;border-radius:12px;background:#dcfce7;color:#16a34a;font-weight:bold;font-size:12px;">&#9989; Approved</span>';
  if (s === 'Rejected') return '<span style="display:inline-block;padding:3px 10px;border-radius:12px;background:#fee2e2;color:#dc2626;font-weight:bold;font-size:12px;">&#10060; Rejected</span>';
  if (s === 'Pending') return '<span style="display:inline-block;padding:3px 10px;border-radius:12px;background:#fef3c7;color:#b45309;font-weight:bold;font-size:12px;">&#9203; Pending</span>';
  // "Skipped" — explicit request 2026-10-07, for CEO on a bill whose amount
  // is at/below the threshold, rather than leaving that row looking like an
  // indefinitely-stuck "—".
  if (s === 'Skipped') return '<span style="display:inline-block;padding:3px 10px;border-radius:12px;background:#f1f5f9;color:#64748b;font-weight:bold;font-size:12px;">Skipped</span>';
  return '<span style="display:inline-block;padding:3px 10px;border-radius:12px;background:#f1f5f9;color:#64748b;font-weight:bold;font-size:12px;">&mdash;</span>';
}

/** One shared sender for all three "pending your approval" emails plus the
 *  rejection and final-completion notices — same vertical-table HTML
 *  convention as expiry.service.js's _sendRenewalApprovalRequestEmail /
 *  _sendRenewalRejectionEmail, PLUS an "Approval Status" table (Level/
 *  Status/Timestamp/Comment per stage) matching the reference design given
 *  2026-09-30. Shows every field on the bill, not a subset — same request.
 *  Every recipient is APPROVAL_NOTIFY_EMAIL for now (see that constant's own
 *  comment). */
async function _sendRefundStageEmail(kind, stage, row, rowNum, extra = {}) {
  const entry = _mapRow(row, null);
  const stageLabel = STAGES[stage]?.label || stage;
  /* Deep link straight to this entry's review view, pre-selected to the
   * stage that actually needs to act — explicit request 2026-09-30 ("click
   * the link then... open only all data and remarks and approval and
   * reject"). Only meaningful for 'pending' (an action is actually waiting);
   * rejected/completed link to the plain page, nothing left to decide.
   *
   * Prefers extra.reviewLink (the no-login signed link minted alongside this
   * stage going Pending — explicit request 2026-10-01) and only falls back
   * to the old session-required deep link when REFUND_REVIEW_SECRET is unset
   * (see env.js's comment on that var's graceful-degradation convention). */
  const actionUrl = extra.reviewLink
    ? extra.reviewLink
    : kind === 'pending' && rowNum
      ? `${REFUND_EMAIL_APP_URL}?rowNum=${rowNum}&stage=${stage}`
      : REFUND_EMAIL_APP_URL;
  const fields = [
    ['User', entry.user],
    ['Invoice Number', entry.invoiceNumber],
    ['Invoice Date', entry.invoiceDate || '-'],
    ['Bill Received By', entry.billReceivedBy || '-'],
    ['Vendor Name', entry.vendorName],
    ['Invoice Amount', entry.invoiceAmount],
    ['Amount to Pay', entry.amountToPay],
    ['Payment Due Date', entry.paymentDueDate || '-'],
    ['Payment Type', entry.paymentType || '-'],
    ['Payment Terms', entry.paymentTerms || '-'],
    ['Invoice File', entry.invoiceFileUrl || '-'],
    ['PI', entry.piFileUrl || '-'],
    ['Department', entry.department],
    ['Ledger Head', entry.ledgerHead || '-'],
    ['SD Amount to be Refunded', entry.sdAmountToBeRefunded || '-'],
    ...(entry.totalBillsInvoice ? [['Total Bills Invoice', entry.totalBillsInvoice], ['TDS Deducted', entry.tdsDeducted || '0'], ['Net Payable', entry.netPayable], ['Transport', entry.transport || '0'], ['Total Invoice Received', entry.totalInvoiceReceived || '0'], ['Total Received', entry.totalReceived]] : []),
    ['SD Calculation', entry.sdCalculation || '-'],
    ['Cancelled Cheque', entry.cancelledChequeUrl || '-'],
    ['Client Email Confirmation', entry.clientEmailConfirmationUrl || '-'],
    ['Client Ledger', entry.clientLedgerUrl || '-'],
    ['Attachments', entry.attachmentsUrl || '-'],
    ['Submitted By', entry.userEmail]
  ];

  // REWORKED 2026-10-07: HOD -> Accounts -> CEO order, CEO row marked
  // "Skipped" (rather than left looking perpetually "Pending") for a bill
  // whose amount doesn't call for it — see entry.ceoRequired. Once Accounts
  // actually approves such a bill, decideRefundApproval writes 'Skipped' +
  // the system remark straight into entry.ceoStatus/ceoRemarks; before that
  // point (still at HOD/Accounts), those columns are still blank, so this
  // falls back to a generic explanatory line.
  const approvalRows = [
    ['HOD', entry.hodStatus, entry.hodDate, entry.hodRemarks],
    ['Accounts', entry.accountsStatus, entry.accountsDate, entry.accountsRemarks],
    entry.ceoRequired
      ? ['CEO', entry.ceoStatus, entry.ceoDate, entry.ceoRemarks]
      : ['CEO', 'Skipped', entry.ceoDate || '-', entry.ceoRemarks || `Amount to Pay is ₹${CEO_APPROVAL_THRESHOLD.toLocaleString('en-IN')} or below`]
  ];
  const requiredStageLabels = ['HOD', 'Accounts', ...(entry.ceoRequired ? ['CEO'] : [])].join(', ');

  let subject, intro;
  if (kind === 'pending') {
    subject = `Refund Approval Needed (${stageLabel}) – ${entry.invoiceNumber || 'Unknown Invoice'}`;
    intro = `A refund bill needs ${stageLabel} approval in the Refunds page.`;
  } else if (kind === 'rejected') {
    subject = `Refund Rejected (${stageLabel}) – ${entry.invoiceNumber || 'Unknown Invoice'}`;
    intro = `${stageLabel} rejected this refund bill.${extra.remarks ? ` Remarks: ${extra.remarks}` : ''}`;
  } else if (kind === 'sentback') {
    subject = `Refund Sent Back (${stageLabel}) – ${entry.invoiceNumber || 'Unknown Invoice'}`;
    intro = `${stageLabel} sent this refund bill back — Off-Lease Stage 6 (SD Refunds) is now pending again for a corrected resubmission.${extra.remarks ? ` Remarks: ${extra.remarks}` : ''}`;
  } else {
    subject = `Refund Fully Approved – ${entry.invoiceNumber || 'Unknown Invoice'}`;
    intro = `This refund bill has been approved at every required stage for its amount (${requiredStageLabels}).`;
  }

  const th = (s) => `<td style="padding:8px 12px;border:1px solid #ddd;background:#f4f4f4;font-weight:bold;font-size:13px;white-space:nowrap;">${s}</td>`;
  const isUrl = (s) => /^https?:\/\//i.test(String(s || ''));
  const td = (s) => `<td style="padding:8px 12px;border:1px solid #ddd;font-size:13px;">${s && s !== '-' ? (isUrl(s) ? `<a href="${s}">${s}</a>` : s) : '-'}</td>`;

  const ath = (s) => `<th style="padding:10px 14px;border:1px solid #ddd;background:#1e3a8a;color:#fff;font-size:12.5px;text-align:left;">${s}</th>`;
  const atd = (s) => `<td style="padding:10px 14px;border:1px solid #ddd;font-size:13px;">${s || '-'}</td>`;
  const approvalTableHtml = `
    <h3 style="font-family:Arial,sans-serif;margin:20px 0 8px;">Approval Status</h3>
    <table style="border-collapse:collapse;font-family:Arial,sans-serif;">
      <tr>${ath('Level')}${ath('Status')}${ath('Timestamp')}${ath('Comment')}</tr>
      ${approvalRows.map(([level, status, date, remarks]) => `<tr>${atd(level)}<td style="padding:10px 14px;border:1px solid #ddd;">${_approvalStatusPill(status)}</td>${atd(date || '-')}${atd(remarks || '-')}</tr>`).join('')}
    </table>
  `;
  const approvalTableText = 'Approval Status:\n'
    + approvalRows.map(([level, status, date, remarks]) => `  ${level}: ${status || 'Not yet reached'} | ${date || '-'} | ${remarks || '-'}`).join('\n') + '\n';

  const body = `${intro}\n\n` + fields.map(([label, val]) => `${label}: ${val || '-'}`).join('\n') + '\n\n' + approvalTableText
    + `\nReview & take action: ${actionUrl}\n`;
  const html = `
    <p>${intro}</p>
    <table style="border-collapse:collapse;font-family:Arial,sans-serif;">
      ${fields.map(([label, val]) => `<tr>${th(label)}${td(val)}</tr>`).join('')}
    </table>
    ${approvalTableHtml}
    <p style="margin-top:20px;">
      <a href="${actionUrl}" style="display:inline-block;padding:12px 24px;background:#1e3a8a;color:#fff;border-radius:6px;text-decoration:none;font-family:Arial,sans-serif;font-weight:bold;">Review &amp; Take Action &rarr;</a>
    </p>
  `;

  await sendMail({ to: APPROVAL_NOTIFY_EMAIL, subject, body, html });
  console.log(`[REFUND-APPROVAL-EMAIL] ${kind}/${stage} sent for ${entry.invoiceNumber}`);
}
