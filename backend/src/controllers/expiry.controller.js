import * as expiryService from '../services/expiry.service.js';
import { refreshSalesCrmLeadIndex } from '../services/salesCrmLeads.service.js';
import { getCompanyContainers, createRenewalLink } from '../services/renewalHandoff.service.js';
import * as renewRemarksService from '../services/renewRemarks.service.js';
import { cacheRemoveByPrefix } from '../utils/memoryCache.js';

/** GET /api/expiry?filter=pending|renewed|documents
 *  req.user (never a query/body field) determines which rows come back —
 *  see salePersonAccess.service.js. */
export async function list(req, res) {
  const filterType = req.query.filter || 'pending';
  res.json(await expiryService.getExpiryDataByFilter(filterType, req.user));
}

/** GET /api/expiry/renewal-log — Renewal Log rows for the month-wise report.
 *  req.user determines which rows come back for a scoped Sales Executive —
 *  see salePersonAccess.service.js, same mechanism as list() above. */
export async function renewalLog(req, res) {
  res.json(await expiryService.getRenewalLogReport(req.user));
}

/** GET /api/expiry/new-lease-report — New Lease rows for the month-wise report.
 *  req.user determines which rows come back for a scoped Sales Executive —
 *  see salePersonAccess.service.js, same mechanism as list() above. */
export async function newLeaseReport(req, res) {
  res.json(await expiryService.getNewLeaseReport(req.user));
}

/**
 * POST /api/expiry/sale-person/refresh — the "Sync Sale Person" button.
 *
 * Re-reads the Sales CRM's lead collection right now instead of waiting for
 * the 30-minute cache to lapse, so a reassignment made seconds ago is visible
 * on the next page load. READ-ONLY on the CRM side (see salesCrmDb.js).
 *
 * Being a non-GET, responseCache.middleware.js clears the cached /api/expiry
 * GETs for EVERY user on success, so one person pressing the button fixes the
 * page for the whole team. My Task's own 60s counts are dropped here too —
 * its "Expired"/"Renew Pending" tiles are Sale-Person-scoped, so they move
 * with the assignments.
 */
export async function refreshSalePersons(req, res) {
  const result = await refreshSalesCrmLeadIndex();
  cacheRemoveByPrefix('mytasks_v1');
  res.json(result);
}

/** GET /api/expiry/renewal-companies/containers?company=... — the "Renew via
 *  Sales CRM" picker's source list: every still-live container under that
 *  exact company name. Read-only, open to any signed-in caller (same
 *  convention as list() above). */
export async function companyContainers(req, res) {
  res.json(await getCompanyContainers(req.query.company));
}

/** POST /api/expiry/renewal-link — mints the signed handoff URL to the Sales
 *  CRM's own renewal form. req.user supplies the identity baked into the
 *  token (empId/name/email) — never a body field, so a caller can only ever
 *  mint a link that identifies THEM. See renewalHandoff.service.js. */
export async function renewalLink(req, res) {
  const { company, containers } = req.body;
  res.json(await createRenewalLink(req.user, company, containers));
}

/** POST /api/expiry/documents/upload — `rowNum` (item._rowNum from the list)
 *  addresses this exact Deployed row; see expiry.service.js's
 *  _resolveDeployedRow doc comment for why container number alone isn't
 *  safe (a container can have more than one Deployed row). */
export async function uploadDocument(req, res) {
  const { base64Data, mimeType, fileName, containerNo, docType, rowNum } = req.body;
  res.json(await expiryService.uploadAndSaveDeployedDocument(base64Data, mimeType, fileName, containerNo, docType, req.user.email, rowNum));
}

/** POST /api/expiry/documents/complete — completeDocumentStage (LMS.js 1441) */
export async function completeDocumentStage(req, res) {
  const { containerNo, rowNum } = req.body;
  res.json({ result: await expiryService.completeDocumentStageFast(containerNo, req.user.email, rowNum) });
}

/** POST /api/expiry/action — saveExpiryAction (LMS.js 1467) */
export async function saveAction(req, res) {
  const { rowId, timestamp, status, rowNum } = req.body;
  res.json({ result: await expiryService.saveExpiryActionFast(rowId, timestamp, status, req.user.email, rowNum) });
}

/**
 * POST /api/expiry/action-sync — same write as saveAction above, but the
 * PLAIN (non-Fast) saveExpiryAction: a synchronous, live-Sheets write that
 * returns only once Google Sheets itself has the new status, not the
 * Mongo-first + ~7s-later-outbox-replay Fast path.
 *
 * BUG FOUND AND FIXED 2026-10-01: LeaseExpiryPage.jsx's own "Renew" ->
 * Update Agreement flow (buildRenewPayload) marks a fresh container
 * 'Documents Pending' via THIS call, then immediately calls Save/Submit
 * (saveRenewalDraft/completeDocStage), both of which do their own LIVE
 * getSheetData() read to confirm the row is already 'documents pending'.
 * Using the Fast path there raced that read against the outbox worker's own
 * delay — confirmed live via Sales OS's Lease Expiry embed (SSO'd session,
 * no slower manual page-navigation between the two calls to accidentally
 * cover for it): Save/Submit got "Could not save — try again" (INVALID_STATE)
 * because the live sheet still showed the OLD status when it read. The Fast
 * path is fine on its own (bulk Renew/Off-Lease buttons elsewhere on this
 * page) — it only breaks when something RIGHT AFTER it needs a live-Sheets
 * read to already see its result, which is exactly buildRenewPayload's
 * shape and no other caller's.
 */
export async function saveActionSync(req, res) {
  const { rowId, timestamp, status, rowNum } = req.body;
  res.json({ result: await expiryService.saveExpiryAction(rowId, timestamp, status, req.user.email, rowNum) });
}

/** POST /api/expiry/remark — Lease Expiry free-text comment for one Deployed
 *  row (`rowNum` = item._rowNum). Does not change renewal / off-lease status. */
export async function saveRemark(req, res) {
  const { containerNo, remark, rowNum } = req.body;
  res.json(await expiryService.saveExpiryRemarkFast(containerNo, remark, req.user.email, rowNum));
}

/** POST /api/expiry/renewal/send-back-to-pending — "Send Back" from Renew &
 *  Document's own Pending list to Lease Expiry, explicit request 2026-09-30.
 *  See sendExpiryToPendingFast's own doc comment. */
export async function sendBackToPending(req, res) {
  const { containerNo, rowNum } = req.body;
  res.json({ result: await expiryService.sendExpiryToPendingFast(containerNo, req.user.email, rowNum) });
}

/** POST /api/expiry/renewal/complete-document-stage — completeDocStageFast
 *  (LMS.js 5892 was the original synchronous version; switched to the
 *  Mongo-first fast path 2026-10-23 — explicit request after a Sheets quota
 *  lockout failed this whole call with a 500 and lost the user's filled-in
 *  form. See completeDocStageFast's own doc comment for the full design.) */
export async function completeRenewalDocStage(req, res) {
  const { containerNo, renewedDate, validTill, signedCopyUrl, remarks, userEmail, poNo, poFileUrl, billingCycle, poValidity, rowNum, poValue, agreementValue, poRenewDate, otherFileUrl } = req.body;
  res.json({
    result: await expiryService.completeDocStageFast(
      containerNo, renewedDate, validTill, signedCopyUrl, remarks,
      userEmail || req.user.email, poNo, poFileUrl, billingCycle, req.user.email, poValidity, rowNum, poValue, agreementValue, poRenewDate, otherFileUrl
    )
  });
}

/** POST /api/expiry/renewal/save-document-draft — "Save" (draft), explicit
 *  request 2026-09-28: same fields as complete-document-stage above, but the
 *  record stays in Documents Pending and nothing required — see
 *  saveRenewalDraft's own doc comment. Switched to the Mongo-first
 *  saveRenewalDraftFast 2026-10-23 — same reason/design as
 *  completeRenewalDocStage above. */
export async function saveRenewalDraft(req, res) {
  const { containerNo, renewedDate, validTill, signedCopyUrl, remarks, poNo, poFileUrl, billingCycle, poValidity, rowNum, poValue, agreementValue, poRenewDate, otherFileUrl } = req.body;
  res.json({
    result: await expiryService.saveRenewalDraftFast(
      containerNo, renewedDate, validTill, signedCopyUrl, remarks,
      poNo, poFileUrl, billingCycle, req.user.email, poValidity, rowNum, poValue, agreementValue, poRenewDate, otherFileUrl
    )
  });
}

/** POST /api/expiry/renewal/decide-approval — Pushpa's Approve/Reject
 *  decision, explicit request 2026-09-29. `decision` is 'approved' or
 *  'rejected'; see decideRenewalApproval's own doc comment.
 *
 *  BOTH decisions are Mongo-first as of 2026-12-09. 'rejected' ("Send Back")
 *  moved first, 2026-10-29; 'approved' followed after this modal showed the
 *  raw "Google Sheets API rate limit was hit" banner on the Approve button
 *  itself ("the user should not be able to see this error, they can submit
 *  and move ahead"). The live decideRenewalApproval is still the function
 *  that writes the sheet — it just runs from the outbox now, not in the
 *  request path. An unrecognised `decision` keeps falling through to it
 *  directly so it can raise its own validation error. */
export async function decideRenewalApproval(req, res) {
  const { containerNo, decision, remarks, rowNum } = req.body;
  let result;
  if (decision === 'rejected') {
    result = await expiryService.decideRenewalApprovalRejectFast(containerNo, remarks, req.user.email, rowNum);
  } else if (decision === 'approved') {
    result = await expiryService.decideRenewalApprovalApproveFast(containerNo, remarks, req.user.email, rowNum);
  } else {
    result = await expiryService.decideRenewalApproval(containerNo, decision, remarks, req.user.email, rowNum);
  }
  res.json({ result });
}

/* ---- Renewal Submission Log (explicit request 2026-12-03) ----
 * Append-only log of every renewal Submit, alongside (not instead of) the
 * ordinary single-slot Approval Pending above — see
 * getPendingRenewalSubmissionLog/decideRenewalSubmissionLog's own doc
 * comments on the backend for why this exists. */

/** GET /api/expiry/renewal-submission-log/pending */
export async function renewalSubmissionLogPending(req, res) {
  res.json(await expiryService.getPendingRenewalSubmissionLog());
}

/** POST /api/expiry/renewal-submission-log/:id/decide */
export async function decideRenewalSubmissionLog(req, res) {
  const { decision, remarks } = req.body;
  const result = await expiryService.decideRenewalSubmissionLog(req.params.id, decision, remarks, req.user.email);
  res.json({ result });
}

/* ---- Renew Approval Pending live remarks (explicit request 2026-10-05) ---- */

export async function getRenewRemarkThread(req, res) {
  res.json({ remarks: await renewRemarksService.getRenewRemarkThread(req.params.containerNo, req.query.rn, req.user) });
}

export async function addRenewRemark(req, res) {
  // Permission (document/renew/renewApproval) and visibility are checked inside the service.
  res.json(await renewRemarksService.addRenewRemark({
    containerNo: req.params.containerNo,
    rowNum: req.body?.rowNum,
    html: req.body?.html
  }, req.user.email, req.user));
}

export async function updateRenewRemark(req, res) {
  res.json(await renewRemarksService.updateRenewRemark(req.params.remarkId, req.body?.html, req.user.email));
}

export async function deleteRenewRemark(req, res) {
  res.json(await renewRemarksService.deleteRenewRemark(req.params.remarkId, req.user.email));
}
