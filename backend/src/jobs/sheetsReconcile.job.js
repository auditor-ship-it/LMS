/**
 * Periodic Sheets -> Mongo reconciliation — catches direct manual edits made
 * in the live spreadsheet (outside the app) and keeps the Mongo backup
 * mirror in step. Runs on a cron schedule (jobs/index.js), gated behind
 * ENABLE_SHEETS_SYNC.
 *
 * Scope note: this pass only reconciles the sheets listed in
 * config/mongoSheetMapping.js (the ones the dashboard/tasks/roles domains
 * actually read from Mongo now) — not all 35 tabs. The original one-time
 * drop-and-recreate script (sheets-mongo-sync/syncSheetsToMongo.js) is left
 * untouched as a separate disaster-recovery tool; this job supersedes it
 * only for the sheets it covers, using incremental upserts instead of a
 * full wipe, per the "avoid dropping collections every time" requirement.
 *
 * SHEETS-FIRST, mostly — this job itself only ever reads Sheets and writes
 * Mongo, one direction. But as of the Mongo-first Fast-path family
 * (offlease.service.js's saveOffLeaseStageFast and friends, expiry.service.js's
 * completeDocumentStageFast/saveExpiryActionFast/saveRenewalDraftFast/
 * completeDocStageFast), some writes DO land on Mongo first and reach Sheets
 * later via jobs/outboxWorker.js — this comment used to say that worker
 * "was removed" (true on 2026-08-21, when it briefly was) — it was brought
 * back and is very much alive; see _hasPendingOutboxForSheet below for why
 * this job now has to know about it.
 */
import { getSheetData, getRange } from '../services/googleSheets.service.js';
import { getCollection, withTransaction } from '../services/mongo.service.js';
import { MONGO_SHEET_MAPPING, normalizeKey } from '../config/mongoSheetMapping.js';
import { SHEETS } from '../config/sheets.config.js';
import { OUTBOX_COLLECTION } from '../services/outbox.service.js';
import { applyManualMongoEdits } from './mongoEditPush.js';
import { safeStr } from '../utils/format.js';
import { logger } from '../utils/logger.js';
import { getGlobalQuotaLock } from '../utils/quotaLock.js';

const META_ID = '__meta__';

/**
 * BUG FOUND AND FIXED 2026-10-23: a Mongo-first Fast write (see file header)
 * patches Mongo immediately and queues its matching Sheets write for the
 * outbox worker to replay, typically seconds later but up to several
 * minutes under Sheets quota pressure. If THIS job's full-refresh for the
 * same sheet runs in that window, it reads Sheets BEFORE the queued write
 * has landed there, then deleteMany+insertMany's that stale snapshot over
 * the top of Mongo — wiping the Fast write's effect from Mongo until the
 * outbox replay eventually re-applies it (the replay's own
 * patchMongoMirrorRow call fixes it for good, but a user who just saved
 * could see it "disappear" in the meantime on a reload). Only matters for
 * fullRefresh sheets (keyed upserts don't wipe-and-rebuild) — and in
 * practice only SHEETS.DEPLOYED and SHEETS.OFF_LEASE_TRACKING, the two
 * sheets every currently-registered Fast-path kind targets.
 *
 * 2026-11-05: same bug hit a THIRD sheet — poAgreementHistory.service.js's
 * addPoAgreementHistoryEntry (added 2026-11-04) is Mongo-first too, but this
 * map was never extended for it. Confirmed live: a real backfilled period
 * wrote to Mongo, got wiped by this job's full-refresh before the outbox
 * replay landed it on the live sheet, and stayed wiped (sheet had it, Mongo
 * didn't) until the next cycle happened to read the now-correct sheet.
 * Added here so this exact race can't silently drop a future entry again.
 *
 * Same day, same sheet reason: addToOffLeaseTrackingFast (Lease Expiry's
 * "Off-Lease" button, "Google Sheets API rate limit was hit" blocking the
 * whole submission) is Mongo-first too, and its own outbox replay
 * (offlease.addToOffLeaseTrackingSheetWrite) writes to BOTH
 * SHEETS.OFF_LEASE_TRACKING (a new row) and SHEETS.DEPLOYED (marking it
 * off-leased) in the same action — the one 'offlease.' kind now needs to
 * protect two sheets, not one, so each prefix maps to a LIST of sheets
 * instead of a single sheet name. */
/* BUG FOUND AND FIXED 2026-12-15 ("sheet pe update kar raha hu tho mango pe
   read kyu nahi ho raha hai"). Confirmed live: the Deployed sheet had not
   been refreshed for 25 minutes — five cycles skipped in a row — and the
   only thing holding it was a single failed 'offlease.saveOffLeaseStage'
   entry, a STAGE SAVE ON AN OFF-LEASE CONTAINER, which cannot touch the
   Deployed sheet at all.

   The prefix below was written for one kind that genuinely writes both
   sheets (addToOffLeaseTrackingSheetWrite, see the note above), and it
   quietly conscripted its ~16 siblings along with it. Grep-verified across
   offlease.service.js: addToOffLeaseTrackingSheetWrite is the ONLY
   'offlease.' replay with any SHEETS.DEPLOYED reference; saveOffLeaseStage,
   saveOffLeaseApprovalAction, saveOffLeaseMoveToStage, saveOffLeaseHold,
   saveOffLeaseVoucherRaised and saveOffLeasePaymentDone have none.

   That mattered because a quota failure keeps an entry 'failed' through an
   escalating backoff (15s doubling to a 15 min cap), and 'failed' counts as
   still-queued here. Under sustained quota pressure there is nearly always
   one such entry, so the Deployed refresh starved and manual sheet edits
   stopped reaching Mongo.

   Narrowed by KIND, not by prefix. A kind listed in OUTBOX_KIND_SHEET_EXACT
   is taken from there and NOT from the prefix map, so the one kind that
   really does write both sheets still protects both. */
const OUTBOX_KIND_SHEET_EXACT = {
  'offlease.addToOffLeaseTrackingSheetWrite': [SHEETS.OFF_LEASE_TRACKING, SHEETS.DEPLOYED],
  /* The two verify kinds that write Deployed rather than New Lease, and
     the two roles kinds that touch one table rather than both. */
  'verify.updateLeasePeriod': [SHEETS.DEPLOYED],
  'verify.renewLeaseWithAgreement': [SHEETS.DEPLOYED],
  'roles.saveEmailPermission': [SHEETS.TEAM_ACCOUNTS],
  'roles.saveEmailSidebar': [SHEETS.SIDEBAR_ACCESS]
};

/* AUDIT 2026-12-16 — 20 of the 53 registered outbox kinds blocked NO
   fullRefresh sheet at all, so a Mongo-first write of any of them could be
   erased by the very next reconcile cycle: Mongo patched, Sheets write
   still queued, full refresh reads the unchanged Sheet and rebuilds the
   collection from it.

   Found from a live case ("mango pe update ho raha hai sheet pe kyu nahi
   aaraha hai"): a Verify approval sat in the New Lease mirror as
   Approved/dmo@crystalgroup.in while its verify.saveVerifyAction entry was
   parked failed on the quota lockout. New Lease is fullRefresh and nothing
   here covered it, so that approval was one cycle away from vanishing out
   of Mongo too, with the Sheet never having had it.

   Every kind below was mapped by reading what its own replay actually
   writes, not by guessing from the prefix. offleaseStage3Tab.* is
   deliberately absent: it publishes to 'Stage 3 Pending (Live)', which is
   not a mirrored sheet, so it has nothing to protect. */
const OUTBOX_KIND_SHEET_PREFIX = {
  'offlease.': [SHEETS.OFF_LEASE_TRACKING],
  'expiry.': [SHEETS.DEPLOYED],
  'poAgreementHistory.': [SHEETS.PO_AGREEMENT_HISTORY],
  'offleaseRemarks.': [SHEETS.OFF_LEASE_REMARKS],
  'renewRemarks.': [SHEETS.RENEW_REMARKS],
  'refunds.': [SHEETS.REFUNDS],
  'verify.': [SHEETS.NEW_LEASE],
  'newLeaseQueue.': [SHEETS.DEPLOYED, SHEETS.NEW_LEASE_REQUEST],
  'approve.': [SHEETS.OPERATION],
  /* addTeamAccount and removeTeamAccount write BOTH tables; the two
     single-table kinds are narrowed in the exact map above.

     NOTE, so nobody reads more protection into this than it gives: both
     roles tables are KEYED mirrors (naturalKeyColumn 0), and the gate in
     reconcileSheet only consults this map for fullRefresh sheets. So these
     two entries do nothing today — they record what these kinds write, and
     take effect if either table is ever remapped. A keyed reconcile
     overwrites a Mongo-first row from the Sheet rather than deleting the
     collection, so the exposure is a single stale row, not a wipe; closing
     that is a separate change to the gate itself, not to this table. */
  'roles.': [SHEETS.TEAM_ACCOUNTS, SHEETS.SIDEBAR_ACCESS],
  /* 2026-12-15: an upload now patches Mongo and queues its own cell write
     (upload.attachFileToCell). Exactly the same race as every entry above
     — a full refresh in that window would read a Sheet that has no URL in
     the cell yet and wipe the just-attached file out of Mongo. It can
     target any sheet an ATTACH_TARGETS entry names. */
  'upload.': [SHEETS.DEPLOYED, SHEETS.OFF_LEASE_TRACKING, SHEETS.PO_AGREEMENT_HISTORY]
};

/**
 * Does a queued write of `kind` target `sheetName`?
 *
 * One pure rule, so it can be tested without a database — the whole point
 * of the 2026-12-15 fix above is WHICH kinds block WHICH sheet, and that
 * question should not be locked inside a Mongo query. An exact entry wins
 * outright: a kind that names its own sheets is answered by those alone,
 * never widened again by its prefix.
 */
export function kindBlocksSheet(kind, sheetName) {
  const exact = OUTBOX_KIND_SHEET_EXACT[kind];
  if (exact) return exact.includes(sheetName);
  for (const [prefix, sheets] of Object.entries(OUTBOX_KIND_SHEET_PREFIX)) {
    if (String(kind || '').startsWith(prefix)) return sheets.includes(sheetName);
  }
  return false;
}

async function _hasPendingOutboxForSheet(sheetName) {
  /* distinct, not find: the unfinished set is tiny (a handful at any
     moment) and only the KINDS decide this, so one cheap round trip
     answers it and the rule itself stays in plain JavaScript above. */
  const kinds = await getCollection(OUTBOX_COLLECTION).distinct('kind', {
    status: { $in: ['pending', 'processing', 'failed'] }
  });
  return kinds.some((k) => kindBlocksSheet(k, sheetName));
}

/* STAGE-8's "Delivery Order" column (G) is a hyperlink in the live sheet;
 * values.get only ever returns its display text ("View DO"), never the
 * underlying URL — the URL lives in the cell's HYPERLINK() formula, which
 * needs a separate FORMULA-rendered read to recover. Done once here, at
 * reconcile time, and baked into the mirrored row — this is exactly the
 * enrichment stage8.service.js used to do on every live read (readDeliveryOrderLinks);
 * moving it here means the app itself never needs a second live call for it.
 * Best-effort: a failure just means this one column keeps its plain "View DO"
 * text in Mongo — degraded, not broken. */
const HYPERLINK_RE = /^\s*=\s*HYPERLINK\(\s*"([^"]+)"/i;
const S8_DELIVERY_ORDER_COL = 6; // 0-based — matches stage8.service.js's S8.DELIVERY_ORDER

async function _enrichStage8DeliveryOrderLinks(rows, ssId) {
  try {
    const cells = await getRange(SHEETS.FMS_STAGE8, 'G2:G', ssId, 'FORMULA');
    return rows.map((row, i) => {
      const m = HYPERLINK_RE.exec(safeStr(cells[i]?.[0]));
      return m ? Object.assign([...row], { [S8_DELIVERY_ORDER_COL]: m[1] }) : row;
    });
  } catch (e) {
    logger.error('[SYNC] STAGE-8 delivery-order link enrichment failed (non-fatal, plain text kept):', e?.message || e);
    return rows;
  }
}

/* Per-sheet post-processing hooks, keyed by sheet name — run on the raw rows
 * right after the fetch, before anything is written to Mongo. Only STAGE-8
 * needs one today; kept as a map (not a special-case if) so a future sheet
 * needing the same treatment is a one-line addition. */
const POST_FETCH_HOOKS = {
  [SHEETS.FMS_STAGE8]: _enrichStage8DeliveryOrderLinks
};

/** No reliable natural key exists for this sheet (verified — see
 *  mongoSheetMapping.js) and it has no write-through path in this pass, so
 *  there's nothing to lose by fully replacing its collection each cycle.
 *  Strictly more correct than a key-based upsert that would collapse rows
 *  sharing a duplicate key value.
 *
 *  Delete+insert run inside a single Mongo transaction — this sheet's
 *  collection is shared with the other independent apps' backends, each
 *  running this exact same reconciliation on their own schedule (see
 *  splendid-rolling-candy.md). Without the transaction, two processes'
 *  deleteMany/insertMany calls can interleave (A deletes, B deletes+inserts,
 *  A inserts) and leave the collection with double the real row count —
 *  confirmed 2026-07-31 via a doubled Lease Expiry "Overdue" KPI (302 instead
 *  of 151). Wrapping both calls in one transaction makes each process's
 *  refresh atomic, so concurrent runs serialize instead of interleaving. */
async function reconcileSheetFullRefresh(sheetName, headers, rows, allowEmpty) {
  const col = getCollection(sheetName);
  const now = new Date();

  if (!rows.length && !allowEmpty) {
    // A genuinely empty sheet is essentially impossible for anything mapped
    // as fullRefresh here WITHOUT allowEmpty (Deployed sheet, New Lease,
    // Operation sheet all carry live, ongoing business data) — a 0-row read
    // is far more likely a transient Sheets API hiccup (quota, timeout, a
    // malformed response that didn't throw) than reality. Wiping the mirror
    // on that basis deletes every row the whole app reads from while the
    // real spreadsheet is completely untouched — confirmed 2026-08-21, this
    // exact path zeroed out all three collections during a period of heavy
    // quota pressure. Skip the refresh entirely rather than risk it; the
    // next successful cycle (5 min later) re-syncs normally.
    //
    // allowEmpty (added 2026-10-03) exempts the append-only-log sheets
    // mapped here (Refunds and its five siblings — see mongoSheetMapping.js's
    // own comment) from this guard: for those, 0 live rows is a perfectly
    // normal state (nothing submitted yet, or everything since deleted), not
    // an implausible read failure. Without this exemption, the FIRST time
    // one of those sheets ever legitimately went to 0 rows, this guard
    // refused to ever reconcile it again — any stale/ghost doc left in the
    // mirror (e.g. from a row deleted directly in the sheet) stayed there
    // forever, since every subsequent cycle kept seeing "0 rows" and kept
    // skipping. Confirmed live 2026-10-03: a manually-deleted test Refunds
    // row left exactly this kind of permanent ghost in the mirror.
    logger.error(`[SYNC] Refusing to full-refresh ${sheetName}: fetched 0 rows — treating as a failed read, not a genuinely empty sheet. Mirror left untouched.`);
    return { sheetName, imported: 0, updated: 0, skippedBlankKey: 0, totalRows: 0, skippedEmptyGuard: true };
  }

  await withTransaction(async (session) => {
    await col.deleteMany({ _id: { $ne: META_ID } }, { session });
    // rows.length === 0 only reaches here via allowEmpty — insertMany throws
    // on an empty array, and there's nothing to insert anyway; the deleteMany
    // above already did the only thing a genuinely empty sheet needs.
    if (rows.length) {
      await col.insertMany(rows.map((row, i) => ({ key: `row_${i}`, row, deletedAt: null, createdAt: now, updatedAt: now })), { session });
    }
  });
  logger.info(`[SYNC] Inserted: ${rows.length}`);
  logger.info(`[SYNC] Updated: 0`);
  logger.info(`[SYNC] Skipped: 0`);
  return { sheetName, imported: rows.length, updated: 0, skippedBlankKey: 0, totalRows: rows.length };
}

async function reconcileSheetByKey(sheetName, mapping, rows) {
  const col = getCollection(sheetName);
  const now = new Date();

  const existingDocs = await col.find({ _id: { $ne: META_ID }, deletedAt: null }, { projection: { key: 1 } }).toArray();
  const existingKeys = new Set(existingDocs.map((d) => d.key));

  let imported = 0, updated = 0, skippedBlankKey = 0;
  const ops = [];
  const currentKeys = new Set();

  for (const row of rows) {
    const rawKey = row[mapping.naturalKeyColumn];
    if (rawKey == null || String(rawKey).trim() === '') { skippedBlankKey++; continue; }
    const key = normalizeKey(sheetName, rawKey);
    currentKeys.add(key);

    ops.push({
      updateOne: {
        filter: { key },
        update: { $set: { key, row, updatedAt: now, deletedAt: null }, $setOnInsert: { createdAt: now } },
        upsert: true
      }
    });
    if (existingKeys.has(key)) updated++; else imported++;
  }

  /* Soft-delete Mongo docs whose key no longer appears in the live sheet —
   * a row removed directly from the spreadsheet must stop being visible to
   * the app too. deletedAt (not a hard delete) matches the filter
   * getSheetDataFromMongo already reads through (deletedAt: null) and keeps
   * the doc recoverable if the removal was a mistake.
   *
   * BUG FOUND AND FIXED 2026-08-26: this function previously only ever
   * upserted rows found in the CURRENT sheet read — nothing here ever
   * noticed a key that used to exist and no longer does, so a manually
   * deleted row became a permanent "ghost" Mongo doc that the app kept
   * reading/showing forever once reads went Mongo-first (a removed lease
   * still listed in Verify Lease, a removed team member keeping their
   * permissions, etc.). The fullRefresh sheets (Deployed, Off-Lease
   * Tracking, Operation, ...) never had this problem — reconcileSheetFullRefresh
   * above wipes and rebuilds the whole collection every cycle, which
   * naturally drops anything no longer in the sheet. */
  const removedKeys = [...existingKeys].filter((k) => !currentKeys.has(k));
  let removed = 0;
  if (removedKeys.length) {
    const res = await col.updateMany({ key: { $in: removedKeys }, deletedAt: null }, { $set: { deletedAt: now, updatedAt: now } });
    removed = res.modifiedCount || 0;
  }

  if (ops.length) await col.bulkWrite(ops, { ordered: false });
  logger.info(`[SYNC] Inserted: ${imported}`);
  logger.info(`[SYNC] Updated: ${updated}`);
  logger.info(`[SYNC] Skipped: ${skippedBlankKey}`);
  if (removed) logger.info(`[SYNC] Removed (deleted from sheet): ${removed}`);
  return { sheetName, imported, updated, skippedBlankKey, removed, totalRows: rows.length };
}

export async function reconcileSheet(sheetName) {
  const mapping = MONGO_SHEET_MAPPING[sheetName];
  if (!mapping || (mapping.naturalKeyColumn == null && !mapping.fullRefresh)) return { sheetName, skipped: true };

  if (mapping.fullRefresh && await _hasPendingOutboxForSheet(sheetName)) {
    logger.warn(`[SYNC] Skipping full-refresh of ${sheetName}: a Mongo-first write is still queued for Sheets (outbox) — refreshing now would briefly wipe it from Mongo. Will retry next cycle.`);
    return { sheetName, skipped: true, skippedOutboxPending: true };
  }

  logger.info(`[SYNC] Fetching sheet: ${sheetName}`);
  // mapping.ssId: undefined for every sheet in the main lease-management
  // spreadsheet (getSheetData defaults to env.googleSheetId); set for
  // sheets living in a different workbook entirely (the external FMS
  // workbook's STAGE-8/9/10 — see mongoSheetMapping.js's entries).
  let { headers, rows } = await getSheetData(sheetName, mapping.ssId);
  logger.info(`[SYNC] Read ${rows.length} rows`);

  const postFetch = POST_FETCH_HOOKS[sheetName];
  if (postFetch && rows.length) rows = await postFetch(rows, mapping.ssId);

  // MONGO_EDIT_PUSH (default off): manual edits made to this Mongo mirror reach the Sheet before it is rebuilt.
  if (rows.length) rows = await applyManualMongoEdits(sheetName, mapping, rows);

  const col = getCollection(sheetName);
  const now = new Date();

  logger.info(`[SYNC] Updating collection: ${sheetName}`);
  await col.updateOne({ _id: META_ID }, { $set: { headers, updatedAt: now } }, { upsert: true });

  const result = mapping.fullRefresh
    ? await reconcileSheetFullRefresh(sheetName, headers, rows, mapping.allowEmpty)
    : await reconcileSheetByKey(sheetName, mapping, rows);

  logger.info(`[SYNC] Completed sheet: ${sheetName}`);
  return result;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* Longest a cycle will stand and wait for the global quota lock to clear
   before trying the next sheet anyway. Sized above the lockout itself, so
   a normal lock is always outwaited, but far below STALE_CYCLE_MS so a
   stuck lock still cannot hold the whole cycle hostage. */
const MAX_LOCK_WAIT_MS = 2 * 60 * 1000;

/**
 * How long to wait before the next sheet read, given the quota lock.
 *
 * A cycle used to treat a live lock as a verdict: every sheet threw
 * "already locked out" instantly and the whole cycle was over in 0.3s,
 * having read nothing, to be repeated five minutes later against
 * whatever the lock looked like then. A lock is a short pause, not a
 * failure - so wait it out and carry on. Returns 0 when there is no lock
 * (the common case, and the only one that costs nothing).
 */
export function lockWaitMs(now = Date.now(), lock = getGlobalQuotaLock()) {
  if (!lock || !lock.expiresAt) return 0;
  const left = lock.expiresAt - now;
  if (left <= 0) return 0;
  /* +1s so we resume just AFTER expiry rather than racing it. */
  return Math.min(left + 1000, MAX_LOCK_WAIT_MS);
}

// Guards against two overlapping cycles racing the SAME collection. Under
// quota pressure a single sheet's read can retry for 20-30+ seconds (5
// attempts, exponential backoff), so a full cycle across every mapped sheet
// can run long enough to still be in progress when the next 5-minute cron
// tick fires. node-cron does not serialize registrations — a second
// runSheetsReconciliation() would start concurrently, and two overlapping
// full-refresh transactions on the same fullRefresh collection (each its
// own delete-then-insert) can commit out of order: whichever finishes LAST
// wins, even if its own read was the slower/staler one. Confirmed
// 2026-08-21: Deployed sheet was found wiped to 0 documents mid-session
// with no error logged and no single reconcile run showing an empty read —
// consistent with exactly this race, not a bug in any one cycle's own logic.
let cycleInProgress = false;

let cycleCount = 0;

/**
 * Which sheets this cycle reads — see mongoSheetMapping's refreshEvery note.
 *
 * A sheet with refreshEvery N is read on one cycle in N. The sheet's own
 * position is folded into the test so the slow ones land on DIFFERENT
 * cycles instead of all bunching onto every Nth one, which would just
 * recreate the 24-sheet cycle periodically. Sheets due every cycle are
 * returned first, so the tabs people actually work in are refreshed before
 * the cycle has any chance to run long or trip the quota.
 */
export function sheetsDueThisCycle(cycle) {
  const names = Object.keys(MONGO_SHEET_MAPPING);
  const due = names.filter((name, i) => {
    const every = MONGO_SHEET_MAPPING[name].refreshEvery || 1;
    return every <= 1 || (cycle + i) % every === 0;
  });
  return due.sort((a, b) => (MONGO_SHEET_MAPPING[a].refreshEvery || 1) - (MONGO_SHEET_MAPPING[b].refreshEvery || 1));
}

/* A cycle that has run this long is not slow, it is stuck — the same
   reasoning, and the same remedy, as outboxWorker's STALE_PROCESSING_MS.
   A full 24-sheet cycle measured 6m40s, so 20 minutes cannot be reached by
   a healthy one even with every quota retry it is allowed. */
const STALE_CYCLE_MS = 20 * 60 * 1000;
let cycleStartedAt = 0;

/* What the last finished cycle actually did, surfaced on /api/health.
   This whole class of failure - the reconcile running on schedule but
   reading NOTHING, hour after hour - was invisible outside Render's logs
   for days (see quotaLock.js's note on the self-renewing lockout that
   caused it). sheetsRead is the number that matters: a cycle with
   sheetsDue > 0 and sheetsRead === 0 is a dead cycle, however healthy
   everything else looks. */
let lastCycle = { startedAt: null, endedAt: null, sheetsDue: 0, sheetsRead: 0, failures: [] };

export function getLastCycleInfo() {
  return {
    ...lastCycle,
    cycleInProgress,
    cycleStartedAt: cycleStartedAt ? new Date(cycleStartedAt).toISOString() : null
  };
}

export async function runSheetsReconciliation() {
  if (cycleInProgress) {
    const runningFor = Date.now() - cycleStartedAt;
    if (runningFor < STALE_CYCLE_MS) {
      logger.warn('[SYNC] Skipping sync cycle — a previous cycle is still running (likely quota-retry backlog).');
      return [];
    }
    /* BUG FOUND AND FIXED 2026-12-15: before this, the flag could only ever
       be cleared by the finally below, and a Google call that never settled
       (no HTTP timeout was set — see googleSheets.service.js) meant that
       finally was never reached. The job then skipped every cycle silently,
       for ever, and only a redeploy brought Sheets->Mongo back. Taking the
       flag back is safe: the abandoned cycle only ever writes whole-sheet
       refreshes, which are idempotent. */
    logger.error(`[SYNC ERROR] Previous sync cycle has been running for ${Math.round(runningFor / 60000)} min — abandoning it and starting a new one. A Sheets call most likely never returned.`);
  }
  cycleInProgress = true;
  const cycleStart = Date.now();
  cycleStartedAt = cycleStart;
  try {
    const sheetNames = sheetsDueThisCycle(cycleCount);
    cycleCount++;
    logger.info(`[SYNC] Starting sync cycle — ${sheetNames.length} of ${Object.keys(MONGO_SHEET_MAPPING).length} sheets due`);
    const results = [];
    let sheetsRead = 0;
    const failures = [];
    for (let i = 0; i < sheetNames.length; i++) {
      const sheetName = sheetNames[i];
      let didRead = false;
      const waitMs = lockWaitMs();
      if (waitMs > 0) {
        logger.warn(`[SYNC] Quota lock active - waiting ${Math.round(waitMs / 1000)}s before ${sheetName} instead of failing the rest of the cycle.`);
        await sleep(waitMs);
      }
      try {
        const r = await reconcileSheet(sheetName);
        results.push(r);
        didRead = !r?.skipped;
        if (didRead) sheetsRead++;
      } catch (err) {
        failures.push(`${sheetName}: ${String(err?.message || err).slice(0, 200)}`);
        logger.error(`[SYNC ERROR] Failed to fetch sheet ${sheetName}`);
        logger.error(`[SYNC ERROR] Reason: ${err?.message || err}`);
      }
      // A gap between sheets — 9 back-to-back full-sheet reads can burn
      // through the "requests per minute" cap on their own, even with nothing
      // else contending for it (confirmed 2026-08-08: this exact cycle hit the
      // wall on sheet 8 of 9; confirmed AGAIN 2026-08-26 that 1.5s wasn't
      // enough — this job alone, plus the FMS refresh two minutes later in
      // the same cycle, was tripping the GLOBAL quota lockout roughly every
      // 5 minutes, all day, independent of any real user traffic). Widened
      // to 4s: spreads these 9 reads over ~32s instead of ~12s, so fewer of
      // them land inside any single 60-second lookback window. Skip the
      // wait after the last sheet.
      /* Only after a sheet that actually issued a read — a suppressed or
         failed one spent no quota, so waiting after it buys nothing and
         just lengthens the cycle. */
      if (didRead && i < sheetNames.length - 1) await sleep(4000);
    }
    lastCycle = {
      startedAt: new Date(cycleStart).toISOString(),
      endedAt: new Date().toISOString(),
      sheetsDue: sheetNames.length,
      sheetsRead,
      failures
    };
    if (sheetNames.length && !sheetsRead) {
      logger.error(`[SYNC ERROR] Sync cycle read 0 of ${sheetNames.length} sheets due - Sheets->Mongo is NOT running. Check /api/health sheetsQuotaLock.`);
    }
    logger.info(`[SYNC] Sync cycle completed in ${((Date.now() - cycleStart) / 1000).toFixed(1)}s`);
    return results;
  } finally {
    cycleInProgress = false;
  }
}
