import { uploadToDrive } from '../services/googleDrive.service.js';
import { queuePendingUpload } from '../services/pendingUpload.service.js';
import { SHEETS } from '../config/sheets.config.js';
import { SIGNED_COPY_COL, DRAFT_PO_FILE_COL, DRAFT_OTHER_FILE_COL } from '../services/expiry.service.js';
import { OL_MOVE_PROOF_FILE_COL, OL_EMAIL_CONFIRMATION_COL, OL_STAGE1_EMAIL_NOTIFICATION_COL } from '../services/offlease.service.js';

/** `attach`/`rowNum` -> the real {sheet, col, mongoCollection, mongoField}
 *  a background-retried upload patches back in later (see
 *  pendingUpload.service.js's own header comment) — kept here, not in the
 *  frontend, so the frontend never needs to know raw sheet/column
 *  internals; it just says WHAT this file is for. Scoped for now to the
 *  one flow that was actually reported (Lease Expiry's Renew & Document
 *  draft file fields) — a call that omits `attach` gets the exact same
 *  best-effort behavior uploads always had (lost on a true quota outage,
 *  same as before this feature existed), so nothing else in the app is
 *  affected until it's deliberately opted in the same way. */
const ATTACH_TARGETS = {
  leaseExpiryDraft: {
    sheet: SHEETS.DEPLOYED,
    mongoCollection: SHEETS.DEPLOYED,
    fields: { signedCopy: SIGNED_COPY_COL, poFile: DRAFT_PO_FILE_COL, otherFile: DRAFT_OTHER_FILE_COL }
  },
  /* Off-Lease stage forms (StageDetailModal.jsx's generic FileFieldInput,
   * e.g. Stage 1's "Email Notification") — explicit report 2026-12-05
   * (Stage 1 submitted, nothing visible in the app OR the sheet for its
   * file field): unlike leaseExpiryDraft above, a stage form's file fields
   * aren't a small fixed set — col_12 today, a different column on another
   * stage — so this target is column-NUMBER-addressed instead of a named
   * map: the frontend already knows and sends its own field key as
   * "col_<N>" (same shape every other stage field already uses), this just
   * extracts N directly rather than looking it up in a fixed `fields` map. */
  offleaseStage: {
    sheet: SHEETS.OFF_LEASE_TRACKING,
    mongoCollection: SHEETS.OFF_LEASE_TRACKING,
    dynamicField: true
  },
  /* Stage 2 "Move To Stage", Reason = Purchased — the proof document
     (invoice / sale confirmation). A NAMED target, not the
     column-numbered `offleaseStage` one above: explicit request
     2026-12-08 ("col_355 PLS NAME"). This is a fixed, single field, so it
     belongs in the same shape as leaseExpiryDraft — the frontend asks for
     'proofFile' and the real column stays here, imported from the module
     that owns it, rather than a bare 355 travelling through the browser
     where nothing would catch it if that column ever moved. */
  offleaseMoveProof: {
    sheet: SHEETS.OFF_LEASE_TRACKING,
    mongoCollection: SHEETS.OFF_LEASE_TRACKING,
    fields: { proofFile: OL_MOVE_PROOF_FILE_COL }
  },
  /* The Off-Lease Container modal's Email Confirmation — BUG FOUND AND
     FIXED 2026-12-11 (live: SZLU9656796 and SZLU9181601 raised with a
     file attached, both landing with a blank Email Confirmation; three
     `_pending_uploads` rows for that same PDF, all attachTo: null, all
     status 'done' with a real Drive URL nothing ever read).

     Unlike every target above, this upload happens BEFORE its row
     exists — the file is uploaded inside the modal, and the Off-Lease
     Tracking row is only appended once that returns. So there is no
     rowNum to resolve against, and resolveAttachTo's rowNum/rowNums
     requirement made it silently return null, which is exactly how the
     file got orphaned.

     `byContainer` defers the lookup instead: the target carries the
     container number, and pendingUpload.service.js resolves it to the
     real row when the retry finally succeeds — by which point the row is
     long since created (it is appended milliseconds after the upload
     call returns, not minutes).

     Two columns, not one: 398 is the record of what was attached at
     intimation, 12 is Stage 1's own Email Notification field, which is
     pre-filled from the same file (see addToOffLeaseTrackingFast). */
  offleaseEmailConfirmation: {
    sheet: SHEETS.OFF_LEASE_TRACKING,
    mongoCollection: SHEETS.OFF_LEASE_TRACKING,
    byContainer: true,
    cols: [OL_EMAIL_CONFIRMATION_COL, OL_STAGE1_EMAIL_NOTIFICATION_COL]
  }
};

/** `rowNum` — a single row (the normal, single-item Save/Submit case).
 *  `rowNums` — several rows that all get the SAME uploaded file (the bulk
 *  form case, one file applied to every selected container at once). */
/* Exported for offleaseUploadAttach.test.js. This function is the single
   point where "what is this file for" becomes "which cell does it go in",
   and a null from it means the file is orphaned on a quota outage — which
   is exactly how 27 uploads were lost. It is worth a test. */
export function resolveAttachTo(attach, field, rowNum, rowNums, containerNos) {
  const target = attach && ATTACH_TARGETS[attach];
  if (!target) return null;
  /* Deferred, container-addressed target — see offleaseEmailConfirmation's
     own doc comment. One entry per container x column; the row number is
     deliberately absent and filled in later. */
  if (target.byContainer) {
    const containers = (Array.isArray(containerNos) ? containerNos : [containerNos])
      .map((c) => String(c || '').trim())
      .filter(Boolean);
    if (!containers.length) return null;
    const targets = [];
    for (const containerNo of containers) {
      for (const c of target.cols) {
        targets.push({ sheet: target.sheet, mongoCollection: target.mongoCollection, col: c, containerNo });
      }
    }
    return { targets };
  }
  let col;
  if (target.dynamicField) {
    const m = /^col_(\d+)$/.exec(String(field || ''));
    col = m ? parseInt(m[1], 10) : null;
  } else {
    col = target.fields?.[field];
  }
  if (col == null) return null;
  const rows = Array.isArray(rowNums) && rowNums.length ? rowNums : (rowNum ? [rowNum] : []);
  if (!rows.length) return null;
  const targets = rows.map((rn) => ({
    sheet: target.sheet,
    rowNum: rn,
    col,
    mongoCollection: target.mongoCollection,
    mongoKey: `row_${rn - 2}`,
    mongoField: `row.${col}`
  }));
  return targets.length === 1 ? targets[0] : { targets };
}

/**
 * POST /api/uploads — generic base64 -> Google Drive URL uploader, matching
 * the original's uploadToDrive(base64Data, mimeType, fileName) Apps Script
 * function, which had NO permission check of its own (any signed-in caller
 * could call it; the actual save/write action that uses the resulting URL is
 * separately permission-gated, e.g. requirePermission('verify')/('renew')/
 * ('offlease3')/('billing')). Session auth only — see routes/upload.routes.js.
 *
 * Supersedes the earlier billing-only POST /api/billing/upload (still present
 * for backward compatibility with anything already calling it), which wrongly
 * required the 'billing' permission for uploads that have nothing to do with
 * billing (off-lease photos, renewal PO scans, etc).
 *
 * `attach`/`field`/`rowNum` (all optional) — explicit request 2026-12-03
 * ("this issue I am facing again and again... the user should not be able
 * to see this error... it should add the data afterwards"): when the live
 * upload fails ONLY because the shared quota is exhausted right now
 * (uploadToDrive already returns null rather than throwing for that exact
 * case), this used to just silently drop the file forever. Now it's queued
 * for background retry (pendingUpload.service.js) instead, and the real
 * URL gets patched into the right row automatically once Drive accepts it
 * — the user never sees an error either way, but the file isn't lost.
 */
export async function uploadFile(req, res) {
  const { base64Data, mimeType, fileName, attach, field, rowNum, rowNums, containerNo, containerNos } = req.body;
  if (!base64Data || !fileName) {
    return res.status(400).json({ error: 'base64Data and fileName are required' });
  }
  const url = await uploadToDrive(base64Data, mimeType, fileName);
  if (!url) {
    await queuePendingUpload({ base64Data, mimeType, fileName, attachTo: resolveAttachTo(attach, field, rowNum, rowNums, containerNos || containerNo) });
  }
  res.json({ url });
}
