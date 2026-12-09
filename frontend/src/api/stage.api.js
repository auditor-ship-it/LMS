import { apiClient } from '../shared/auth/index.js';

/** GET /api/offlease?stage=1..8 — pending rows for that stage. `filter`
 *  ('hold') is only meaningful for Stage 1 — see saveHold's doc comment. */
export const getStageData = (stage, filter) =>
  apiClient.get('/offlease', { params: filter ? { stage, filter } : { stage } }).then((r) => r.data);

/** GET /api/offlease/:containerNo/stage/:stage — prefill data for the stage
 *  edit form. `rowNum` (item._rowNum from the list this was opened from) —
 *  Container No is not unique in Off-Lease Tracking (a container re-leased
 *  after an earlier cycle keeps its old row alongside the new one), so
 *  without it this can silently pre-fill a DIFFERENT lease's data for the
 *  same container. Always pass it when known. */
export const getStageDetail = (containerNo, stage, rowNum) =>
  apiClient.get(`/offlease/${encodeURIComponent(containerNo)}/stage/${stage}`, rowNum ? { params: { rn: rowNum } } : undefined).then((r) => r.data);

/** GET /api/offlease/:containerNo/enrichment — Order No, Agreement/PO PDF,
 *  Transportation One Way/Return Way. Fetched separately from getStageDetail
 *  above (explicit report: these made the stage modal slow to open) — same
 *  `rowNum` reasoning as getStageDetail's own doc comment. */
export const getCardEnrichment = (containerNo, rowNum) =>
  apiClient.get(`/offlease/${encodeURIComponent(containerNo)}/enrichment`, rowNum ? { params: { rn: rowNum } } : undefined).then((r) => r.data);

/** GET /api/offlease/:containerNo/agreement-po-pdf — Agreement/PO PDF only,
 *  explicit request 2026-10-03 (Pending Approval's detail view). Deliberately
 *  NOT the full enrichment above: that bundles in the slower Order No/
 *  Transportation lookup, which could keep these two waiting on it for up to
 *  a minute on a container with no STAGE-9 record yet. */
export const getAgreementPoPdf = (containerNo) =>
  apiClient.get(`/offlease/${encodeURIComponent(containerNo)}/agreement-po-pdf`).then((r) => r.data);

/** GET /api/offlease/:containerNo/gate-out-photos — the depot Gate Entry
 *  form's "Outward (Gate-Out)" photos + merged PDF for this container,
 *  explicit request 2026-12-07. Metadata only: each photo carries a Drive
 *  fileId, fetched as bytes by getGateOutFileBlob below. */
export const getGateOutPhotos = (containerNo, rowNum) =>
  apiClient.get(`/offlease/${encodeURIComponent(containerNo)}/gate-out-photos`, rowNum ? { params: { rn: rowNum } } : undefined).then((r) => r.data);

/** One Gate-Out photo (or the merged PDF) as a Blob.
 *
 *  Goes through apiClient rather than being dropped straight into an
 *  <img src>, because this app authenticates with a Bearer token from
 *  localStorage (shared/auth/client.js) — a browser-issued image request
 *  carries no such header and would come back 401. Callers wrap the Blob in
 *  URL.createObjectURL and must revoke it on unmount. */
export const getGateOutFileBlob = (containerNo, fileId, rowNum) =>
  apiClient
    .get(`/offlease/${encodeURIComponent(containerNo)}/gate-out-file/${encodeURIComponent(fileId)}`, {
      responseType: 'blob',
      ...(rowNum ? { params: { rn: rowNum } } : {})
    })
    .then((r) => r.data);

/** POST /api/offlease/:containerNo/stage/:stage — data = { col_N: value, ... }
 *  per stageFields. `rowNum`: see getStageDetail's doc comment above — same
 *  reasoning, this time for the write, where a wrong-row match corrupts
 *  real data instead of just displaying it wrong. */
export const saveStage = (containerNo, stage, data, rowNum) =>
  apiClient.post(`/offlease/${encodeURIComponent(containerNo)}/stage/${stage}`, { ...data, rowNum }).then((r) => r.data.message);

/** GET /api/offlease/next-lease-id — preview only, used on Stage 1. */
export const getNextLeaseId = () => apiClient.get('/offlease/next-lease-id').then((r) => r.data.leaseId);

/** POST /api/offlease/:containerNo/move-to-stage — Stage 2 (Transportation)
 *  manual alternate-disposition move. `reason` is 'Client Scope', 'Other' or
 *  'Purchased' ('Client to Client' has its own pending endpoint below).
 *  `date` + `moveToStage` (a display stage number: 3, 4 or 5) are the common
 *  fields; Client Scope needs `clientScope`, Other takes an optional
 *  `commentType`, Purchased needs `newOrderNo` + `proofFileUrl`. `remarks`
 *  is common to all. `rowNum`: see getStageDetail's doc comment.
 *
 *  BUG FOUND AND FIXED 2026-12-08 (live report: "iam or no daal raha hu tho
 *  yah no file bhi upload nahi ho raha hai", Order No "OR631" typed and a
 *  proof PDF attached, yet the form answered "New Order No is required"):
 *  this function destructures the payload field by field and rebuilds the
 *  POST body from those names, so the two fields the 'Purchased' reason
 *  added on 2026-10-30 — newOrderNo and proofFileUrl — were silently
 *  dropped here, having never been added to either list. MoveToStageSection
 *  validated both, uploaded the file, and passed them in; they simply never
 *  left the browser. The error text was the giveaway: the UI's own check
 *  reads "New Order No is required." WITH a full stop, the server's
 *  _prepareMoveToStage throws it WITHOUT one, and the screenshot showed no
 *  full stop — so the request had reached the server with the field already
 *  empty. 'Purchased' could therefore never have completed a single move
 *  since it shipped; the proof upload ran first, so orphaned files may exist
 *  in Drive from earlier attempts. */
export const saveMoveToStage = (containerNo, { reason, newClientName, clientScope, arrivalDate, commentType, remarks, date, moveToStage, newOrderNo, proofFileUrl, proofPending, rowNum }) =>
  apiClient.post(`/offlease/${encodeURIComponent(containerNo)}/move-to-stage`, { reason, newClientName, clientScope, arrivalDate, commentType, remarks, date, moveToStage, newOrderNo, proofFileUrl, proofPending, rowNum })
    .then((r) => r.data.message);

/** POST /api/offlease/:containerNo/send-back — reverses an active Move To
 *  Stage jump, returning the record to Stage 2. `rowNum`: see
 *  getStageDetail's doc comment. */
export const saveSendBack = (containerNo, rowNum) =>
  apiClient.post(`/offlease/${encodeURIComponent(containerNo)}/send-back`, { rowNum }).then((r) => r.data.message);

/** POST /api/offlease/:containerNo/move-to-stage/client-to-client-pending —
 *  Stage 2's "Client to Client" DO-first flow, explicit request 2026-09-24.
 *  Records a draft only (`doNumber` required, the DO Number STAGE-8 will
 *  eventually carry); the actual jump happens later, in the background, once
 *  that DO matches a real STAGE-8 movement. `rowNum`: see getStageDetail's
 *  doc comment. */
export const saveMoveToStageClientToClientPending = (containerNo, { doNumber, newClientName, remarks, date, moveToStage, proofFileUrl, proofPending, rowNum }) =>
  apiClient.post(`/offlease/${encodeURIComponent(containerNo)}/move-to-stage/client-to-client-pending`, { doNumber, newClientName, remarks, date, moveToStage, proofFileUrl, proofPending, rowNum })
    .then((r) => r.data.message);

/** GET /api/offlease/:containerNo/move-history — full Move To Stage / Send
 *  Back audit trail for one record, newest first. */
export const getMoveHistory = (containerNo, leaseId) =>
  apiClient.get(`/offlease/${encodeURIComponent(containerNo)}/move-history`, leaseId ? { params: { leaseId } } : undefined)
    .then((r) => r.data.history || []);

/** POST /api/offlease/:containerNo/hold — Hold: parks a still-pending
 *  record in its stage's Hold view (GET ?stage=<n>&filter=hold) instead of
 *  the normal pending queue. Same row, no duplicate. `remarks` is optional
 *  free text (why it's on hold). `stage` is the INTERNAL stage number and
 *  is required from 2026-12-08, when Hold stopped being Stage 1's alone —
 *  the server checks THAT stage's permission and refuses any stage outside
 *  1/2/3. `rowNum`: see getStageDetail's doc comment. */
export const saveHold = (containerNo, remarks, rowNum, stage) =>
  apiClient.post(`/offlease/${encodeURIComponent(containerNo)}/hold`, { remarks, rowNum, stage }).then((r) => r.data.message);

/** POST /api/offlease/:containerNo/dispute — Hold's sibling: same parking
 *  behaviour and the same Hold view, recorded in its own columns so "held"
 *  and "disputed" stay distinguishable. Stages 1-3 only. */
export const saveDispute = (containerNo, remarks, rowNum, stage) =>
  apiClient.post(`/offlease/${encodeURIComponent(containerNo)}/dispute`, { remarks, rowNum, stage }).then((r) => r.data.message);

/** POST /api/offlease/:containerNo/hold/send-back — reverses an active
 *  Hold, returning the record to Stage 1's normal pending queue. `rowNum`:
 *  see getStageDetail's doc comment. */
export const saveSendBackToStage1 = (containerNo, rowNum, stage) =>
  apiClient.post(`/offlease/${encodeURIComponent(containerNo)}/hold/send-back`, { rowNum, stage }).then((r) => r.data.message);

/** POST /api/offlease/:containerNo/reject/send-back — reverses a Rejected
 *  approval decision (Stage 1A/Approval), returning the record to Stage 1's
 *  own pending queue (Stage 1's Reject tab). `rowNum`: see getStageDetail's
 *  doc comment. */
export const saveSendRejectedToStage1 = (containerNo, rowNum) =>
  apiClient.post(`/offlease/${encodeURIComponent(containerNo)}/reject/send-back`, { rowNum }).then((r) => r.data.message);

/** POST /api/offlease/:containerNo/billing/send-back — Stage 5 (Billing
 *  Reconciliation) "Send Back" to Stage 1: reopens BOTH stages (see backend
 *  saveOffLeaseSendBackFromBilling's doc comment) — Stage 1 for the actual
 *  correction, Stage 5 so it re-enters the Billing queue for a fresh review
 *  once Stage 1 is resubmitted. `remarks` is optional free text (what needs
 *  fixing); `rowNum`: see getStageDetail's doc comment. */
export const saveSendBackFromBilling = (containerNo, remarks, rowNum) =>
  apiClient.post(`/offlease/${encodeURIComponent(containerNo)}/billing/send-back`, { remarks, rowNum }).then((r) => r.data.message);

/** GET /api/offlease/:containerNo/sd-refunds — Stage 6 (SD Refunds, internal
 *  11), explicit request 2026-10-01: this container's own SD Refund entries
 *  (most recent first) + their HOD/CEO/Accounts status. Empty array means
 *  nothing submitted for this container yet. */
export const getSdRefundsForContainer = (containerNo) =>
  apiClient.get(`/offlease/${encodeURIComponent(containerNo)}/sd-refunds`).then((r) => r.data.entries);

/** POST /api/offlease/:containerNo/voucher-raised — Stage 7 (Payment
 *  Status)'s own "Voucher Raised" step, explicit request 2026-10-03.
 *  `voucherNumber` added 2026-11-19 ("vr no show hone chhaiye hai"). `rowNum`:
 *  see getStageDetail's doc comment. */
export const saveVoucherRaised = (containerNo, rowNum, voucherNumber) =>
  apiClient.post(`/offlease/${encodeURIComponent(containerNo)}/voucher-raised`, { rowNum, voucherNumber }).then((r) => r.data.message);

/** POST /api/offlease/:containerNo/payment-done — Stage 8 (Payment Done),
 *  explicit request 2026-11-19 ("add the one stage add stage 8 paymnet
 *  done"): Accounts/Finance confirming the bank transfer actually cleared.
 *  `rowNum`: see getStageDetail's doc comment. */
export const savePaymentDone = (containerNo, rowNum, remarks) =>
  apiClient.post(`/offlease/${encodeURIComponent(containerNo)}/payment-done`, { rowNum, remarks }).then((r) => r.data.message);
