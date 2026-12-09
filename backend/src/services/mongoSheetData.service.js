import { getCollection } from './mongo.service.js';
import { logger } from '../utils/logger.js';
import { cacheGetOrLoad, cacheRemove } from '../utils/memoryCache.js';
import { isCentral, centralGetByName, onCentralWrite } from './centralSheets.service.js';

// DATA_SOURCE=central: every central write drops this file's short read cache for that tab.
onCentralWrite((tab) => cacheRemove(`mongo_raw_v1:${tab}`));

const META_ID = '__meta__';

/**
 * MONGO-FIRST READS (restored 2026-08-26) — the live-Sheets-for-every-read
 * architecture (SHEETS-FIRST, 2026-08-21) turned out to make the app
 * unusably fragile against the shared project-wide Sheets quota: every page
 * load, poll, and open tab meant a live read, and any burst of traffic
 * (several tabs, several users, the background reconcile job) tripped the
 * "Google Sheets API rate limit" circuit breaker for everyone, repeatedly,
 * confirmed by the user across Off-Lease, My Task, Approve Lease and Lease
 * Expiry the same day. Reverting to reading the Mongo mirror for
 * display/list reads removes those pages from the live quota entirely.
 *
 * Only call sites already proven safe (no write derives a row NUMBER from
 * this read — see each call site's own comment, and
 * offlease.service.js's copyApprovedData for the one place that must NOT
 * use this) were switched. Writes still land on Sheets directly and patch
 * the mirror immediately after (patchMongoMirrorRow / inline getCollection
 * updates below), so the app's own actions still show up on the very next
 * read; only edits made directly in the raw spreadsheet, outside the app,
 * wait for the next scheduled reconcile cycle to appear.
 *
 * Drop-in replacement for googleSheets.service.js's getSheetData(sheetName),
 * reading from the Mongo mirror instead of the live spreadsheet. Returns the
 * exact same { headers, rows, values } shape so existing index-based
 * business logic (row[0], row[26], ...) needs zero changes — only the
 * import at the top of a service file changes.
 *
 * Each doc in the collection is either the one `_id: '__meta__'` header doc
 * ({ headers }) or a row doc ({ key, row, deletedAt? }) written by
 * jobs/sheetsReconcile.job.js (Sheets -> Mongo) or a write-side mirror patch
 * (patchMongoMirrorRow / inline getCollection updates). Soft-deleted rows
 * (deletedAt set) are excluded, same as if the row had actually been
 * removed from the sheet.
 *
 * `key: { $exists: true }` — every doc our own reconcile job writes always
 * gets a `key` (a real business key for by-key sheets, a synthetic `row_N`
 * for fullRefresh sheets). Docs with no `key` at all are foreign to this
 * pipeline and excluded as a defensive backstop.
 */
/**
 * Same rows as getSheetDataFromMongo, but keeping each row's Mongo `key`
 * alongside it — needed by the Mongo-first write path (offlease.service.js's
 * *Fast functions etc.) to target the exact doc to patch. Sorted by the
 * numeric suffix of `row_N` keys where present, so a container with more
 * than one row (Off-Lease Tracking's container numbers are not unique) is
 * scanned in the same order a live sheet read would see them, rather than
 * whatever order Mongo's own find() happens to return — that order isn't
 * guaranteed to match sheet position and picking the wrong duplicate would
 * patch the wrong row's data. Not a guarantee (an external edit since the
 * last reconcile can still reorder the real sheet) — just a best-effort
 * match; the authoritative background replay always re-resolves the row
 * itself from a fresh live read and corrects anything this got wrong.
 */
export async function getMongoRowsWithKeys(sheetName) {
  const col = getCollection(sheetName);
  const docs = await col.find({ _id: { $ne: META_ID }, deletedAt: null, key: { $exists: true } }).toArray();
  return docs
    .map((d) => ({ key: d.key, row: d.row || [] }))
    .sort((a, b) => {
      const na = parseInt(String(a.key).replace(/^row_/, ''), 10);
      const nb = parseInt(String(b.key).replace(/^row_/, ''), 10);
      const fa = Number.isFinite(na) ? na : Number.MAX_SAFE_INTEGER;
      const fb = Number.isFinite(nb) ? nb : Number.MAX_SAFE_INTEGER;
      return fa - fb;
    });
}

/* PERFORMANCE FIX 2026-08-28: this was completely uncached — every single
 * call did its own full-collection Mongo scan, no matter how many times the
 * SAME sheet was read within one request or across near-simultaneous
 * requests. Fine for a single call site, but this function is now called
 * from dozens of places across the app (today's whole Mongo-first read
 * migration), and some real request paths call it for the SAME large sheet
 * more than once — getOffLeaseContainerDetail alone triggers 4-5 of these,
 * including Operation sheet (1233 docs), which confirmed at ~4.3s for ONE
 * read alone. The combined, uncached total pushed some requests past 15-20s,
 * which the frontend then showed as a generic "quota exhausted" failure —
 * a performance regression, not an actual Sheets/quota problem.
 *
 * Short TTL (8s), a broad general-purpose cache for the many lower-stakes/
 * diagnostic/report call sites that don't already have their own dedicated
 * cache. Call sites where "write, then read, must show it instantly" already
 * matters keep their own purpose-built cache with its own explicit busting
 * (_deployedRawValues, getApproveData, getOffLeaseDashboardData, ...) — that
 * part is unchanged. BUG FOUND AND FIXED 2026-09-03: this cache ALSO sits
 * directly in front of every one of those purpose-built caches' own reload
 * (they all call getSheetDataFromMongo internally), so busting only the
 * outer, purpose-built cache was not enough — this inner one, being
 * general/shared, was very likely still warm from an unrelated recent read
 * and would still serve up to 8s of stale data regardless. patchMongoMirrorRow
 * now busts this cache too on every successful patch, which fixes every one
 * of its callers at once rather than requiring each to separately know about
 * and invalidate both layers. 8s remains the bound for anything that reaches
 * this cache WITHOUT going through a patchMongoMirrorRow write in between.
 *
 * RAISED 8s -> 60s 2026-10-28 ("it's taking so much time to load details...
 * 20-25s to 2s max"): the 8s window meant almost every real container-detail
 * load (which alone reads 4-5 of this cache's sheets, one of them 1700+
 * rows) was still cache-cold for most of its own reads, let alone a
 * SEPARATE request moments later — so the cache mainly absorbed bursts of
 * near-simultaneous requests, not the much more common "staff member
 * browsing through several containers in the same minute" pattern. Safe to
 * raise because every write path that bypasses the Mongo-first *Fast
 * functions already busts this cache explicitly on success
 * (patchMongoMirrorRow/appendMongoMirrorRow/upsertMongoMirrorRowByKey/
 * softDeleteMongoMirrorByKey all call cacheRemove(`mongo_raw_v1:...`) — see
 * each one's own doc comment) — so "my own just-completed action shows
 * stale" is already independent of this TTL, not bounded by it. BUG FOUND
 * AND FIXED same day as this raise: approve.service.js's 3 direct Operation-
 * sheet writes were the one remaining caller that bypassed ALL of the above
 * (it only busted its own APPROVE_DATA_CACHE_KEY) — now also busts this
 * cache explicitly, closing the only gap a longer TTL would have made
 * meaningfully worse. Direct edits made in the live spreadsheet OUTSIDE
 * this app were never bounded by this TTL to begin with — Mongo itself
 * doesn't have that edit until the next scheduled reconcile (sheetsReconcile
 * .job.js, up to 5 min) regardless of this cache, so 60s changes nothing
 * for that case either. */
const MONGO_RAW_CACHE_TTL_SECS = 60;

export async function getSheetDataFromMongo(sheetName) {
  return cacheGetOrLoad(`mongo_raw_v1:${sheetName}`, MONGO_RAW_CACHE_TTL_SECS, async () => {
    if (isCentral()) return centralGetByName(sheetName);
    const start = process.hrtime.bigint();
    const col = getCollection(sheetName);
    const [metaDoc, docs] = await Promise.all([
      col.findOne({ _id: META_ID }),
      col.find({ _id: { $ne: META_ID }, deletedAt: null, key: { $exists: true } }).toArray()
    ]);
    const headers = metaDoc?.headers || [];
    let rows = docs.map((d) => d.row || []);

    /* FOREIGN-SHAPE FALLBACK — added 2026-12-09 after a live blackout.
       The `key: { $exists: true }` filter above is a backstop against docs
       this app didn't write. On 2026-12-09, 09:46-09:56 UTC, something else
       sharing this database replaced every row of 'Deployed sheet' with its
       own mirror shape — numeric `_id`, a `row` array, NO `key` (the shape
       centralSheets.service.js documents as the Accounts-Collection
       mirror). The filter then matched nothing, so Lease Expiry, Deployed
       Summary, My Task and the PO & Agreement Tracker all rendered as
       completely empty for ten minutes, with no error anywhere — the sheet
       itself was fine the whole time. Our own 5-minute reconcile repaired
       it, but a silent blank page is the worst possible failure mode here:
       a user reads "no pending lease expiries" as fact.

       So: if the keyed read comes back EMPTY but the collection does hold
       usable unkeyed rows, serve those and log an error. Displaying real
       data from a foreign writer beats showing nothing. Ordered by numeric
       `_id` when that shape is present, since for a fullRefresh sheet the
       index IS the sheet row order (same thing our own `row_N` keys mean).

       Deliberately NOT extended to getMongoRowsWithKeys below: that feeds
       the Mongo-first WRITE path, which needs a real key to target a
       specific doc. Writing blind into a foreign doc would corrupt it. A
       write during such a window should fail loudly, not guess. */
    if (!rows.length) {
      const unkeyed = await col.find({ _id: { $ne: META_ID }, deletedAt: null, row: { $type: 'array' } }).toArray();
      if (unkeyed.length) {
        logger.error(
          `[DB] ${sheetName}: keyed read returned 0 rows but ${unkeyed.length} unkeyed doc(s) are present — ` +
          `another writer has replaced this mirror in a foreign shape. Serving the unkeyed rows so the app ` +
          `does not render blank. The next reconcile should restore our own key:row_N shape.`
        );
        rows = unkeyed
          .slice()
          .sort((a, b) => (typeof a._id === 'number' && typeof b._id === 'number' ? a._id - b._id : 0))
          .map((d) => d.row || []);
      }
    }

    const values = headers.length ? [headers, ...rows] : rows;
    const durationMs = Number(process.hrtime.bigint() - start) / 1e6;
    logger.debug(`[DB] Collection: ${sheetName} | Operation: find (full read) | Returned: ${rows.length} documents | Duration: ${durationMs.toFixed(1)}ms`);
    return { headers, rows, values };
  });
}

function _colIndexFromLetter(letter) {
  let idx = 0;
  for (const ch of letter) idx = idx * 26 + (ch.charCodeAt(0) - 64);
  return idx - 1; // 0-based
}

/**
 * Keeps the Mongo mirror in step with a direct-to-Sheets write, RIGHT AWAY,
 * instead of waiting for the next scheduled reconciliation (up to 5 minutes
 * — jobs/sheetsReconcile.job.js).
 *
 * Two sheet-keying shapes exist (see mongoSheetMapping.js), and the caller
 * must pass the right handle for whichever one `sheetName` is:
 *   - `fullRefresh` sheets with no reliable natural key (e.g. SHEETS.DEPLOYED)
 *     — key off row POSITION (`row_<i>`). Pass `targetRow`, the exact 1-based
 *     sheet row the caller already resolved from a fresh read (the same
 *     value used to build `updates`); leave `opts.key` unset.
 *   - `naturalKeyColumn` (by-key) sheets (e.g. SHEETS.NEW_LEASE) — key off
 *     that column's value. Pass `opts.key` (normalizeKey(sheetName, id)) —
 *     `targetRow` is still needed to match `updates`' ranges, but is NOT
 *     used to derive the Mongo key in this mode.
 *
 * `updates` is the SAME {range, values} array already sent to
 * batchUpdateValues/updateRange — the Mongo patch is parsed OUT of it rather
 * than built separately, so it can never drift from what was actually
 * written to Sheets. Anything not a single-cell `'Sheet'!COLtargetRow` range
 * (e.g. a header-widening range) is ignored rather than guessed at.
 *
 * Added 2026-08-20 for the "Renew & Document should reflect instantly"
 * request — these writes (renewLeaseWithAgreement, updateLeasePeriod,
 * completeDocStage, completeDocumentStage, saveExpiryAction,
 * uploadAndSaveDeployedDocument, updateVerifyLeaseFields) go straight to
 * Sheets with no Mongo-first path, so a GET reading the mirror used to show
 * stale data until the next reconciliation cycle caught up.
 *
 * Best-effort: a failure here must not fail the write that already
 * succeeded in Sheets — the scheduled reconciliation still catches up
 * regardless, just not instantly.
 */
export async function patchMongoMirrorRow(sheetName, targetRow, updates, opts = {}) {
  // Central mode: the write itself already landed in the central table — nothing to mirror.
  if (isCentral()) { cacheRemove(`mongo_raw_v1:${sheetName}`); return; }
  try {
    const re = new RegExp(`^'?${sheetName}'?!([A-Z]+)${targetRow}(?::[A-Z]+${targetRow})?$`);
    const patch = {};
    for (const u of updates || []) {
      const m = String(u?.range || '').match(re);
      if (!m) continue;
      const idx = _colIndexFromLetter(m[1]);
      const val = u.values?.[0]?.[0];
      patch[`row.${idx}`] = val == null ? '' : val;
    }
    if (!Object.keys(patch).length) return;

    const key = opts.key ?? `row_${targetRow - 2}`;
    const res = await getCollection(sheetName).updateOne({ key }, { $set: { ...patch, updatedAt: new Date() } });
    logger.debug(`[DB] Collection: ${sheetName} | Operation: update (mirror patch) | Key: ${key} | Cells: ${Object.keys(patch).length} | Matched: ${res.matchedCount}`);
    /* BUG FOUND AND FIXED 2026-09-03: getSheetDataFromMongo above has its OWN
       8s cache (mongo_raw_v1:<sheetName>), completely separate from whatever
       purpose-built cache a caller like _deployedRawValues (expiry.service.js)
       already busts after its own write. Busting only the outer cache was
       not enough — if this inner one was still warm from an unrelated recent
       read (very likely, since it's shared/general-purpose), the very next
       read after a write could still see the pre-write snapshot for up to
       8 more seconds even though the outer cache was correctly cleared.
       Confirmed live: Renew & Document's "Update" action busted
       DEPLOYED_RAW_CACHE_KEY correctly, but the container still showed
       un-migrated on the immediate reload. Busting THIS cache here, in the
       one function every one of these write paths already calls, fixes it
       for all of them at once — including any future caller of
       patchMongoMirrorRow — rather than requiring every call site to know
       about and bust two separate cache layers individually. */
    cacheRemove(`mongo_raw_v1:${sheetName}`);
  } catch (e) {
    logger.error(`[MIRROR-PATCH] ${sheetName} row ${targetRow} patch failed (non-fatal — scheduled reconcile will catch up within 5 min):`, e?.message || e);
  }
}

/**
 * Append-only counterpart to patchMongoMirrorRow, for the position-keyed
 * (`row_N`, fullRefresh) append-only log sheets — Off-Lease Remarks, Off-Lease
 * Move History, Stage 9 Movement, Renewal Log, Login Time Log. Those sheets
 * are never upserted by a natural key (none exists), so a just-appended row
 * has no existing mirror doc for patchMongoMirrorRow to match — it needs a
 * brand new doc instead, keyed one past whatever `row_N` already exists.
 *
 * Best-effort, same as patchMongoMirrorRow: the live Sheets append already
 * succeeded by the time this runs, so a failure here just means the
 * scheduled reconciliation (up to 5 min later) is what makes the new row
 * visible to Mongo-mirror reads instead of this call doing it instantly.
 */
export async function appendMongoMirrorRow(sheetName, row) {
  if (isCentral()) { cacheRemove(`mongo_raw_v1:${sheetName}`); return; } // already appended centrally
  try {
    const col = getCollection(sheetName);
    const existing = await col.find({ _id: { $ne: META_ID }, key: { $exists: true } }, { projection: { key: 1 } }).toArray();
    const maxN = existing.reduce((max, d) => {
      const n = parseInt(String(d.key).replace(/^row_/, ''), 10);
      return Number.isFinite(n) && n > max ? n : max;
    }, -1);
    const now = new Date();
    await col.insertOne({ key: `row_${maxN + 1}`, row, deletedAt: null, createdAt: now, updatedAt: now });
    cacheRemove(`mongo_raw_v1:${sheetName}`);
  } catch (e) {
    logger.error(`[MIRROR-APPEND] ${sheetName} append failed (non-fatal — scheduled reconcile will catch up within 5 min):`, e?.message || e);
  }
}

/**
 * For a NATURAL-KEY (by-key) sheet's brand-new row — just appended live via
 * appendRow — that has no existing mirror doc yet for patchMongoMirrorRow to
 * match against (that one only UPDATEs an existing doc by key). Upserts so
 * it's safe even if a doc for this key somehow already exists (e.g. a prior
 * soft-deleted row being re-added with the same email).
 *
 * Added for roles.service.js's Team Accounts/Sidebar Access (both
 * naturalKeyColumn:0/Email per mongoSheetMapping.js) — same "live write, then
 * patch the mirror immediately" convention appendMongoMirrorRow/
 * patchMongoMirrorRow already use for position-keyed/existing-row sheets.
 * Best-effort, same as those: the live Sheets append already succeeded by
 * the time this runs, so a failure here just means the scheduled
 * reconciliation (up to 5 min later) is what catches the new row up instead
 * of this call doing it instantly.
 */
export async function upsertMongoMirrorRowByKey(sheetName, key, row) {
  try {
    const now = new Date();
    await getCollection(sheetName).updateOne(
      { key },
      { $set: { key, row, updatedAt: now, deletedAt: null }, $setOnInsert: { createdAt: now } },
      { upsert: true }
    );
    cacheRemove(`mongo_raw_v1:${sheetName}`);
  } catch (e) {
    logger.error(`[MIRROR-UPSERT] ${sheetName} key ${key} upsert failed (non-fatal — scheduled reconcile will catch up within 5 min):`, e?.message || e);
  }
}

/**
 * For a NATURAL-KEY (by-key) sheet's row just removed live via deleteRows —
 * marks the matching mirror doc deletedAt, same shape the background
 * reconcile job's own reconcileSheetByKey already uses for a row that
 * disappeared from the live sheet, so getSheetDataFromMongo's existing
 * `deletedAt: null` read filter excludes it identically whether the
 * reconcile job or this immediate patch is what caught the removal.
 * Best-effort/non-fatal, same as the other mirror-patch helpers above.
 */
/**
 * Direct field patch for a position-keyed (row_N) mirror doc already known by
 * its exact Mongo `key` — the append-only-sheet counterpart to
 * patchMongoMirrorRow above (that one only works from a live-Sheets
 * {range, values} array already sent to Sheets). Added 2026-11-23 for
 * Off-Lease Remarks' edit path ("the user should not be able to see this
 * error, they can submit and move ahead") — that path now patches Mongo
 * first and queues the live-Sheets write via the outbox, instead of writing
 * Sheets directly and surfacing a raw quota error.
 *
 * `fieldUpdates` is { colIndex: value } (0-based column index -> new value).
 * UNLIKE the other helpers in this file, this is NOT best-effort/non-fatal —
 * this IS the write itself (nothing has reached Sheets yet), so a failure
 * here must propagate to the caller instead of being swallowed.
 */
export async function patchMongoMirrorRowByKey(sheetName, key, fieldUpdates) {
  const col = getCollection(sheetName);
  const doc = await col.findOne({ key });
  if (!doc) throw new Error(`No mirror row found for ${sheetName} key ${key}`);
  const row = [...(doc.row || [])];
  for (const [idx, val] of Object.entries(fieldUpdates)) row[Number(idx)] = val;
  await col.updateOne({ key }, { $set: { row, updatedAt: new Date() } });
  cacheRemove(`mongo_raw_v1:${sheetName}`);
}

export async function softDeleteMongoMirrorByKey(sheetName, key) {
  try {
    const now = new Date();
    await getCollection(sheetName).updateOne({ key, deletedAt: null }, { $set: { deletedAt: now, updatedAt: now } });
    cacheRemove(`mongo_raw_v1:${sheetName}`);
  } catch (e) {
    logger.error(`[MIRROR-SOFT-DELETE] ${sheetName} key ${key} soft-delete failed (non-fatal — scheduled reconcile will catch up within 5 min):`, e?.message || e);
  }
}
