/**
 * Has Stage 4A (Inspection Approval) already been decided for this record?
 *
 * The server refuses a second decision outright — both
 * saveOffLeaseInspectionApprovalAction and its Fast twin return
 * 'ALREADY_PROCESSED' the moment the status column is non-empty
 * (backend/src/services/offlease.service.js). So once a record is decided,
 * the Approve / Send Back buttons can no longer do anything: pressing one
 * only produced "This one was already decided."
 *
 * Reported live 2026-12-16 ("yah apporval ho gya hai yah kyu dikha raha
 * hia") on a container whose own panel header already read
 * "STAGE 4A · APPROVED" while still showing an editable table and both
 * buttons underneath it.
 *
 * A send-back is deliberately counted as decided too. It is not a dead end:
 * rejecting reopens Stage 4, and resubmitting there clears this status
 * again, so the form returns by itself for the next genuine decision rather
 * than inviting a duplicate of one already recorded.
 *
 * Anything else — blank, 'Pending', a value nobody has written yet — is
 * treated as still open, so an unexpected status never locks a reviewer out
 * of a decision they really do still need to make.
 */
const DECIDED = new Set(['approved', 'sent back', 'rejected']);

export function isInspectionApprovalDecided(status) {
  return DECIDED.has(String(status ?? '').trim().toLowerCase());
}
