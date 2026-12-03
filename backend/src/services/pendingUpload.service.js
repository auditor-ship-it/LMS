/**
 * Background retry queue for file uploads that failed to reach Google
 * Drive only because the shared Sheets/Drive quota was exhausted at the
 * moment the user hit Submit — explicit request 2026-12-03 ("this issue I
 * am facing again and again... the user should not be able to see this
 * error... whatever sheets whenever sheets API is hit... it should add the
 * data afterwards"), live on Lease Expiry's bulk "Update Agreement" form.
 *
 * uploadToDrive (googleDrive.service.js) already swallows a genuine quota
 * error and returns null instead of throwing — BUT until now that meant
 * the file was simply LOST: the form still submitted (correct), but
 * nothing ever retried the upload, so the PO file / signed copy / other
 * file field just stayed permanently blank. This collection + worker fixes
 * that: a failed upload is queued here instead of discarded, a background
 * tick (pendingUploadWorker.js) keeps retrying it, and once Drive finally
 * accepts it, the real URL is patched into BOTH the Mongo mirror and the
 * live Sheet directly (not via the outbox — this worker already runs on
 * its own slow, quota-aware poll loop, so there's no need for a second
 * layer of replay queuing on top of it).
 *
 * `attachTo` is optional and is how a caller says "once this succeeds,
 * here's where the real URL belongs" — scoped narrowly for now to the one
 * flow that was actually reported (Lease Expiry's Renew & Document draft
 * file fields, see upload.controller.js's ATTACH_TARGETS map). A caller
 * that omits it gets the OLD behavior (best-effort, lost on quota failure)
 * — unchanged, zero risk to every other upload call site in the app until
 * each one is deliberately opted in the same way.
 */
import { getCollection } from './mongo.service.js';
import { uploadToDrive } from './googleDrive.service.js';
import { batchUpdateValues, colLetter } from './googleSheets.service.js';
import { logger } from '../utils/logger.js';

export const PENDING_UPLOADS_COLLECTION = '_pending_uploads';
const MAX_ATTEMPTS = 200; // background-only, never blocks a user — generous budget before giving up
const BATCH_SIZE = 10;

export async function queuePendingUpload({ base64Data, mimeType, fileName, attachTo }) {
  const doc = {
    base64Data,
    mimeType,
    fileName,
    attachTo: attachTo || null,
    status: 'pending',
    attempts: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
    resultUrl: null,
    error: null
  };
  const { insertedId } = await getCollection(PENDING_UPLOADS_COLLECTION).insertOne(doc);
  logger.warn(`[PENDING-UPLOAD] queued '${fileName}' for background retry (Drive/Sheets quota was exhausted on Submit)`);
  return insertedId;
}

/** One worker tick — retries every still-pending upload, oldest first.
 *  Each row is capped at MAX_ATTEMPTS so a permanently-bad file (corrupt
 *  data, wrong mime type) doesn't retry forever; everything else keeps
 *  trying indefinitely across ticks, same "self-heals once the outage
 *  clears" shape the outbox worker already uses for ordinary Sheets writes. */
export async function processPendingUploads() {
  const col = getCollection(PENDING_UPLOADS_COLLECTION);
  const due = await col.find({ status: 'pending', attempts: { $lt: MAX_ATTEMPTS } })
    .sort({ createdAt: 1 }).limit(BATCH_SIZE).toArray();
  if (!due.length) return;

  for (const doc of due) {
    try {
      const url = await uploadToDrive(doc.base64Data, doc.mimeType, doc.fileName);
      if (!url) {
        // Still quota-locked (uploadToDrive returns null rather than throwing on a quota error) — try again next tick.
        await col.updateOne({ _id: doc._id }, { $inc: { attempts: 1 }, $set: { updatedAt: new Date() } });
        continue;
      }

      await col.updateOne({ _id: doc._id }, { $set: { status: 'done', resultUrl: url, updatedAt: new Date() } });

      if (doc.attachTo) {
        /* `targets` — explicit request 2026-12-03: a BULK form submission
           applies one shared file to several containers at once (one
           upload, several rows), so this must patch every one of them, not
           just a single row — see upload.controller.js's resolveAttachTo
           for how a single rowNum vs. several get normalized into this
           same array shape before the doc is ever queued. */
        const targets = Array.isArray(doc.attachTo.targets) ? doc.attachTo.targets : [doc.attachTo];
        const sheetUpdates = [];
        for (const t of targets) {
          const { mongoCollection, mongoKey, mongoField, sheet, rowNum, col: colIdx } = t || {};
          if (mongoCollection && mongoKey && mongoField) {
            await getCollection(mongoCollection).updateOne({ key: mongoKey }, { $set: { [mongoField]: url, updatedAt: new Date() } });
          }
          if (sheet && rowNum && colIdx != null) {
            sheetUpdates.push({ range: `'${sheet}'!${colLetter(colIdx)}${rowNum}`, values: [[url]] });
          }
        }
        if (sheetUpdates.length) await batchUpdateValues(sheetUpdates);
      }
      logger.info(`[PENDING-UPLOAD] '${doc.fileName}' uploaded on retry (attempt ${doc.attempts + 1})${doc.attachTo ? ' — attached to its row' : ''}`);
    } catch (e) {
      await col.updateOne(
        { _id: doc._id },
        { $inc: { attempts: 1 }, $set: { updatedAt: new Date(), error: String(e?.message || e) } }
      );
      logger.error(`[PENDING-UPLOAD] retry failed for '${doc.fileName}':`, e?.message || e);
    }
  }
}
