import { apiClient } from '../shared/auth/index.js';

/** GET /api/offlease/approval — Pending Approval queue (between Stage 1 and
 *  Stage 2). `filter='clientToClient'` — the already-decided "Client to
 *  Client" sub-view instead (see saveApprovalClientToClient's doc comment). */
export const getOffLeaseApprovalData = (filter) =>
  apiClient.get('/offlease/approval', filter ? { params: { filter } } : undefined).then((r) => r.data);

/** Stage 4A (Inspection Approval) queue — explicit request 2026-12-02. */
export const getInspectionApprovalData = () =>
  apiClient.get('/offlease/inspection-approval').then((r) => r.data);

/** POST /api/offlease/:containerNo/inspection-approval — status:
 *  'Approved' | 'Rejected'. `items` is Akash's own edited/added line-item
 *  array; Rejected reopens Stage 4 for correction (no separate send-back
 *  route, Reject IS the send-back here). */
export const saveInspectionApprovalAction = (containerNo, status, remarks, items, rowNum) =>
  apiClient.post(`/offlease/${encodeURIComponent(containerNo)}/inspection-approval`, { status, remarks, items, rowNum }).then((r) => r.data.message);

/** GET /api/offlease/:containerNo/inspection-approval-link — mints the
 *  no-login review link for this row (explicit request 2026-12-04). */
export const getInspectionApprovalReviewLink = (containerNo, rowNum) =>
  apiClient.get(`/offlease/${encodeURIComponent(containerNo)}/inspection-approval-link`, { params: { rowNum } }).then((r) => r.data.link);

/** Admin-only: re-mints + rewrites EVERY pending Stage 4A review link in the
 *  live Sheet in one pass (explicit request 2026-12-05 — "yahi link mujhe
 *  sheet pe chahiye", every pending row's sheet cell should already have a
 *  working link, not wait for someone to open a broken one first). */
export const relinkAllInspectionApprovals = () =>
  apiClient.post('/offlease/admin/relink-inspection-approvals').then((r) => r.data.message);

/* -- No-login review link (explicit request 2026-12-04) ------------------
   Reached only via the signed ?rowNum=&containerNo=&token= link above — no
   Authorization header needed, same posture as refunds.api.js's own pair. */

/** GET /api/inspection-approval-review — fetch the one entry this link
 *  points at. */
/** No-login Stage 4.5 Accounts invoice page (signed link) — read / save. */
export const getFinalConfirmationInvoiceEntry = ({ rowNum, containerNo, token }) =>
  apiClient.get('/final-confirmation-invoice', { params: { rowNum, containerNo, token } }).then((r) => r.data);
export const addFinalConfirmationInvoiceNoteLink = ({ rowNum, containerNo, token, kind, text }) =>
  apiClient.post('/final-confirmation-invoice/note', { rowNum, containerNo, token, kind, text }).then((r) => r.data);
export const saveFinalConfirmationInvoiceLink = ({ rowNum, containerNo, token, rowKey, base64Data, mimeType, fileName, paymentReceived }) =>
  apiClient.post('/final-confirmation-invoice/save', { rowNum, containerNo, token, rowKey, base64Data, mimeType, fileName, paymentReceived }).then((r) => r.data);

/** GET /api/inspection-approval-review — see above. */
export const getInspectionApprovalReviewEntry = ({ rowNum, containerNo, token }) =>
  apiClient.get('/inspection-approval-review', { params: { rowNum, containerNo, token } }).then((r) => r.data);

/** POST /api/inspection-approval-review/decide — approve/send back via the
 *  signed link. `items` is the (possibly edited) line-item list. */
export const decideInspectionApprovalReview = ({ rowNum, containerNo, token, status, remarks, items }) =>
  apiClient.post('/inspection-approval-review/decide', { rowNum, containerNo, token, status, remarks, items }).then((r) => r.data.result);

/** Stage 4.5 (Final Confirmation) queue — explicit request 2026-12-03. */
export const getFinalConfirmationData = () =>
  apiClient.get('/offlease/final-confirmation').then((r) => r.data);

/** POST /api/offlease/:containerNo/final-confirmation — status:
 *  'Approved' | 'Rejected'. Rejected reopens Stage 4A for Akash (no separate
 *  send-back route, Reject IS the send-back here). */
export const saveFinalConfirmationAction = (containerNo, status, remarks, rowNum) =>
  apiClient.post(`/offlease/${encodeURIComponent(containerNo)}/final-confirmation`, { status, remarks, rowNum }).then((r) => r.data.message);

/** POST /api/offlease/:containerNo/final-confirmation-table — saves Stage
 *  4.5's own 4-row cost table (Repair Estimate/Transport Bill/SD Amount/
 *  Outstanding Amount), independent of the Confirm/Send Back decision above
 *  — explicit request 2026-12-04. */
export const saveFinalConfirmationTable = (containerNo, table, rowNum) =>
  apiClient.post(`/offlease/${encodeURIComponent(containerNo)}/final-confirmation-table`, { table, rowNum }).then((r) => r.data);

/** GET the stored Stage 4.5 table — carries the invoice tick stamp and mail status. */
export const getFinalConfirmationTable = (containerNo, rowNum) =>
  apiClient.get(`/offlease/${encodeURIComponent(containerNo)}/final-confirmation-table`, { params: { rowNum } }).then((r) => r.data.table);

/** POST /api/offlease/:containerNo/approval — status: 'Approved' | 'Rejected'.
 *  `remarks` (RejectModal) is only ever meaningful when status is 'Rejected'.
 *  `rowNum` (item._rowNum from the approval queue list) — Container No is
 *  not unique in Off-Lease Tracking, so without it this can silently act on
 *  a different lease's row for the same container. Always pass it when known. */
export const saveOffLeaseApprovalAction = (containerNo, status, remarks, rowNum) =>
  apiClient.post(`/offlease/${encodeURIComponent(containerNo)}/approval`, { status, remarks, rowNum }).then((r) => r.data.message);

/** POST /api/offlease/:containerNo/reject/send-back — reverses a Rejected
 *  decision, returning the record to Stage 1's own pending queue (Stage 1's
 *  Reject tab). `rowNum`: see saveOffLeaseApprovalAction's doc comment. */
export const sendRejectedToStage1 = (containerNo, rowNum) =>
  apiClient.post(`/offlease/${encodeURIComponent(containerNo)}/reject/send-back`, { rowNum }).then((r) => r.data.message);

/** POST /api/offlease/:containerNo/approval/send-back — reopens Stage 1 for
 *  editing directly from the Approval desk, without cancelling the off-lease
 *  request (contrast saveOffLeaseApprovalAction's Rejected status, which now
 *  cancels it outright). `remarks` carries onto Stage 1's own Remark field. */
export const sendBackFromApproval = (containerNo, remarks, rowNum) =>
  apiClient.post(`/offlease/${encodeURIComponent(containerNo)}/approval/send-back`, { remarks, rowNum }).then((r) => r.data.message);

/** POST /api/offlease/:containerNo/approval/client-to-client — Stage 1A's 4th
 *  decision alongside Approve/Send Back/Reject: the container is going
 *  straight to a different client instead of physically returning. Writes
 *  "Client to Client" (not "Approved") into the Approval Status column, so
 *  it never releases into Stage 2's queue, while still marking the Master
 *  workbook Off-Lease like a real Approve. `clientName` required. */
export const saveApprovalClientToClient = (containerNo, clientName, remarks, rowNum) =>
  apiClient.post(`/offlease/${encodeURIComponent(containerNo)}/approval/client-to-client`, { clientName, remarks, rowNum }).then((r) => r.data.message);

/** GET /api/offlease/:containerNo/outstanding — Tally outstanding, proxied
 *  through our backend so the Accounts & Collection credentials stay server-side. */
export const getOutstanding = (containerNo, clientName) =>
  apiClient
    .get(`/offlease/${encodeURIComponent(containerNo)}/outstanding`, { params: { clientName: clientName || '' } })
    .then((r) => r.data);

/** GET /api/offlease/:containerNo/detail — container lookup. `leaseId` picks
 *  one record when the container has been off-leased more than once.
 *
 *  `timeout` (explicit request 2026-10-19, "Loading stage data…" never
 *  resolving): this single endpoint reads several large external sheets
 *  (STAGE-8/9/10, Deployed, Off-Lease Tracking) and proxies the Accounts
 *  API — on a cold application-level cache (first request after a deploy,
 *  or a genuinely slow upstream) it can take tens of seconds; confirmed
 *  live at ~78s worst case. Scoped to just this call, not the shared
 *  axios instance, so it never affects any other endpoint's own timing —
 *  generous enough that the normal (warm-cache) ~2-3s case never trips
 *  it, but bounded so the page's loading spinner always eventually gives
 *  way to ContainerDetailPage's existing ErrorState + Retry instead of
 *  spinning forever. */
export const getOffLeaseContainerDetail = (containerNo, leaseId, row) => {
  const params = {};
  if (leaseId) params.leaseId = leaseId;
  if (row) params.row = row;
  return apiClient
    .get(`/offlease/${encodeURIComponent(containerNo)}/detail`, { params, timeout: 45000 })
    .then((r) => r.data);
};

/** POST /api/offlease/tracking — add a deployed container into the Stage 1 queue.
 *  `deployedRow`: the specific Deployed sheet row (item._rowNum from Lease
 *  Expiry's list) — pass it whenever known. A container can have more than
 *  one Deployed row (a returned lease's old row isn't deleted), so without
 *  it the backend falls back to matching by container number alone, which
 *  can silently grab a stale row instead of the one actually being
 *  off-leased. See _lookupDeployedForOffLease's doc comment on the backend.
 *  `remarks`/`personName` (OffLeaseModal) captured once, at creation time —
 *  personName is who requested/handled this off-lease, remarks is optional.
 *  `intimationDate` (2026-12-10) — Off-Lease Intimation Date, captured here
 *  so Stage 1 opens with col_10 already filled rather than re-keyed. */
export const addToOffLeaseTracking = (containerNo, deployedRow, remarks, personName, emailConfirmationUrl, locationChange, intimationDate, finalBillingDate, clientEmailId) =>
  apiClient.post('/offlease/tracking', { containerNo, deployedRow, remarks, personName, emailConfirmationUrl, locationChange, intimationDate, finalBillingDate, clientEmailId }).then((r) => r.data.message);

/** GET /api/offlease/stage-counts — pending count per stage, for tab badges. */
export const getStageCounts = () => apiClient.get('/offlease/stage-counts').then((r) => r.data.counts || {});

/** GET /api/offlease/dashboard — pipeline overview (KPI counts + every active container's current stage). */
export const getOffLeaseDashboardData = () => apiClient.get('/offlease/dashboard').then((r) => r.data);

/** GET /api/offlease/efficiency — per-stage SLA/TAT performance, bottleneck ranking, throughput, owner performance. */
export const getOffLeaseEfficiencyData = () => apiClient.get('/offlease/efficiency').then((r) => r.data);

/** GET /api/offlease/tat-report — every Off-Lease Tracking record's full
 *  11-stage Entry/Planned/Actual/Delay breakdown (TAT Tracking page), or one
 *  record when `containerNo` (optionally with `leaseId`) is given. */
export const getOffLeaseTatReport = (containerNo, leaseId) => apiClient
  .get('/offlease/tat-report', { params: { container: containerNo || undefined, leaseId: leaseId || undefined } })
  .then((r) => r.data);

/* ---- Dashboard live remarks ---- */

/** GET /api/offlease/:containerNo/remarks — full thread, newest first.
 *  `stage` (internal stage number) scopes this to one stage's own remarks —
 *  StageDetailModal's use; omitted, every remark for the record comes back —
 *  the dashboard's own use. */
export const getRemarkThread = (containerNo, leaseId, stage) =>
  apiClient
    .get(`/offlease/${encodeURIComponent(containerNo)}/remarks`, { params: { leaseId: leaseId || '', stage: stage ?? '' } })
    .then((r) => r.data.remarks || []);

/** POST /api/offlease/:containerNo/remarks — appends one remark. `html` is
 *  sanitised server-side; whatever comes back is what was stored. `stage`
 *  (internal stage number) tags it as belonging to that stage — omitted, it
 *  joins the dashboard-wide thread instead, same as before `stage` existed. */
export const addRemark = (containerNo, leaseId, html, stage) =>
  apiClient.post(`/offlease/${encodeURIComponent(containerNo)}/remarks`, { leaseId, html, stage }).then((r) => r.data.remark);

/** PUT/DELETE /api/offlease/:containerNo/remarks/:remarkId — author (or a
 *  roles admin) only; the server rejects anyone else. */
export const updateRemark = (containerNo, remarkId, html) =>
  apiClient.put(`/offlease/${encodeURIComponent(containerNo)}/remarks/${encodeURIComponent(remarkId)}`, { html }).then((r) => r.data.remark);

export const deleteRemark = (containerNo, remarkId) =>
  apiClient.delete(`/offlease/${encodeURIComponent(containerNo)}/remarks/${encodeURIComponent(remarkId)}`).then((r) => r.data);

/* ---- Stage 9: container movement log ---- */

/** GET /api/offlease/stage2/containers — every container pending at Stage 2,
 *  read fresh, for the Stage 9 Container No dropdown. */
export const getMovementSourceContainers = () =>
  apiClient.get('/offlease/stage2/containers').then((r) => r.data.containers || []);

/** GET /api/offlease/stage2/container/:containerNo — auto-fill lookup.
 *  Returns { multiple: true, matches } when a container is pending under more
 *  than one lease. */
export const getMovementSourceContainer = (containerNo) =>
  apiClient.get(`/offlease/stage2/container/${encodeURIComponent(containerNo)}`).then((r) => r.data);

/** GET /api/offlease/stage9/movements — logged movements, newest first. */
export const getStage9Movements = () => apiClient.get('/offlease/stage9/movements').then((r) => r.data);

/** POST /api/offlease/stage9/movements — appends one row to the Stage 9 sheet. */
export const saveStage9Movement = (payload) =>
  apiClient.post('/offlease/stage9/movements', payload).then((r) => r.data);

/**
 * POST /api/offlease/billing-multiple — stamps one shared "Billing multiple"
 * batch code (B0001, B0002, …) across several containers, returning it.
 * Called once AFTER a bulk Stage 5 submission has gone through: that
 * submission is N independent per-container saves, so no single save can
 * mint a code the whole batch shares. No-ops for fewer than 2 containers.
 */
export const stampBillingMultiple = (containers, leaseIds = []) =>
  apiClient.post('/offlease/billing-multiple', { containers, leaseIds }).then((r) => r.data?.code || '');
