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
import { cacheRemove } from '../utils/memoryCache.js';
import { logger } from '../utils/logger.js';

export const PENDING_UPLOADS_COLLECTION = '_pending_uploads';

/**
 * A target that names a CONTAINER instead of a row — see
 * upload.controller.js's offleaseEmailConfirmation entry for why that
 * exists (the file is uploaded before its row is created, so there is no
 * row number to record at queue time). Resolves to the live row now, when
 * the upload has finally gone through and the row certainly exists.
 *
 * The LAST matching row wins. Container numbers are NOT unique on this
 * sheet — the same box is re-leased and off-leased again (TRIU6681671 has
 * two rows) — and the row this file belongs to is the one just created,
 * which is the newest. Matching the first would attach today's mail to a
 * cycle that closed months ago.
 *
 * Returns null when the container cannot be found at all, which leaves the
 * upload recorded as done with its Drive URL still on the doc: recoverable
 * by hand, which is what the orphaned entries this fixes already were.
 */
/** The pure half of the lookup above: newest mirror doc whose column 0 is
 *  this container, or null. Split out and exported so it can be tested
 *  without Mongo — see offleaseUploadAttach.test.js. */
export function _pickNewestRowForContainer(docs, containerNo, matchCol = 0) {
  const norm = (v) => String(v || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  const want = norm(containerNo);
  if (!want) return null;
  let hit = null;
  for (const d of docs || []) {
    /* matchCol (added 2026-12-15): Off-Lease Tracking keeps the container
       number in column 0, but 'Master Po and Agremnet data' keeps it in
       column 1 (Timestamp is 0) — see PO_HISTORY_CONTAINER_COL. Defaulted
       to 0 so every existing caller and queued doc behaves exactly as
       before. */
    if (norm((d.row || [])[matchCol]) !== want) continue;
    const n = parseInt(String(d.key).replace('row_', ''), 10);
    if (!Number.isFinite(n)) continue;
    if (!hit || n > hit.n) hit = { n, key: d.key };
  }
  return hit;
}

async function _resolveContainerTarget(t) {
  const docs = await getCollection(t.mongoCollection)
    .find({ key: { $exists: true } }).toArray();
  const hit = _pickNewestRowForContainer(docs, t.containerNo, t.matchCol ?? 0);
  if (!hit) return null;
  // mongoKey is row_<n> and the sheet row is n + 2 — the same offset every
  // writer in offlease.service.js uses (`key: row_${rn - 2}`).
  return { ...t, mongoKey: hit.key, mongoField: `row.${t.col}`, rowNum: hit.n + 2 };
}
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
        const targets = await resolveAttachTargets(doc.attachTo, doc.fileName);
        const sheetUpdates = await attachUrlToTargets(targets, url);
        /* This worker is NOT a request path — a live Sheets write here is
           correct and is the whole point of the retry queue. The request
           path takes the Mongo-first route instead; see
           attachFileToCellSheetWrite below. */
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

/**
 * The queue doc's `attachTo` turned into concrete, row-addressed targets.
 *
 * `targets` — explicit request 2026-12-03: a BULK form submission applies
 * one shared file to several containers at once (one upload, several
 * rows), so this must cover every one of them, not just a single row —
 * see upload.controller.js's resolveAttachTo for how a single rowNum vs.
 * several get normalized into this same array shape.
 *
 * A container-addressed target carries no row of its own — it is resolved
 * against the live mirror here. Anything that fails to resolve is dropped
 * rather than patching the wrong row.
 */
export async function resolveAttachTargets(attachTo, fileName = '') {
  const rawTargets = Array.isArray(attachTo?.targets) ? attachTo.targets : [attachTo];
  const targets = [];
  for (const t of rawTargets) {
    if (!t) continue;
    if (t.containerNo && !t.mongoKey) {
      const resolved = await _resolveContainerTarget(t);
      if (resolved) targets.push(resolved);
      else logger.error(`[PENDING-UPLOAD] '${fileName}': no row found for container ${t.containerNo} — URL not attached`);
      continue;
    }
    targets.push(t);
  }
  return targets;
}

/**
 * Writes `url` into each target's Mongo mirror cell and returns the
 * matching Sheets updates for the caller to apply however it should —
 * directly (the retry worker) or through the outbox (a request path).
 *
 * Mongo is patched here either way, so the app shows the file immediately:
 * every read in this codebase goes to the mirror, not to Sheets.
 */
export async function attachUrlToTargets(targets, url) {
  const sheetUpdates = [];
  const touchedSheets = new Set();
  for (const t of targets || []) {
    const { mongoCollection, mongoKey, mongoField, sheet, rowNum, col: colIdx } = t || {};
    if (mongoCollection && mongoKey && mongoField) {
      await getCollection(mongoCollection).updateOne({ key: mongoKey }, { $set: { [mongoField]: url, updatedAt: new Date() } });
      touchedSheets.add(mongoCollection);
    }
    if (sheet && rowNum && colIdx != null) {
      sheetUpdates.push({ range: `'${sheet}'!${colLetter(colIdx)}${rowNum}`, values: [[url]] });
    }
  }
  /* getSheetDataFromMongo's own 8s cache (mongo_raw_v1:<sheet>) — without
     this the page that just uploaded can re-read a pre-patch snapshot and
     look as though nothing was saved. Same reasoning as
     patchMongoMirrorRow's, which every other mirror-patching write path
     already relies on. */
  for (const sheetName of touchedSheets) cacheRemove(`mongo_raw_v1:${sheetName}`);
  return sheetUpdates;
}

/**
 * Outbox replay target for an attachment made from a REQUEST path
 * (upload.controller.js's uploadFile, when the Drive upload succeeded
 * first time). Registered as 'upload.attachFileToCell'.
 *
 * Deliberately dumb: its argument is the finished list of cell writes,
 * resolved when the upload happened. It re-reads nothing and guards on
 * nothing, so it has no state to disagree with later and cannot return
 * INVALID_STATE the way the re-reading replays can — a file URL is also
 * never in conflict with anything, it is simply the address of a file
 * that now exists.
 */
export async function attachFileToCellSheetWrite(sheetUpdates) {
  if (!Array.isArray(sheetUpdates) || !sheetUpdates.length) return 'OK';
  await batchUpdateValues(sheetUpdates);
  return 'OK';
}
