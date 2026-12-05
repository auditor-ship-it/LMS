import {
  getOffLeaseApprovalData, saveOffLeaseApprovalAction, sendRejectedToStage1, sendBackFromApproval, saveApprovalClientToClient, getOffLeaseContainerDetail,
  addToOffLeaseTracking, getOffLeaseDashboardData,
  getMovementSourceContainers, getMovementSourceContainer, getStage9Movements, saveStage9Movement,
  getRemarkThread, addRemark, updateRemark, deleteRemark,
  getInspectionApprovalData, saveInspectionApprovalAction, getInspectionApprovalReviewLink, relinkAllInspectionApprovals,
  getInspectionApprovalReviewEntry, decideInspectionApprovalReview,
  getFinalConfirmationData, saveFinalConfirmationAction, saveFinalConfirmationTable
} from '../api/offlease.api.js';
import { invalidate } from '../shared/dataBus.js';

/** `filter='clientToClient'` — the already-decided sub-view; omitted, the
 *  normal still-pending list. */
export async function fetchApprovalQueue(filter) {
  return getOffLeaseApprovalData(filter);
}
/* invalidate('off-lease') on every real data write here — same 'off-lease'
   choke point stage.service.js's own stage mutations use, so Off-Lease
   Efficiency (and anything else subscribed via useAutoRefresh) refetches
   immediately instead of waiting out its own poll interval. Remarks and
   Stage 9's movement log are deliberately excluded — comments don't change
   any stage/TAT stat, and Stage 9 is its own append-only log outside the
   1..8 pipeline (see fetchMovements' doc comment). */
export async function decideApproval(containerNo, status, remarks, rowNum) {
  const res = await saveOffLeaseApprovalAction(containerNo, status, remarks, rowNum);
  invalidate('off-lease');
  return res;
}
export async function sendRejectedBackToStage1(containerNo, rowNum) {
  const res = await sendRejectedToStage1(containerNo, rowNum);
  invalidate('off-lease');
  return res;
}
export async function sendBackToStage1FromApproval(containerNo, remarks, rowNum) {
  const res = await sendBackFromApproval(containerNo, remarks, rowNum);
  invalidate('off-lease');
  return res;
}
export async function decideClientToClient(containerNo, clientName, remarks, rowNum) {
  const res = await saveApprovalClientToClient(containerNo, clientName, remarks, rowNum);
  invalidate('off-lease');
  return res;
}

/** Stage 4A (Inspection Approval) — explicit request 2026-12-02. */
export async function fetchInspectionApprovalQueue() {
  return getInspectionApprovalData();
}
export async function decideInspectionApproval(containerNo, status, remarks, items, rowNum) {
  const res = await saveInspectionApprovalAction(containerNo, status, remarks, items, rowNum);
  invalidate('off-lease');
  return res;
}
export async function fetchInspectionApprovalReviewLink(containerNo, rowNum) {
  return getInspectionApprovalReviewLink(containerNo, rowNum);
}
export async function relinkAllPendingInspectionApprovals() {
  return relinkAllInspectionApprovals();
}
export async function fetchInspectionApprovalReviewEntry(payload) {
  return getInspectionApprovalReviewEntry(payload);
}
export async function decideInspectionApprovalViaReview(payload) {
  const res = await decideInspectionApprovalReview(payload);
  invalidate('off-lease');
  return res;
}

/** Stage 4.5 (Final Confirmation) — explicit request 2026-12-03. */
export async function fetchFinalConfirmationQueue() {
  return getFinalConfirmationData();
}
export async function decideFinalConfirmation(containerNo, status, remarks, rowNum) {
  const res = await saveFinalConfirmationAction(containerNo, status, remarks, rowNum);
  invalidate('off-lease');
  return res;
}
export async function saveFinalConfirmationTableData(containerNo, table, rowNum) {
  return saveFinalConfirmationTable(containerNo, table, rowNum);
}
export async function lookupContainer(containerNo, leaseId, row) {
  return getOffLeaseContainerDetail(containerNo, leaseId, row);
}
export async function trackContainer(containerNo, deployedRow, remarks, personName, emailConfirmationUrl, locationChange) {
  const res = await addToOffLeaseTracking(containerNo, deployedRow, remarks, personName, emailConfirmationUrl, locationChange);
  invalidate('off-lease');
  return res;
}
export async function fetchOffLeaseDashboard() {
  return getOffLeaseDashboardData();
}

/* Dashboard live remarks — `stage` optional, scopes to a stage's own thread. */
export async function fetchRemarkThread(containerNo, leaseId, stage) {
  return getRemarkThread(containerNo, leaseId, stage);
}
export async function postRemark(containerNo, leaseId, html, stage) {
  return addRemark(containerNo, leaseId, html, stage);
}
export async function editRemark(containerNo, remarkId, html) {
  return updateRemark(containerNo, remarkId, html);
}
export async function removeRemark(containerNo, remarkId) {
  return deleteRemark(containerNo, remarkId);
}

/* Stage 9 — container movement log. */
export async function fetchMovementContainers() {
  return getMovementSourceContainers();
}
export async function fetchMovementContainer(containerNo) {
  return getMovementSourceContainer(containerNo);
}
export async function fetchMovements() {
  return getStage9Movements();
}
export async function submitMovement(payload) {
  return saveStage9Movement(payload);
}
