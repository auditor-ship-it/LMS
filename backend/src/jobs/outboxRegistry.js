/**
 * kind (string, stored on each outbox entry) -> the REAL, unchanged
 * live-Sheets function to replay it against. See outbox.service.js's header
 * comment for why this points at the original functions instead of
 * hand-written duplicates.
 *
 * Filled in domain by domain as each write action gets a Mongo-first fast
 * path (offlease first, then verify/approve/expiry/roles).
 */
import {
  saveOffLeaseStage, saveOffLeaseApprovalAction, saveOffLeaseMoveToStage, saveOffLeaseSendBack,
  saveOffLeaseHold, saveOffLeaseDispute, saveOffLeaseSendBackToStage1, saveOffLeaseSendRejectedToStage1, saveOffLeaseVoucherRaised,
  saveOffLeaseSendBackFromApproval, addToOffLeaseTrackingSheetWrite, saveOffLeasePaymentDone,
  saveOffLeaseInspectionApprovalAction, saveOffLeaseFinalConfirmationAction, saveOffLeaseSendBackFromBilling,
  stampBillingMultipleSheetWrite,
  saveOffLeaseMoveToStageClientToClientPending, saveOffLeaseApprovalClientToClient, saveOffLeaseFinalConfirmationTable,
  relinkInspectionApprovalSheetWrite
} from '../services/offlease.service.js';
import { saveExpiryAction, completeDocumentStage, saveExpiryRemark, sendExpiryToPending, saveRenewalDraft, completeDocStage, decideRenewalApproval, decideRenewalSubmissionLogSheetWrite } from '../services/expiry.service.js';
import { writeHistoryRowToSheet } from '../services/poAgreementHistory.service.js';
import { writeStage3PendingTab } from '../services/offLeaseStagePendingTab.service.js';
import { addOffLeaseRemarkSheetWrite, updateOffLeaseRemarkSheetWrite, deleteOffLeaseRemarkSheetWrite } from '../services/offleaseRemarks.service.js';
import { addRenewRemarkSheetWrite, updateRenewRemarkSheetWrite, deleteRenewRemarkSheetWrite } from '../services/renewRemarks.service.js';
import { decideRefundApproval, decideRefundSendBack, addRefundEntrySheetWrite } from '../services/refunds.service.js';
import {
  saveVerifyAction, saveVerifyFollowUp, updateVerifyLeaseFields, updateLeasePeriod,
  renewLeaseWithAgreement, uploadAndSaveVerifyDocument, saveVerifyDocument
} from '../services/verify.service.js';
import { completeNewLeaseEntrySheetWrite } from '../services/newLeaseQueue.service.js';
import { saveApproveLeaseByContainer } from '../services/approve.service.js';
import {
  saveEmailPermissionSheetWrite, saveEmailSidebarSheetWrite, addTeamAccountSheetWrite, removeTeamAccountSheetWrite
} from '../services/roles.service.js';
import { attachFileToCellSheetWrite } from '../services/pendingUpload.service.js';

export const OUTBOX_REGISTRY = {
  'offlease.saveOffLeaseStage': saveOffLeaseStage,
  'offlease.saveOffLeaseApprovalAction': saveOffLeaseApprovalAction,
  'offlease.saveOffLeaseMoveToStage': saveOffLeaseMoveToStage,
  'offlease.saveOffLeaseSendBack': saveOffLeaseSendBack,
  'offlease.saveOffLeaseHold': saveOffLeaseHold,
  'offlease.saveOffLeaseDispute': saveOffLeaseDispute,
  'offlease.saveOffLeaseSendBackToStage1': saveOffLeaseSendBackToStage1,
  'offlease.saveOffLeaseSendRejectedToStage1': saveOffLeaseSendRejectedToStage1,
  'offlease.saveOffLeaseVoucherRaised': saveOffLeaseVoucherRaised,
  'offlease.saveOffLeaseSendBackFromApproval': saveOffLeaseSendBackFromApproval,
  'offlease.addToOffLeaseTrackingSheetWrite': addToOffLeaseTrackingSheetWrite,
  'offlease.saveOffLeasePaymentDone': saveOffLeasePaymentDone,
  'offlease.saveOffLeaseInspectionApprovalAction': saveOffLeaseInspectionApprovalAction,
  'offlease.saveOffLeaseFinalConfirmationAction': saveOffLeaseFinalConfirmationAction,
  'offlease.saveOffLeaseFinalConfirmationTable': saveOffLeaseFinalConfirmationTable,
  'offlease.saveOffLeaseSendBackFromBilling': saveOffLeaseSendBackFromBilling,
  'offlease.stampBillingMultipleSheetWrite': stampBillingMultipleSheetWrite,
  'offlease.saveOffLeaseMoveToStageClientToClientPending': saveOffLeaseMoveToStageClientToClientPending,
  'offlease.saveOffLeaseApprovalClientToClient': saveOffLeaseApprovalClientToClient,
  'offlease.relinkInspectionApproval': relinkInspectionApprovalSheetWrite,
  'expiry.saveExpiryAction': saveExpiryAction,
  'expiry.completeDocumentStage': completeDocumentStage,
  'expiry.saveExpiryRemark': saveExpiryRemark,
  'expiry.sendExpiryToPending': sendExpiryToPending,
  'expiry.saveRenewalDraft': saveRenewalDraft,
  'expiry.completeDocStage': completeDocStage,
  'expiry.decideRenewalApproval': decideRenewalApproval,
  'expiry.decideRenewalSubmissionLogSheetWrite': decideRenewalSubmissionLogSheetWrite,
  'poAgreementHistory.writeRowToSheet': writeHistoryRowToSheet,
  'offleaseStage3Tab.writeStage3PendingTab': writeStage3PendingTab,
  'offleaseRemarks.addOffLeaseRemarkSheetWrite': addOffLeaseRemarkSheetWrite,
  'offleaseRemarks.updateOffLeaseRemarkSheetWrite': updateOffLeaseRemarkSheetWrite,
  'offleaseRemarks.deleteOffLeaseRemarkSheetWrite': deleteOffLeaseRemarkSheetWrite,
  'renewRemarks.addRenewRemarkSheetWrite': addRenewRemarkSheetWrite,
  'renewRemarks.updateRenewRemarkSheetWrite': updateRenewRemarkSheetWrite,
  'renewRemarks.deleteRenewRemarkSheetWrite': deleteRenewRemarkSheetWrite,
  'refunds.decideRefundApproval': decideRefundApproval,
  'refunds.decideRefundSendBack': decideRefundSendBack,
  'refunds.addRefundEntrySheetWrite': addRefundEntrySheetWrite,
  'verify.saveVerifyAction': saveVerifyAction,
  'verify.saveVerifyFollowUp': saveVerifyFollowUp,
  'verify.updateVerifyLeaseFields': updateVerifyLeaseFields,
  'verify.updateLeasePeriod': updateLeasePeriod,
  'verify.renewLeaseWithAgreement': renewLeaseWithAgreement,
  'verify.uploadAndSaveVerifyDocument': uploadAndSaveVerifyDocument,
  'verify.saveVerifyDocument': saveVerifyDocument,
  'newLeaseQueue.completeNewLeaseEntrySheetWrite': completeNewLeaseEntrySheetWrite,
  'approve.saveApproveLeaseByContainer': saveApproveLeaseByContainer,
  'roles.saveEmailPermission': saveEmailPermissionSheetWrite,
  'roles.saveEmailSidebar': saveEmailSidebarSheetWrite,
  'roles.addTeamAccount': addTeamAccountSheetWrite,
  'roles.removeTeamAccount': removeTeamAccountSheetWrite,
  /* A file URL written straight into its cell at upload time — explicit
     request 2026-12-15 ("upload hote hi save hona chhaiye hai"). The
     request path patches Mongo itself and queues this for the Sheet, so
     no Sheets call happens while the user waits. */
  'upload.attachFileToCell': attachFileToCellSheetWrite
};

export function resolveReplay(kind) {
  const fn = OUTBOX_REGISTRY[kind];
  if (!fn) throw new Error(`No outbox replay registered for '${kind}'`);
  return fn;
}
