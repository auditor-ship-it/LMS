import { uploadToDrive } from '../services/googleDrive.service.js';
import { queuePendingUpload } from '../services/pendingUpload.service.js';
import { SHEETS } from '../config/sheets.config.js';
import { SIGNED_COPY_COL, DRAFT_PO_FILE_COL, DRAFT_OTHER_FILE_COL } from '../services/expiry.service.js';
import { OL_MOVE_PROOF_FILE_COL } from '../services/offlease.service.js';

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
  }
};

/** `rowNum` — a single row (the normal, single-item Save/Submit case).
 *  `rowNums` — several rows that all get the SAME uploaded file (the bulk
 *  form case, one file applied to every selected container at once). */
function resolveAttachTo(attach, field, rowNum, rowNums) {
  const target = attach && ATTACH_TARGETS[attach];
  if (!target) return null;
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
  const { base64Data, mimeType, fileName, attach, field, rowNum, rowNums } = req.body;
  if (!base64Data || !fileName) {
    return res.status(400).json({ error: 'base64Data and fileName are required' });
  }
  const url = await uploadToDrive(base64Data, mimeType, fileName);
  if (!url) {
    await queuePendingUpload({ base64Data, mimeType, fileName, attachTo: resolveAttachTo(attach, field, rowNum, rowNums) });
  }
  res.json({ url });
}
