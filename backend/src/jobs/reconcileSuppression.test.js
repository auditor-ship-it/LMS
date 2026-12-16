/**
 * Which queued write blocks which sheet's Sheets->Mongo refresh.
 *
 * Run: node --test src/jobs/reconcileSuppression.test.js
 *
 * WHY THIS FILE EXISTS. 2026-12-15, reported as "sheet pe update kar raha
 * hu tho mango pe read kyu nahi ho raha hai". Confirmed live: the Deployed
 * sheet had not been refreshed for 25 minutes — five 5-minute cycles
 * skipped in a row — and the only thing holding it was ONE failed
 * offlease.saveOffLeaseStage entry. A stage save on an off-lease container
 * cannot write the Deployed sheet at all.
 *
 * The suppression guard exists for a real reason and must stay: a full
 * refresh run while a Mongo-first write is still queued reads a Sheet that
 * does not have the write yet and deletes it back out of Mongo. That is
 * exactly how two renewal submissions were lost earlier the same day. So
 * these tests pin BOTH directions — what must still block, and what must
 * no longer block.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { kindBlocksSheet } from './sheetsReconcile.job.js';
import { SHEETS } from '../config/sheets.config.js';

/* Every offlease.* replay with no SHEETS.DEPLOYED reference anywhere in it
   (grep-verified against offlease.service.js on 2026-12-15). */
const OFFLEASE_ONLY = [
  'offlease.saveOffLeaseStage',
  'offlease.saveOffLeaseApprovalAction',
  'offlease.saveOffLeaseMoveToStage',
  'offlease.saveOffLeaseHold',
  'offlease.saveOffLeaseVoucherRaised',
  'offlease.saveOffLeasePaymentDone'
];

test('TC-1 the reported bug: an off-lease stage save must not block Deployed', () => {
  assert.equal(kindBlocksSheet('offlease.saveOffLeaseStage', SHEETS.DEPLOYED), false);
});

test('TC-2 ...nor may any of its siblings', () => {
  for (const kind of OFFLEASE_ONLY) {
    assert.equal(kindBlocksSheet(kind, SHEETS.DEPLOYED), false, `${kind} must not block Deployed`);
  }
});

test('TC-3 they DO still block their own sheet', () => {
  /* Narrowing must not become "blocks nothing" — that reopens the wipe. */
  for (const kind of OFFLEASE_ONLY) {
    assert.equal(kindBlocksSheet(kind, SHEETS.OFF_LEASE_TRACKING), true, `${kind} must still block Off-Lease Tracking`);
  }
});

test('TC-4 the one kind that really writes both still protects both', () => {
  /* addToOffLeaseTrackingSheetWrite adds the Off-Lease row AND marks the
     container off-leased on Deployed, in the same action. */
  const kind = 'offlease.addToOffLeaseTrackingSheetWrite';
  assert.equal(kindBlocksSheet(kind, SHEETS.OFF_LEASE_TRACKING), true);
  assert.equal(kindBlocksSheet(kind, SHEETS.DEPLOYED), true);
});

test('TC-5 an exact entry is not widened again by its own prefix', () => {
  /* The ordering trap: offlease.addToOffLeaseTrackingSheetWrite matches the
     narrowed \'offlease.\' prefix too. If the prefix were consulted first it
     would answer [Off-Lease Tracking] and silently drop Deployed — the very
     protection this kind exists to keep. */
  assert.equal(kindBlocksSheet('offlease.addToOffLeaseTrackingSheetWrite', SHEETS.DEPLOYED), true);
});

test('TC-6 a renewal write still blocks Deployed', () => {
  /* expiry.* genuinely writes Deployed — completeDocStage, saveExpiryAction
     and decideRenewalApproval all do. Unchanged by this fix. */
  assert.equal(kindBlocksSheet('expiry.completeDocStage', SHEETS.DEPLOYED), true);
  assert.equal(kindBlocksSheet('expiry.saveExpiryAction', SHEETS.DEPLOYED), true);
  assert.equal(kindBlocksSheet('expiry.decideRenewalApproval', SHEETS.DEPLOYED), true);
  assert.equal(kindBlocksSheet('expiry.completeDocStage', SHEETS.OFF_LEASE_TRACKING), false);
});

test('TC-7 the other prefixes are untouched', () => {
  assert.equal(kindBlocksSheet('poAgreementHistory.writeRowToSheet', SHEETS.PO_AGREEMENT_HISTORY), true);
  assert.equal(kindBlocksSheet('poAgreementHistory.writeRowToSheet', SHEETS.DEPLOYED), false);
  assert.equal(kindBlocksSheet('offleaseRemarks.addOffLeaseRemarkSheetWrite', SHEETS.OFF_LEASE_REMARKS), true);
});

test('TC-8 an attach-on-upload write blocks every sheet it can target', () => {
  /* Deliberately left broad: its args name the sheet, not its kind, and the
     entries live for seconds. Conservative is the safe side here. */
  for (const sheet of [SHEETS.DEPLOYED, SHEETS.OFF_LEASE_TRACKING, SHEETS.PO_AGREEMENT_HISTORY]) {
    assert.equal(kindBlocksSheet('upload.attachFileToCell', sheet), true);
  }
});

test('TC-9 an unrelated or unknown kind blocks nothing', () => {
  assert.equal(kindBlocksSheet('roles.addTeamAccount', SHEETS.DEPLOYED), false);
  assert.equal(kindBlocksSheet('offleaseStage3Tab.writeStage3PendingTab', SHEETS.DEPLOYED), false);
  assert.equal(kindBlocksSheet('', SHEETS.DEPLOYED), false);
  assert.equal(kindBlocksSheet(undefined, SHEETS.DEPLOYED), false);
});

/* ---- AUDIT 2026-12-16: every registered kind that writes a fullRefresh
   mirror must block that mirror. Found from a live Verify approval that was
   in Mongo as Approved while its Sheets write sat failed on the quota
   lockout — New Lease is fullRefresh and nothing covered it, so the next
   cycle would have rebuilt the collection from the unchanged Sheet and
   taken the approval back out. ---- */

test('TC-10 a Verify write blocks the sheet it actually writes, and only that one', () => {
  for (const kind of ['verify.saveVerifyAction', 'verify.saveVerifyFollowUp', 'verify.updateVerifyLeaseFields', 'verify.saveVerifyDocument', 'verify.uploadAndSaveVerifyDocument']) {
    assert.equal(kindBlocksSheet(kind, SHEETS.NEW_LEASE), true, kind + ' must block New Lease');
    assert.equal(kindBlocksSheet(kind, SHEETS.DEPLOYED), false, kind + ' must not freeze Deployed');
  }
});

test('TC-11 the two Verify kinds that write Deployed are narrowed to it', () => {
  for (const kind of ['verify.updateLeasePeriod', 'verify.renewLeaseWithAgreement']) {
    assert.equal(kindBlocksSheet(kind, SHEETS.DEPLOYED), true);
    assert.equal(kindBlocksSheet(kind, SHEETS.NEW_LEASE), false, kind + ' writes Deployed, not New Lease');
  }
});

test('TC-12 the remaining audited kinds block their own mirror', () => {
  const expected = {
    'renewRemarks.addRenewRemarkSheetWrite': SHEETS.RENEW_REMARKS,
    'renewRemarks.updateRenewRemarkSheetWrite': SHEETS.RENEW_REMARKS,
    'renewRemarks.deleteRenewRemarkSheetWrite': SHEETS.RENEW_REMARKS,
    'refunds.addRefundEntrySheetWrite': SHEETS.REFUNDS,
    'refunds.decideRefundApproval': SHEETS.REFUNDS,
    'refunds.decideRefundSendBack': SHEETS.REFUNDS,
    'approve.saveApproveLeaseByContainer': SHEETS.OPERATION,
    'newLeaseQueue.completeNewLeaseEntrySheetWrite': SHEETS.NEW_LEASE_REQUEST
  };
  for (const [kind, sheet] of Object.entries(expected)) {
    assert.equal(kindBlocksSheet(kind, sheet), true, kind + ' must block ' + sheet);
  }
  assert.equal(kindBlocksSheet('newLeaseQueue.completeNewLeaseEntrySheetWrite', SHEETS.DEPLOYED), true, 'it writes Deployed too');
});

test('TC-13 none of the new entries freezes an unrelated mirror', () => {
  assert.equal(kindBlocksSheet('refunds.addRefundEntrySheetWrite', SHEETS.DEPLOYED), false);
  assert.equal(kindBlocksSheet('renewRemarks.addRenewRemarkSheetWrite', SHEETS.DEPLOYED), false);
  assert.equal(kindBlocksSheet('approve.saveApproveLeaseByContainer', SHEETS.DEPLOYED), false);
  assert.equal(kindBlocksSheet('approve.saveApproveLeaseByContainer', SHEETS.NEW_LEASE), false);
  /* The Stage 3 pending tab is not a mirrored sheet at all. */
  assert.equal(kindBlocksSheet('offleaseStage3Tab.writeStage3PendingTab', SHEETS.OFF_LEASE_TRACKING), false);
});
