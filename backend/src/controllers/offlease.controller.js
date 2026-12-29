import * as offLeaseService from '../services/offlease.service.js';
import * as refundsService from '../services/refunds.service.js';
import * as stage9Service from '../services/stage9.service.js';
import * as remarksService from '../services/offleaseRemarks.service.js';
import { getMoveHistory } from '../services/offleaseMoveHistory.service.js';
import * as stage8Service from '../services/stage8.service.js';
import * as stage3FormService from '../services/stage3Form.service.js';
import * as slaService from '../services/offleaseSla.service.js';
import { getOffLeaseEfficiencyReport } from '../services/offleaseEfficiency.service.js';
import { getOffLeaseTatReport } from '../services/offLeaseTatTracking.service.js';
import { assertRolesAdmin } from '../services/roles.service.js';
import { notFound, AppError } from '../utils/AppError.js';
import { isRateOrAmountHeader } from '../utils/isRateOrAmountHeader.js';
import { remarkDaysForStage, REMARK_RULE_START, todayKey } from '../utils/remarkDays.js';

/* ---- Core 8-stage pipeline ---- */

/** Internal stage 6 — the tab shown as "Stage 2 (Transportation)". Read-only,
 *  and the only stage enriched from the external FMS STAGE-8 sheet. */
const STAGE2_INTERNAL = 6;

/** Internal stage 7 — the tab shown as "Stage 3 (Gate In)". */
const STAGE3_INTERNAL = 7;

/** Internal stage 3 — the tab shown as "Stage 4 (Inspection Checklist)". */
const INSPECTION_INTERNAL = 3;

/** Internal stage 5 — the tab shown as "Stage 5 (Billing Reconciliation)". */
const BILLING_INTERNAL = 5;

/** Cache/disk-only read (see stage3Form.service.js) — cheap enough to always
 *  resolve, needed by every stage from Gate In onward. Container -> its
 *  Stage 3 form rows; resolved per-row against that row's OWN client inside
 *  offlease.service.js (see pickGateFormForClient's doc comment for why a
 *  container number alone can resolve to the wrong client's gate event). */
function gateFormIndex() {
  return stage3FormService.getGateFormIndexSync();
}

export async function getData(req, res) {
  const stage = parseInt(req.query.stage, 10);

  /* A STAGE-10 site delivery completes the Stage 2 transport leg and releases
     the container into Stage 3 — and Transportation has no status column of
     its own to fill, so Inspection/Billing's bypass gate (transportDone in
     getOffLeaseData) needs this signal too, not just Transportation/Gate In
     themselves: without it here, every container whose Transportation only
     ever completed via this delivery signal (the normal case — that column
     is "unfillable" by design) failed transportDone and vanished from the
     Inspection queue entirely, while the tab badge (getStageCounts, which
     always fetches this) still showed the correct count. Reads from cache,
     so fetching it for four stages instead of two costs nothing. */
  let deliveredKeys;
  if ([STAGE2_INTERNAL, STAGE3_INTERNAL, INSPECTION_INTERNAL, BILLING_INTERNAL].includes(stage)) {
    try {
      deliveredKeys = await stage8Service.getDeliveredKeys();
    } catch (e) {
      deliveredKeys = undefined;   // unresolvable -> queues behave as before
    }
  }

  /* Gate In (Stage 3) has no form left to fill its own status column, and
     Inspection (Stage 4) / Billing (Stage 5) both need to know its result —
     see offlease.service.js's getOffLeaseData doc comment. */
  const gfIndex = [STAGE3_INTERNAL, INSPECTION_INTERNAL, BILLING_INTERNAL].includes(stage)
    ? gateFormIndex()
    : undefined;

  /* ?filter=hold — Stage 1's own Hold view (see getOffLeaseData's doc
     comment on that branch). Meaningless for every other stage; harmless to
     pass through unconditionally since getOffLeaseData only reads it when
     stage === 1. */
  const data = await offLeaseService.getOffLeaseData(stage, { deliveredKeys, gateFormIndex: gfIndex, filter: req.query.filter }, req.user);
  if (stage === STAGE2_INTERNAL) await stage8Service.enrichWithStage8Movements(data);

  /* TAT per row — how long this container has been waiting AT THIS STAGE
     against its budget. Additive: a failure must not cost the caller its list. */
  try {
    await offLeaseService.attachStageTat(data, stage);
  } catch (e) {
    console.error('[OL-TAT]', e?.message || e);
  }

  res.json(data);
}

/**
 * GET /api/offlease/stage-counts — pending count per stage, for the tab badges.
 *
 * Computed by running the SAME queue logic each tab uses, rather than counting
 * "current stage" from the dashboard: the two differ once the STAGE-10
 * delivery release is applied, and a badge that disagrees with the list it
 * labels is worse than no badge.
 */
export async function getStageCounts(req, res) {
  const { counts, approval, inspectionApproval } = await offLeaseService.getOffLeaseStageCounts(req.user);
  res.json({ counts: { ...counts, approval, inspectionApproval } });
}

export async function getStageDetail(req, res) {
  const stage = parseInt(req.params.stage, 10);
  // ?rn= (item._rowNum from whichever list this was opened from) — Container
  // No is not unique in Off-Lease Tracking (see _resolveOlRow's doc comment
  // in offlease.service.js), so without it this can silently pre-fill a
  // different lease's data for the same container.
  const rowNum = req.query.rn ? parseInt(req.query.rn, 10) : undefined;
  const detail = await offLeaseService.getOffLeaseStageDetail(req.params.containerNo, stage, req.user, rowNum);
  if (stage === 5) console.log('[DEBUG-4.5-STAGE5]', req.params.containerNo, rowNum, 'fcTableLen=', (detail._finalConfirmationTable || []).length, 'fcStatus=', JSON.stringify(detail._finalConfirmationStatus));

  /* Billing Reconciliation needs the transport cost (STAGE-9 Freight Cost)
     and the inspection/repair estimate (Gate-In form's "Estimated repair
     budget") in front of the person reconciling — both are already fetched
     elsewhere in the app but never surfaced HERE, where the reconciliation
     actually happens, so this was manual lookup across two other screens.
     Best-effort: a read failure must not take the whole form down over a
     reference figure. */
  if (stage === BILLING_INTERNAL) {
    try {
      const fms = await stage8Service.getFmsForContainer(req.params.containerNo, detail.col_5);
      const freight = fms?.transport?.fields?.find(([label]) => /freight cost/i.test(label));
      detail._transportCost = freight ? freight[1] : null;
    } catch (e) { detail._transportCost = undefined; }

    /* Prefer the Inspection Checklist's own numeric Estimate Value total
       (detail._inspectionEstimateTotal, set in getOffLeaseStageDetail from
       this row's own checklist columns) over the Gate-In form's free-text
       guess — that field is typed by depot staff and reads "NA" for the
       overwhelming majority of containers even when the checklist itself has
       real, itemised repair estimates recorded. Only fall back to the form
       when the checklist has nothing usable. */
    if (detail._inspectionEstimateTotal != null) {
      detail._inspectionCost = detail._inspectionEstimateTotal;
    } else {
      try {
        const gf = stage3FormService.getGateFormForContainer(req.params.containerNo, detail.col_5);
        detail._inspectionCost = gf?.repairBudget ?? null;
      } catch (e) { detail._inspectionCost = undefined; }
    }

    /* Transportation Invoice ("Invoice PO") — Accounts' own vetted invoice
       for this shipment's DO Number, explicit request 2026-09-23, so the
       reconciler can see/open the actual invoice file right here instead of
       going to that sheet directly. Reference only, not editable. */
    try {
      detail._transportInvoice = await stage8Service.getInvoicePoForContainer(req.params.containerNo, detail.col_5);
    } catch (e) { detail._transportInvoice = undefined; }
  }

  res.json(detail);
}

/** GET /:containerNo/enrichment — Order No, Agreement/PO PDF, Transportation
 *  One Way/Return Way. Split out from getStageDetail 2026-10-01 (see
 *  getOffLeaseCardEnrichment's own doc comment in offlease.service.js) so the
 *  modal opens immediately on the fast base fields, and the frontend fetches
 *  this separately/fills it in afterward — same `?rn=` convention as
 *  getStageDetail above. */
export async function getCardEnrichment(req, res) {
  const rowNum = req.query.rn ? parseInt(req.query.rn, 10) : undefined;
  const enrichment = await offLeaseService.getOffLeaseCardEnrichment(req.params.containerNo, req.user, rowNum);
  res.json(enrichment);
}

/** GET /:containerNo/agreement-po-pdf — Agreement/PO PDF only, no Order No/
 *  Transportation (see getOffLeaseAgreementPoPdf's own doc comment) — used by
 *  Pending Approval's detail view, which only needs these two and must stay
 *  fast regardless of whether this container has a STAGE-9 record yet. */
export async function getAgreementPoPdf(req, res) {
  res.json(await offLeaseService.getOffLeaseAgreementPoPdf(req.params.containerNo));
}

/** GET /:containerNo/gate-out-photos — the depot Gate Entry form's
 *  "Outward (Gate-Out)" photos + merged PDF for this container, explicit
 *  request 2026-12-07. Shown on the Stage 1 and Stage 1A forms only. Served
 *  entirely from stage3Form.service.js's cache, so this is cheap enough to
 *  fire on every form open. Same `?rn=` convention as getStageDetail. */
export async function getGateOutPhotos(req, res) {
  const rowNum = req.query.rn ? parseInt(req.query.rn, 10) : undefined;
  res.json(await offLeaseService.getOffLeaseGateOutPhotos(req.params.containerNo, rowNum));
}

/** The first bytes of a file say what it is more reliably than Drive's own
 *  metadata does for Google Form uploads, which arrive with whatever the
 *  phone that took the photo declared. Only three types can occur here
 *  (camera upload or the form's own merged PDF); anything else is sent as a
 *  generic download rather than guessed at. */
function sniffContentType(buffer) {
  if (buffer.length >= 4 && buffer.toString('latin1', 0, 4) === '%PDF') return 'application/pdf';
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.length >= 8 && buffer[0] === 0x89 && buffer.toString('latin1', 1, 4) === 'PNG') return 'image/png';
  return 'application/octet-stream';
}

/** GET /:containerNo/gate-out-file/:fileId — raw bytes of one Gate-Out photo
 *  or the merged PDF, proxied through the service account.
 *
 *  A proxy rather than a plain Drive link because the browser has no Drive
 *  session for these files (they are Google Form uploads owned by the form,
 *  not shared with staff), so an <img src="drive.google.com/..."> renders a
 *  sign-in page, not the photo. The service layer checks the fileId really
 *  belongs to THIS container's Gate-Out row before fetching anything — see
 *  getOffLeaseGateOutFile's own doc comment.
 *
 *  Cached privately for an hour: these files never change once the form is
 *  submitted, and without it every re-render re-downloads nine photos. */
export async function getGateOutFile(req, res) {
  const rowNum = req.query.rn ? parseInt(req.query.rn, 10) : undefined;
  const buffer = await offLeaseService.getOffLeaseGateOutFile(req.params.containerNo, rowNum, req.params.fileId);
  res.set('Content-Type', sniffContentType(buffer));
  res.set('Cache-Control', 'private, max-age=3600');
  res.send(buffer);
}

/** GET /:containerNo/sd-refunds — Stage 6 (SD Refunds, internal 11), explicit
 *  request 2026-10-01. Deliberately calls refundsService directly (not
 *  threaded through offlease.service.js) to avoid a circular import —
 *  refunds.service.js already imports FROM offlease.service.js
 *  (markOffLeaseSdRefundApproved), so the reverse direction has to live at
 *  the controller layer instead. No extra permission check here beyond the
 *  route's own requireAuth — offlease11 (viewing this tab at all) is the
 *  real gate, same as every other stage's detail endpoint. */
export async function getSdRefundsForContainer(req, res) {
  const entries = await refundsService.getRefundEntriesForContainer(req.params.containerNo);
  res.json({ entries });
}

export async function saveStage(req, res) {
  const stage = parseInt(req.params.stage, 10);
  // Permission for this stage (offlease1..offlease8) is checked inside the
  // service, since it's derived from the :stage route param at request time.
  // rowNum: see getStageDetail's comment above — same reasoning, this time
  // for the WRITE, where a wrong-row match would corrupt real data.
  const { rowNum, ...data } = req.body || {};
  const message = await offLeaseService.saveOffLeaseStageFast(req.params.containerNo, stage, data, req.user.email, rowNum);
  res.json({ message });
}

export async function nextLeaseId(req, res) {
  res.json({ leaseId: await offLeaseService.getNextLeaseId() });
}

/** Stage 2 (Transportation) "Move To Stage" — the manual alternate-
 *  disposition move for containers that never go through the FMS-tracked
 *  transport chain. `reason` is 'Client to Client' or 'Other'; the rest of
 *  the body depends on which — see _prepareMoveToStage in offlease.service.js.
 *  Permission ('offlease6') is checked inside the service, same as saveStage
 *  above. */
export async function saveMoveToStage(req, res) {
  const { reason, newClientName, clientScope, arrivalDate, commentType, remarks, date, moveToStage, newOrderNo, proofFileUrl, proofPending, rowNum } = req.body || {};
  const message = await offLeaseService.saveOffLeaseMoveToStageFast(
    req.params.containerNo,
    { reason, newClientName, clientScope, arrivalDate, commentType, remarks, date, moveToStage, newOrderNo, proofFileUrl, proofPending },
    req.user.email, rowNum
  );
  res.json({ message });
}

/** Stage 2's "Client to Client" — the DO-first flow, explicit request
 *  2026-09-24. Records a draft only (see
 *  saveOffLeaseMoveToStageClientToClientPending's own doc comment); the
 *  actual jump happens later, in the background, once the DO Number entered
 *  here matches a real STAGE-8 movement. */
export async function saveMoveToStageClientToClientPending(req, res) {
  const { doNumber, newClientName, remarks, date, moveToStage, proofFileUrl, proofPending, rowNum } = req.body || {};
  const message = await offLeaseService.saveOffLeaseMoveToStageClientToClientPendingFast(
    req.params.containerNo,
    { doNumber, newClientName, remarks, date, moveToStage, proofFileUrl, proofPending },
    req.user.email, rowNum
  );
  res.json({ message });
}

/** Reverses an active "Move To Stage" jump, sending the record back to
 *  Stage 2. Permission (against the stage being sent back FROM) is checked
 *  inside the service. */
export async function saveSendBack(req, res) {
  const { rowNum } = req.body || {};
  const message = await offLeaseService.saveOffLeaseSendBackFast(req.params.containerNo, req.user.email, rowNum);
  res.json({ message });
}

/** Full Move To Stage / Send Back audit trail for one record, newest first. */
export async function getMoveHistoryForContainer(req, res) {
  const history = await getMoveHistory(req.params.containerNo, req.query.leaseId || '');
  res.json({ history });
}

/** "Hold" — parks a still-pending record in its stage's Hold view instead
 *  of the normal queue. Available on Stages 1-3 only (explicit scope
 *  2026-12-08); `stage` is the INTERNAL stage number and both the
 *  permission check and that restriction live in the service. */
export async function saveHold(req, res) {
  const { remarks, rowNum, stage } = req.body || {};
  const message = await offLeaseService.saveOffLeaseHoldFast(req.params.containerNo, req.user.email, remarks, rowNum, stage);
  res.json({ message });
}

/** "Dispute" — the Hold sibling, same parking behaviour and same Hold
 *  view, recorded in its own columns. See _isOnDispute's doc comment. */
export async function saveDispute(req, res) {
  const { remarks, rowNum, stage } = req.body || {};
  const message = await offLeaseService.saveOffLeaseDisputeFast(req.params.containerNo, req.user.email, remarks, rowNum, stage);
  res.json({ message });
}

/** Stage 7 (Payment Status) "Voucher Raised" — the payment pipeline's own
 *  custom middle step, explicit request 2026-10-03. Permission ('offlease8')
 *  is checked inside the service. */
export async function saveVoucherRaised(req, res) {
  const { rowNum, voucherNumber } = req.body || {};
  const message = await offLeaseService.saveOffLeaseVoucherRaisedFast(req.params.containerNo, req.user.email, rowNum, voucherNumber);
  res.json({ message });
}

/** Stage 8 (Payment Done) — Accounts/Finance confirming the bank transfer
 *  actually cleared, explicit request 2026-11-19. Permission ('offlease12')
 *  is checked inside the service. */
export async function savePaymentDone(req, res) {
  const { rowNum, remarks } = req.body || {};
  const message = await offLeaseService.saveOffLeasePaymentDoneFast(req.params.containerNo, req.user.email, rowNum, remarks);
  res.json({ message });
}

/** Releases a parked record — Hold OR Dispute — back into its stage's
 *  normal pending queue. `stage` is the INTERNAL stage number; the
 *  permission check and the Stage 1-3 restriction live in the service. */
export async function saveSendBackToStage1(req, res) {
  const { rowNum, stage } = req.body || {};
  const message = await offLeaseService.saveOffLeaseSendBackToStage1Fast(req.params.containerNo, req.user.email, rowNum, stage);
  res.json({ message });
}

/* ---- Pending Approval queue ---- */

/** ?filter=clientToClient — the "Client to Client" sub-view (already-decided
 *  rows, see getOffLeaseApprovalData's own doc comment); omitted, the normal
 *  still-pending list. */
export async function getApprovalData(req, res) {
  res.json(await offLeaseService.getOffLeaseApprovalData(req.user, undefined, req.query.filter));
}

export async function saveApprovalAction(req, res) {
  const { status, remarks, rowNum } = req.body;
  // Permission ('offleaseapproval') is checked inside the service. `remarks`
  // (RejectModal, frontend) is meaningful for BOTH outcomes now — CHANGED
  // 2026-09-23, explicit request: Approve goes through the same remarks-
  // first modal Reject/Send Back already used, so an approver can leave a
  // note too, not only a rejector. Rejected still CANCELS the off-lease
  // request outright (removed from Off-Lease Tracking, Deployed reverted,
  // Shivani emailed) — a different, fully-live path from Approved's
  // Mongo-first Fast one. Explicit request 2026-09-11; see
  // saveOffLeaseRejectAndCancel's own doc comment.
  const message = String(status || '').trim().toLowerCase() === 'rejected'
    ? await offLeaseService.saveOffLeaseRejectAndCancel(req.params.containerNo, req.user.email, remarks, rowNum)
    : await offLeaseService.saveOffLeaseApprovalActionFast(req.params.containerNo, status, req.user.email, remarks, rowNum);
  res.json({ message });
}

/** Stage 1A's "Client to Client" decision — explicit request 2026-09-23, see
 *  saveOffLeaseApprovalClientToClient's own doc comment. */
export async function saveApprovalClientToClient(req, res) {
  const { clientName, remarks, rowNum } = req.body;
  const message = await offLeaseService.saveOffLeaseApprovalClientToClientFast(req.params.containerNo, clientName, remarks, req.user.email, rowNum);
  res.json({ message });
}

/* ---- Stage 4A (Inspection Approval) queue — explicit request 2026-12-02 ---- */

export async function getInspectionApprovalData(req, res) {
  res.json(await offLeaseService.getOffLeaseInspectionApprovalData(req.user));
}

/** `items` is Akash's final edited/added line-item array (see
 *  saveOffLeaseInspectionApprovalAction's own doc comment). Rejected reopens
 *  Stage 4 for correction — there's no separate send-back route here, this
 *  one call handles both outcomes. */
export async function saveInspectionApprovalAction(req, res) {
  const { status, remarks, items, rowNum } = req.body;
  const message = await offLeaseService.saveOffLeaseInspectionApprovalActionFast(req.params.containerNo, status, req.user.email, remarks, items, rowNum);
  res.json({ message });
}

/** GET /api/offlease/:containerNo/inspection-approval-link — mints the
 *  no-login review link for this row (explicit request 2026-12-04). Still
 *  behind requireAuth/checkActionPermission (see getInspectionApprovalReviewLink's
 *  own doc comment) — only the resulting LINK needs no login. */
export async function getInspectionApprovalReviewLink(req, res) {
  const { rowNum } = req.query;
  const link = await offLeaseService.getInspectionApprovalReviewLink(req.params.containerNo, rowNum ? Number(rowNum) : undefined, req.user.email);
  res.json({ link });
}

/* ---- Stage 4.5 (Final Confirmation) queue — explicit request 2026-12-03 ---- */

export async function getFinalConfirmationData(req, res) {
  res.json(await offLeaseService.getOffLeaseFinalConfirmationData(req.user));
}

/** Internal team member confirms with the client directly (outside this
 *  app). Rejected reopens Stage 4A for Akash — there's no separate
 *  send-back route here, this one call handles both outcomes, same shape
 *  as Stage 4A's own decision call above. */
export async function saveFinalConfirmationAction(req, res) {
  const { status, remarks, rowNum } = req.body;
  const message = await offLeaseService.saveOffLeaseFinalConfirmationActionFast(req.params.containerNo, status, req.user.email, remarks, rowNum);
  res.json({ message });
}

/** Stage 4.5's own 4-row cost table (Repair Estimate/Transport Bill/SD
 *  Amount/Outstanding Amount) — explicit request 2026-12-04. Saved on its
 *  own, separate from the Confirm/Send Back decision above — see that
 *  service function's own doc comment for why. */
export async function saveFinalConfirmationTable(req, res) {
  const { table, rowNum } = req.body;
  const message = await offLeaseService.saveOffLeaseFinalConfirmationTableFast(req.params.containerNo, table, req.user.email, rowNum);
  // Return the stored table too — it now carries the tick stamp and mail status the page shows.
  const stored = await offLeaseService.readOffLeaseFinalConfirmationTableFast(req.params.containerNo, rowNum).catch(() => null);
  res.json({ message, table: stored });
}

/** GET /api/offlease/:containerNo/final-confirmation-table?rowNum= — the current table (tick stamp + mail status). */
export async function getFinalConfirmationTable(req, res) {
  const rowNum = Number(req.query.rowNum) || undefined;
  res.json({ table: await offLeaseService.readOffLeaseFinalConfirmationTableFast(req.params.containerNo, rowNum) });
}

/** Damage Estimate Report — explicit request 2026-12-02. */
export async function getDamageEstimateReport(req, res) {
  res.json(await offLeaseService.getOffLeaseDamageEstimateReport(req.user));
}

/** "Send Back" from the Approval desk — reopens Stage 1 for editing without
 *  cancelling the off-lease request (see saveOffLeaseSendBackFromApproval's
 *  doc comment). Explicit request 2026-09-11. */
export async function sendBackFromApproval(req, res) {
  const { remarks, rowNum } = req.body;
  const message = await offLeaseService.saveOffLeaseSendBackFromApprovalFast(req.params.containerNo, req.user.email, remarks, rowNum);
  res.json({ message });
}

/** Send Back from Stage 5 (Billing Reconciliation) to Stage 1 — reopens
 *  BOTH stages (see saveOffLeaseSendBackFromBilling's doc comment).
 *  Permission ('offlease5') is checked inside the service. */
export async function sendBackFromBilling(req, res) {
  const { remarks, rowNum } = req.body;
  const message = await offLeaseService.saveOffLeaseSendBackFromBillingFast(req.params.containerNo, req.user.email, remarks, rowNum);
  res.json({ message });
}

/**
 * Stamps one shared "Billing multiple" batch code (B0001, B0002, …) across
 * several containers — explicit request 2026-12-09 ("stage 5 mai multiple
 * kiya na tho b0003 unique id sab mai aayega").
 *
 * Its own endpoint rather than a flag on the Stage 5 save because a bulk
 * Stage 5 submission is N INDEPENDENT per-container saves on the wire
 * (settleSequentially, one request each, deliberately serialised for quota)
 * — none of them knows it is part of a batch, and minting a code inside
 * each would produce N different codes instead of one shared one. The
 * frontend calls this once, after the batch has gone through.
 */
export async function stampBillingMultiple(req, res) {
  const { containers, leaseIds } = req.body || {};
  const code = await offLeaseService.stampBillingMultipleFast(
    Array.isArray(containers) ? containers : [],
    Array.isArray(leaseIds) ? leaseIds : [],
    req.user.email
  );
  res.json({ code });
}

/** Reverses a Rejected decision, sending the record back to Stage 1's own
 *  pending queue (see saveOffLeaseSendRejectedToStage1's doc comment).
 *  Permission ('offlease1') is checked inside the service. */
export async function sendRejectedToStage1(req, res) {
  const { rowNum } = req.body || {};
  const message = await offLeaseService.saveOffLeaseSendRejectedToStage1Fast(req.params.containerNo, req.user.email, rowNum);
  res.json({ message });
}

/* ---- Dashboard container lookup ---- */

/** Proxy to the Accounts & Collection app — keeps its credentials server-side.
 *  `clientName` in the query string is caller-supplied and untrusted for
 *  access control (a scoped caller could put any name there) — visibility
 *  is decided from the container's OWN client name(s) on the Off-Lease/
 *  Deployed sheets, never from this parameter. See "Important Backend
 *  Requirement" in the 2026-08-20 user-wise client access request: a Sales
 *  login must not get another client's invoice/billing data even by editing
 *  request parameters. */
export async function getOutstanding(req, res) {
  const visible = await offLeaseService.isOffLeaseContainerVisibleToUser(req.params.containerNo, req.user);
  if (!visible) throw notFound(`Container not found: ${req.params.containerNo}`);

  const { getOutstandingForContainer } = await import('../services/accountsApi.service.js');
  const data = await getOutstandingForContainer(req.params.containerNo, req.query.clientName || '');

  /* Invoice files come from the Billing Sales sheet, keyed on invoice number —
     the Accounts API carries the money but not the document. Best-effort: the
     outstanding figures are the point of this endpoint and must still return
     if the sheet lookup fails. */
  try {
    const nos = (data.invoiceTotals || []).map((i) => i.invoiceNo);
    data.invoiceAttachments = await offLeaseService.getInvoiceAttachments(nos);
  } catch (e) {
    data.invoiceAttachments = {};
  }

  res.json(data);
}

export async function getContainerDetail(req, res) {
  // ?leaseId= picks one record when a container has been off-leased more than
  // once; without it the service returns the candidate list to choose from.
  // ?row= (from a direct list-row click, which already knows exactly which
  // record it means) takes priority over leaseId — see
  // getOffLeaseContainerDetail's own doc comment.
  const detail = await offLeaseService.getOffLeaseContainerDetail(req.params.containerNo, req.query.leaseId, req.user, req.query.row);

  /* Stage 9 movements are joined HERE rather than inside offlease.service so
     the two services keep pointing one way: stage9 reads offlease (for the
     Stage 2 pending list), never the reverse. Skipped while the caller is
     still choosing which record they mean, and best-effort — the history is
     an addition to the lookup, so a Stage 9 read failure must not take the
     whole container detail down with it. */
  if (detail?.found && !detail?.multiple) {
    /* BUG FOUND AND FIXED 2026-10-19 (Off-Lease Record page stuck on
       "Loading stage data..." for 10s+): these four lookups were awaited
       one after another — none of them depends on another's RESULT, only
       on `detail` itself (already resolved above), so the sequential
       chain was paying the SUM of their latencies (movements + invoice
       attachments + FMS + entry stamp) when it only ever needed the MAX.
       Promise.allSettled, not Promise.all, so one failing lookup still
       can't take the others down with it — same as each one's own
       try/catch already guaranteed before, just running together now. */
    const [movementsResult, invoiceAttachmentsResult, fmsResult, slaResult] = await Promise.allSettled([
      stage9Service.getMovementsForContainer(req.params.containerNo),
      offLeaseService.getInvoiceAttachments((detail.outstanding?.invoiceTotals || []).map((i) => i.invoiceNo)),
      /* The FMS chain (STAGE-8 movement, STAGE-9 transport, STAGE-10 site
         delivery) — the same data the Stage 2 grid shows, so the container's
         full history includes its transportation, not just the off-lease
         stages. Best-effort like the rest.

         No cycle-start bound (REVERTED 2026-08-28, same day it was added):
         briefly passed this container's own Stage 1 completion time so
         getFmsForContainer would ignore an older, unrelated cycle's FMS rows
         for the same reused container number. Reverted — confirmed against
         real data (SZLU9446439, SZLU9915829, GESU9563904, CXRU1037294,
         CAIU5404270 and others) that this app's own Stage 1 timestamp
         routinely completes AFTER the external FMS system's own event
         timestamps (paperwork catching up to physical reality), not before —
         so the bound hid real, correct movement/transport/delivery data on
         more containers than the one cross-cycle case it was protecting
         against. See getFmsForContainer's own doc comment for the full
         history of this back-and-forth. */
      stage8Service.getFmsForContainer(req.params.containerNo, detail.clientName),
      /* When the container was flagged Off-Lease on the Deployed sheet — not
         its deployed date, which is when it went OUT on lease and made every
         container read as a 600-day breach. */
      offLeaseService.getOffLeaseEntryStamp(req.params.containerNo, detail.clientName)
    ]);

    if (movementsResult.status === 'fulfilled') {
      detail.movements = movementsResult.value;
    } else {
      detail.movements = [];
      detail.movementsError = movementsResult.reason?.message || 'Could not load Stage 9 movements';
    }

    /* Invoice attachments, looked up by invoice number rather than through the
       billing records — those are matched on container + client and come back
       empty for most containers. Best-effort, same as above. */
    detail.invoiceAttachments = invoiceAttachmentsResult.status === 'fulfilled' ? invoiceAttachmentsResult.value : {};

    detail.fms = fmsResult.status === 'fulfilled' ? fmsResult.value : null;

    /* Stage 2 (internal 6) is COMPLETE once all three FMS legs exist — booked
       in STAGE-8, transported in STAGE-9, delivered in STAGE-10. The stage
       lists already release on this; without the same rule here the progress
       board and the container report still read "Pending" for a container the
       queues had long since moved on, which is the same fact told two ways.

       Applied to the response, not written to the sheet: Off-Lease Tracking
       currently has 212 columns where the code expects 289, so a positional
       write to a status column would land in the wrong place. `autoCompleted`
       marks it as derived rather than recorded. */
    /* Stage timers. Stage 1's clock starts when the container entered
       off-lease — its deployed date is the only recorded "arrived here"
       moment, so it seeds the first budget.

       Extracted into slaService.computeContainerSla (Issue #55) so this
       controller and the SLA-escalation scanner compute the figures the
       exact same way — `detail` is passed in so computeContainerSla mutates
       THIS object's stages (via applySla) rather than re-fetching its own
       copy; see that function's own doc comment. */
    try {
      const sla = await slaService.computeContainerSla(req.params.containerNo, { detail });
      detail.approvalSla = sla.approvalSla;
      detail.delayedCount = sla.delayedCount;
      detail.anyDelayed = sla.anyDelayed;
    } catch (e) { /* timers are additive — never fail the lookup over them */ }

    /* New TAT Tracking engine (offLeaseTatTracking.service.js) — explicit
       request 2026-11-04 ("pls add the kab stage mai aaya kab form filled
       kiya kitna dely hua aur kitna jaldi yah table pe show hoga", then
       "showw tata and actual and dely this history"): the Container History
       tab's own SLA column above uses offleaseSla.service.js's older,
       narrower budgets (e.g. a flat 1h for every stage) and produces
       confusing numbers like "106d 19h of 2d · 104d 19h late" — this
       attaches the SAME Entry/Planned/Actual/Delay data the new TAT
       Tracking page shows, scoped to this one container+lease, additive
       (never replaces detail.stages' own .sla — see the block above) so
       LookupResult.jsx's HistoryTable can read it alongside what's already
       there. Named tatV2 to keep it unambiguous from the older .tat shape
       attachStageTat attaches elsewhere (stage-queue pages, a different
       shape entirely). internalToTatKey mirrors OL_ACTIVE_STAGE_NUMS'
       exact internal-stage-number -> display-stage mapping. */
    if (detail.container) {
      try {
        const tatReport = await getOffLeaseTatReport({ containerNo: detail.container, leaseId: detail.leaseId, user: req.user });
        const record = tatReport.records[0];
        if (record) {
          const tatByKey = new Map(record.stages.map((s) => [s.key, s]));
          const internalToTatKey = { 1: '1', 6: '2', 7: '3', 3: '4', 5: '5', 11: '6', 8: '7' };
          for (const s of detail.stages || []) {
            const tatKey = internalToTatKey[s.stage];
            if (!tatKey || !tatByKey.has(tatKey)) continue;
            let tatV2 = tatByKey.get(tatKey);
            /* BUG FOUND AND FIXED 2026-11-04 (live screenshot, "this is move
               the stage this is erly show"): a container moved forward via
               "Move To Stage" (or Transportation's own delivered/movedOut
               bypass) is genuinely done per `s.done` — this.stages' own
               authoritative field, built by _classifyOffLeaseStages'
               bypassDone/impliedDone cascade — but has no real completion
               timestamp of its own for offLeaseTatTracking.service.js to
               find (no FMS match, no Gate-In form row, no filled status
               column — that's WHY it needed a manual move in the first
               place). Without this, the stage showed status "Completed"
               (from s.done, correct) right next to "63d 5h Delay (ongoing)"
               (from tatV2, treating it as still unresolved/in-progress) —
               a direct contradiction on screen. If it's genuinely done,
               never claim an ONGOING delay; show Completed with no delay
               claim instead of fabricating one from data that was never
               going to exist for a jumped stage. */
            if (s.done && tatV2 && !tatV2.actualAt) {
              tatV2 = { ...tatV2, status: 'Completed', delayMs: null, delayLabel: '' };
            }
            s.tatV2 = tatV2;
          }
          detail.gateTatV2 = tatByKey.get('1A') || null;
          detail.refundTatV2 = { '6A': tatByKey.get('6A') || null, '6B': tatByKey.get('6B') || null, '6C': tatByKey.get('6C') || null };
          detail.tatTotals = {
            plannedTotalLabel: record.plannedTotalLabel,
            actualTotalLabel: record.actualTotalLabel,
            overdueStageCount: record.overdueStageCount
          };
        }
      } catch (e) { /* additive, same reasoning as the SLA block above */ }
    }

    /* SD Refund bill(s) for THIS record — request 2026-12-28 (record report: SD
       Refund submitted date, 6A/6B/6C approvals with dates, approver emails and
       remarks). Matched on container AND Off-Lease ID (a bulk bill lists several of
       each, joined), newest first like getRefundEntriesForContainer. Additive and
       best-effort, same as the blocks around it. */
    try {
      const splitMulti = (v) => String(v || '').split(/[,;\n]+/).map((x) => x.trim().toUpperCase()).filter(Boolean);
      const cont = String(detail.container || '').trim().toUpperCase();
      const lid = String(detail.leaseId || '').trim().toUpperCase();
      const all = await refundsService.getRefundEntriesForContainer(detail.container);
      detail.refundEntries = (all || [])
        .filter((e) => splitMulti(e.containerNo).includes(cont))
        .filter((e) => { const ids = splitMulti(e.offLeaseId); return !lid || !ids.length || ids.includes(lid); })
        .map((e) => ({
          timestamp: e.timestamp, submittedBy: e.userEmail || e.user, invoiceNumber: e.invoiceNumber, invoiceDate: e.invoiceDate,
          vendorName: e.vendorName, department: e.department, amountToPay: e.amountToPay, invoiceAmount: e.invoiceAmount,
          totalBillsInvoice: e.totalBillsInvoice, tdsDeducted: e.tdsDeducted, netPayable: e.netPayable,
          transport: e.transport, totalInvoiceReceived: e.totalInvoiceReceived, totalReceived: e.totalReceived,
          currentStage: e.currentStage, ceoRequired: e.ceoRequired,
          hod: { status: e.hodStatus, remarks: e.hodRemarks, date: e.hodDate, approver: e.hodApprover },
          accounts: { status: e.accountsStatus, remarks: e.accountsRemarks, date: e.accountsDate, approver: e.accountsApprover },
          ceo: { status: e.ceoStatus, remarks: e.ceoRemarks, date: e.ceoDate, approver: e.ceoApprover }
        }));
    } catch (e) { detail.refundEntries = []; }

    const f = detail.fms;
    const s2 = (detail.stages || []).find((s) => s.stage === STAGE2_INTERNAL);
    if (f?.movement && f?.transport && f?.delivery && s2) {
      if (!s2.done) {
        s2.done = true;
        s2.status = 'Completed';
        s2.autoCompleted = true;
        s2.timestamp = f.transport.lastUpdated || f.movement.timestamp || '';
        s2.user = 'Auto — FMS Stage 8 · 9 · 10';
      }

      /* Transportation (internal 6) has no column of its own to fill either
         — same shape as Gate In, one step earlier in the workflow — so a
         container auto-completed here from the FMS chain showed "Completed"
         with "No fields recorded for this stage" in the container report's
         Filled Stage Data card, even though the data exists (and is already
         shown, grouped, in the Transportation (FMS) section above). Filled
         once, only when genuinely empty — never overwrites a real save. */
      if (!s2.fields?.length) {
        /* Rate/amount/cost columns dropped — system-wide convention, pricing
           is never shown outside Billing Reconciliation (see
           isRateOrAmountHeader's doc comment) — EXCEPT Freight Cost and
           Advance Amount specifically: asked for by name to be visible here
           too, alongside the rest of Stage 9's fields, not just on the
           Billing form's Cost Reference panel. */
        const COST_ALLOWLIST = /freight cost|advance amount/i;
        const fromRecord = (prefix, record) => (record?.fields || [])
          .filter(([label]) => COST_ALLOWLIST.test(label) || !isRateOrAmountHeader(label))
          .map(([label, value]) => ({ label: `${prefix}: ${label}`, value }))
          .filter((x) => x.value && String(x.value).trim() !== '');
        s2.fields = [
          ...fromRecord('Stage 8 (Movement)', f.movement),
          ...fromRecord('Stage 9 (Transport)', f.transport),
          ...fromRecord('Stage 10 (Delivery)', f.delivery)
        ];
      }
    }
  }

  res.json(detail);
}

/** Efficiency report — Target/Actual efficiency %, per stage and per
 *  container, plus cumulative and data-quality summaries. REWORKED
 *  2026-09-03: the previous Overdue-% version was read-only aggregate (no
 *  per-record data, hence no scoping); this version's own `containers` array
 *  names specific clients, so it is now scoped through the same
 *  _offLeaseAccessGate every other Off-Lease endpoint already uses — a
 *  Sale-Person-restricted login must not see this page's client-wise
 *  breakdown for clients outside their own scope. */
export async function getEfficiencyData(req, res) {
  res.json(await getOffLeaseEfficiencyReport(req.user));
}

/** TAT (Turnaround Time) Tracking report — explicit spec 2026-11-04. Every
 *  Off-Lease Tracking record's full Entry/Planned/Actual/Delay breakdown
 *  across all 11 stages, or one record when ?container= (and optionally
 *  ?leaseId=) is given — same query shape the container detail lookup uses. */
export async function getTatReport(req, res) {
  res.json(await getOffLeaseTatReport({
    containerNo: req.query.container || undefined,
    leaseId: req.query.leaseId || undefined,
    user: req.user
  }));
}

export async function getDashboardData(req, res) {
  const data = await offLeaseService.getOffLeaseDashboardData(req.user);

  /* The STAGE-10 delivery release (Transportation has no status column left
     to fill, same shape as Gate In) is now applied INSIDE
     getOffLeaseDashboardData itself, inline with the Gate In / repair-skip
     bypasses — so a delivered container lands on its TRUE current stage in
     one pass. This used to be a post-hoc single-hop patch here (Stage 2 ->
     whatever's immediately next), which stranded a delivered+gated-in+
     repair-skipped container showing as "Gate In" when it had actually
     already reached Billing — the KPI card read 17 pending at Gate In while
     the tab itself only listed 3, the other 14 having moved on. */

  /* Live remarks are joined here, from ONE read of the remarks sheet, so the
     dashboard costs a constant two reads rather than one per record.
     Best-effort: a remarks failure must not take the whole pipeline view
     down, so every item still gets the field, just empty. */
  let index = {};
  let byRecord = {};
  const today = todayKey();
  try {
    index = await remarksService.getRemarkIndex();
    byRecord = await remarksService.getRemarkRowsByRecord();
  } catch (e) {
    data.remarksError = e?.message || 'Could not load remarks';
  }
  for (const it of data.items) {
    const hit = index[`${String(it.container).trim().toUpperCase()}::${String(it.leaseId).trim().toUpperCase()}`];
    it.remarkHtml = hit?.latest?.html || '';
    it.remarkText = hit?.latest?.text || '';
    it.remarkBy = hit?.latest?.enteredBy || '';
    it.remarkOn = hit?.latest?.timestamp || '';
    it.remarkCount = hit?.count || 0;
    // Daily-remark rule (request 2026-12-28): the days that already have a
    // remark for this record's CURRENT stage; the page works out what's missing.
    const rk = `${String(it.container).trim().toUpperCase()}::${String(it.leaseId).trim().toUpperCase()}`;
    it.remarkDates = remarkDaysForStage(byRecord[rk], it.currentStageNum);
    // Still moving through the pipeline = needs a daily remark. Finished
    // (Stage 8 Payment Done / released) and rejected records do not.
    it.remarkRequired = (it.stageClass === 'stage' || it.stageClass === 'approval') && it.currentStageNum !== 12;
    it.remarkStart = REMARK_RULE_START;
    it.remarkToday = today;
  }

  res.json(data);
}

/** GET /api/public/v1/reports/off-lease — flat "total Off-Lease" report for
 *  the public API, explicit request 2026-10-30. See
 *  offlease.service.js's getOffLeaseTotalReport for the shape/reasoning —
 *  same { data, count } convention as reports/renewal-log and
 *  reports/new-lease (expiry.controller.js). */
export async function getTotalReport(req, res) {
  res.json(await offLeaseService.getOffLeaseTotalReport(req.user));
}

/* ---- Dashboard live remarks ---- */

export async function getRemarkThread(req, res) {
  // Remarks are fetched by container number directly, not through a
  // pre-filtered list — a scoped caller could otherwise read another
  // client's remark thread just by guessing/typing a container number.
  const visible = await offLeaseService.isOffLeaseContainerVisibleToUser(req.params.containerNo, req.user);
  if (!visible) throw notFound(`Container not found: ${req.params.containerNo}`);

  // ?stage= scopes this to one stage's own remarks (StageDetailModal);
  // omitted, every remark for the record comes back (the dashboard thread).
  res.json({ remarks: await remarksService.getRemarkThread(req.params.containerNo, req.query.leaseId, req.query.stage) });
}

export async function addRemark(req, res) {
  // Permission (any off-lease stage) is checked inside the service.
  res.json(await remarksService.addOffLeaseRemark({
    containerNo: req.params.containerNo,
    leaseId: req.body?.leaseId,
    html: req.body?.html,
    stage: req.body?.stage
  }, req.user.email));
}

export async function updateRemark(req, res) {
  // Ownership (author, or a roles admin) is enforced inside the service.
  res.json(await remarksService.updateOffLeaseRemark(req.params.remarkId, req.body?.html, req.user.email));
}

export async function deleteRemark(req, res) {
  res.json(await remarksService.deleteOffLeaseRemark(req.params.remarkId, req.user.email));
}

/* ---- Tracking-sheet bootstrap ---- */

export async function addToTracking(req, res) {
  const { containerNo, deployedRow, remarks, personName, emailConfirmationUrl, locationChange, intimationDate, finalBillingDate, clientEmailId } = req.body;
  // Mongo-first — explicit report 2026-11-05 ("Google Sheets API rate limit
  // was hit" blocking this exact submission). See
  // addToOffLeaseTrackingFast's own doc comment in offlease.service.js.
  const result = await offLeaseService.addToOffLeaseTrackingFast(containerNo, deployedRow, remarks, personName, req.user?.email, emailConfirmationUrl, !!locationChange, intimationDate, finalBillingDate, clientEmailId);
  // 'OK:OF0124' -> message 'OK' (unchanged for the frontend) + the new Off-Lease ID.
  const created = /^OK:(.+)$/.exec(String(result));
  res.json(created ? { message: 'OK', leaseId: created[1] } : { message: result });
}

/* ---- Stage 9: container movement log ---- */

export async function getMovementSources(req, res) {
  res.json({ containers: await stage9Service.getMovementSourceContainers() });
}

export async function getMovementSource(req, res) {
  res.json(await stage9Service.getMovementSourceContainer(req.params.containerNo));
}

export async function getMovements(req, res) {
  res.json(await stage9Service.getStage9Movements());
}

export async function saveMovement(req, res) {
  // Permission ('offlease9') is checked inside the service, as for the stages.
  res.json(await stage9Service.saveStage9Movement(req.body || {}, req.user.email));
}

/* ---- Admin-only: FMS Stage 8 auto-create (2026-08-28) ---- */

/** GET — always a dry run, regardless of query params. Report-only, makes no
 *  writes. This is the endpoint to hit repeatedly while reviewing what the
 *  feature would do against real data. */
export async function previewAutoCreateFromFms(req, res) {
  await assertRolesAdmin(req.user.email);
  res.json(await offLeaseService.autoCreateOffLeaseFromFms({ dryRun: true }));
}

/** POST — real writes. Requires the exact confirmation body
 *  `{ "confirm": "CREATE" }` so this can never be triggered by an
 *  accidental GET, a bookmarked URL, or a retried request. */
export async function runAutoCreateFromFms(req, res) {
  await assertRolesAdmin(req.user.email);
  if (req.body?.confirm !== 'CREATE') {
    throw new AppError('Refusing to run live: POST body must be exactly { "confirm": "CREATE" }.');
  }
  res.json(await offLeaseService.autoCreateOffLeaseFromFms({ dryRun: false }));
}

/* ---- Admin-only: one-time maintenance / repair tools + diagnostics ---- */

export async function runCopyApprovedData(req, res) {
  await assertRolesAdmin(req.user.email);
  await offLeaseService.copyApprovedData();
  res.json({ message: 'OK' });
}

export async function dumpHeaders(req, res) {
  await assertRolesAdmin(req.user.email);
  res.json({ message: await offLeaseService.dumpOffLeaseTrackingHeaders() });
}

export async function restoreHeaderRow(req, res) {
  await assertRolesAdmin(req.user.email);
  res.json({ message: await offLeaseService.restoreOffLeaseHeaderRowFromLatestBackup() });
}

export async function fixEmailCollision(req, res) {
  await assertRolesAdmin(req.user.email);
  res.json({ message: await offLeaseService.fixQuotationEmailMarkedCollision() });
}

export async function reorderColumns(req, res) {
  await assertRolesAdmin(req.user.email);
  res.json({ message: await offLeaseService.reorderOffLeaseTrackingColumns() });
}

export async function fixStageHeaders(req, res) {
  await assertRolesAdmin(req.user.email);
  res.json({ message: await offLeaseService.fixOffLeaseStageHeaders() });
}

/** Admin-only: re-mints + rewrites EVERY pending Stage 4A review link in one
 *  pass — see offlease.service.js's relinkAllPendingInspectionApprovals. */
export async function relinkInspectionApprovals(req, res) {
  await assertRolesAdmin(req.user.email);
  res.json({ message: await offLeaseService.relinkAllPendingInspectionApprovals() });
}

export async function debugOrderNos(req, res) {
  await assertRolesAdmin(req.user.email);
  res.json({ message: await offLeaseService.debugOrderNosForContainer(req.params.containerNo) });
}

export async function traceOrder(req, res) {
  await assertRolesAdmin(req.user.email);
  res.json({ message: await offLeaseService.traceOrderNo(req.params.containerNo) });
}

export async function feedsNewLeaseReff(req, res) {
  await assertRolesAdmin(req.user.email);
  res.json({ message: await offLeaseService.whatFeedsNewLeaseReff() });
}

export async function feedsAllSheets(req, res) {
  await assertRolesAdmin(req.user.email);
  res.json({ message: await offLeaseService.whatFeedsAllSheets() });
}
