/**
 * Drains _sync_outbox (see outbox.service.js) — every Mongo-first write
 * enqueues an entry here, and this poll loop is what actually replays the
 * matching write against Google Sheets, asynchronously, after the HTTP
 * request that made the write has already responded.
 *
 * Rate-limit handling is scoped ENTIRELY to this module: a Sheets quota hit
 * pauses only this worker's own claiming (workerPausedUntil) — Mongo-backed
 * API traffic (every read, and the fast-path Mongo writes) must keep
 * working normally even while this worker is backing off.
 */
import { getCollection } from '../services/mongo.service.js';
import { resolveReplay } from './outboxRegistry.js';
import { isGoogleQuotaError } from '../middlewares/errorHandler.js';
import { OUTBOX_COLLECTION } from '../services/outbox.service.js';
import { runAsOutboxReplay } from '../utils/replayContext.js';
import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';
import { getGlobalQuotaLock } from '../utils/quotaLock.js';

const BATCH_SIZE = 20;
const BASE_DELAY_MS = 15000; // 15s, doubles per attempt
const MAX_DELAY_MS = 15 * 60 * 1000; // 15 min cap
/* How long the worker stands down after a REAL Google quota error (2026-12-16:
   5 min -> 2 min, env-tunable). Google's limit is per minute and resets in 60
   seconds, so 5 minutes was waiting four minutes for nothing; and because the
   retry after a pause usually met a still-live lock (see tick) and paused
   again, the real wait compounded into hours. Two minutes clears one full
   reset window with margin while still being a genuine back-off. */
const QUOTA_PAUSE_MS = (Number(process.env.OUTBOX_QUOTA_PAUSE_SECONDS) || 120) * 1000;

/* The delivery target for a Mongo-first write reaching Sheets. Not enforced -
   Google being down cannot be out-retried - but measured and shouted about
   (getOutboxBacklog, /api/health, the [OUTBOX SLA] log line) so a breach is
   seen in minutes instead of being found by a user an hour later. */
const OUTBOX_SLA_MS = (Number(process.env.OUTBOX_SLA_MINUTES) || 30) * 60 * 1000;
// BUG FOUND AND FIXED 2026-10-17 ("there should be a log that which... are
// left to be added in the sheet" — building that log surfaced this): a
// process restart (deploy, crash) between claimBatch setting an entry to
// 'processing' and markDone/markFailure running orphans it forever — the
// claim query only ever looked at 'pending'/'failed', so a 'processing'
// entry was never reclaimed by anything. Confirmed live: 84 entries stuck
// in 'processing' since 2026-10-10, their Sheets writes never replayed, no
// error logged anywhere — a silent week-long Mongo/Sheet desync. A real
// write only ever takes seconds, so anything still 'processing' after this
// long is abandoned, not slow — safe to treat as claimable again.
const STALE_PROCESSING_MS = 10 * 60 * 1000; // 10 min

// BUG FOUND AND FIXED 2026-10-23 (same user request that asked for a Fast
// path on Save/Submit — reviewing the existing worker surfaced this): a
// replay that returns one of these guard-rejection sentinels (the record's
// state in live Sheets no longer matches what the Mongo-first write assumed
// — e.g. someone else already approved/sent-back the row in the meantime)
// was being treated as a SUCCESS and marked 'done', because it didn't
// throw. Nothing was actually written to Sheets, and there was no trace of
// that anywhere — the queued change was silently dropped. These are the
// exact sentinel strings every registered replay target in this codebase
// uses for "guard rejected, nothing written" (grep-verified across
// expiry.service.js and offlease.service.js — 'OK' is the only success
// sentinel; everything else these functions return on success is either
// 'OK' or a free-form success sentence, never one of these all-caps ones).
const GUARD_REJECTION_SENTINELS = new Set(['ALREADY_PROCESSED', 'INVALID_STATE', 'MISSING_PO_OR_AGR', 'AWAITING_APPROVAL']);

/* How many times a guard rejection is retried before it is accepted as real
   — see markGuardRejection. Three attempts with the escalating backoff
   below spans roughly a minute, which is far longer than the seconds a
   dependent write needs, and short enough that a genuine rejection still
   surfaces quickly on the Sync Status page. */
const GUARD_REJECTION_MAX_ATTEMPTS = 3;

let workerPausedUntil = 0;
let ticking = false;
let intervalHandle = null;

async function claimBatch(col) {
  const now = new Date();
  const due = await col.find({
    $or: [
      { status: { $in: ['pending', 'failed'] }, nextAttemptAt: { $lte: now } },
      { status: 'processing', updatedAt: { $lte: new Date(now - STALE_PROCESSING_MS) } }
    ]
  }).sort({ nextAttemptAt: 1 }).limit(BATCH_SIZE).toArray();

  const claimed = [];
  for (const entry of due) {
    const res = await col.findOneAndUpdate(
      { _id: entry._id, status: entry.status },
      { $set: { status: 'processing', updatedAt: now } },
      { returnDocument: 'after' }
    );
    if (res) claimed.push(res);
  }
  return claimed;
}

async function markDone(col, entry, durationMs) {
  const now = new Date();
  await col.updateOne({ _id: entry._id }, { $set: { status: 'done', completedAt: now, updatedAt: now, lastError: null } });
  logger.info(`[OUTBOX] Replayed to Sheets | Kind: ${entry.kind} | Duration: ${durationMs.toFixed(1)}ms`);
}

/** See GUARD_REJECTION_SENTINELS above — a terminal state distinct from
 *  'done' (nothing was actually written) and from 'dead' (this isn't a
 *  failure that exhausted retries). Surfaced on the Sync Status page for
 *  manual review. Only reached once the retries below are exhausted. */
async function markSkipped(col, entry, result, attempts) {
  const now = new Date();
  await col.updateOne({ _id: entry._id }, {
    $set: { status: 'skipped', completedAt: now, updatedAt: now, attempts, lastError: `Replay returned '${result}' ${GUARD_REJECTION_MAX_ATTEMPTS} times — nothing was written to Sheets. The record's state in Sheets genuinely does not match what this queued write assumed; review manually.` }
  });
  logger.warn(`[OUTBOX] entry ${entry._id} (${entry.kind}) skipped after ${attempts} attempts — replay kept returning '${result}', not a Sheets write`);
}

/**
 * BUG FOUND AND FIXED 2026-12-15 — the one that lost real submissions.
 *
 * A guard rejection used to be terminal on the FIRST try, on the reasoning
 * that the args are fixed so a retry would only be rejected again. That is
 * true when the record really has moved on. It is false in the far more
 * common case: the write this one depends on simply has not reached Sheets
 * yet.
 *
 * Confirmed live. Submitting a renewal queues TWO writes —
 * expiry.saveExpiryAction (sets column W to 'Documents Pending') and then
 * expiry.completeDocStage, which re-reads the live Sheet and refuses with
 * INVALID_STATE unless W already says exactly that. Nothing orders them:
 *
 *   SEGU9055868  saveExpiryAction done 07:53:57, completeDocStage done 07:44:00
 *   CXRU1309957  saveExpiryAction done 09:05:47, completeDocStage done 09:00:44
 *
 * Both read a Sheet whose W was still blank, were marked 'skipped', and
 * wrote nothing. The reconcile then refreshed Mongo from that Sheet and the
 * submissions disappeared from Renew Approval Pending entirely. The user
 * saw their Approval Pending count drop from 5 to 3 with no error anywhere.
 *
 * Retrying costs one Sheets read and fixes it, because by the next attempt
 * the write it was waiting on has landed. 'failed' is the right interim
 * state: it keeps sheetsReconcile's suppression active meanwhile, so the
 * full refresh cannot wipe the Mongo-first write while this is still owed
 * to Sheets. A rejection that survives every attempt is a real one and
 * still ends terminal, exactly as before.
 */
async function markGuardRejection(col, entry, result) {
  const attempts = entry.attempts + 1;
  if (attempts >= GUARD_REJECTION_MAX_ATTEMPTS) return markSkipped(col, entry, result, attempts);
  const now = new Date();
  const delay = Math.min(BASE_DELAY_MS * 2 ** entry.attempts, MAX_DELAY_MS);
  await col.updateOne({ _id: entry._id }, {
    $set: {
      status: 'failed',
      attempts,
      lastError: `Replay returned '${result}' (attempt ${attempts}/${GUARD_REJECTION_MAX_ATTEMPTS}) — retrying; the write this one depends on may not have reached Sheets yet.`,
      nextAttemptAt: new Date(Date.now() + delay),
      updatedAt: now
    }
  });
  logger.warn(`[OUTBOX] entry ${entry._id} (${entry.kind}) returned '${result}' (attempt ${attempts}/${GUARD_REJECTION_MAX_ATTEMPTS}) | Retrying in ${Math.round(delay / 1000)}s`);
}

async function markFailure(col, entry, err) {
  const now = new Date();
  const message = err?.message || String(err);

  if (isGoogleQuotaError(err)) {
    const pauseMs = quotaPauseMs();
    workerPausedUntil = Date.now() + pauseMs;
    logger.warn(`[OUTBOX] Google Sheets quota hit — pausing outbox worker for ${Math.round(pauseMs / 1000)}s`);
    // BUG FOUND AND FIXED 2026-10-23: quota exhaustion is never the entry's
    // own fault and has no fixed bound on how long it lasts — it used to
    // still burn an attempt and apply the escalating backoff like any other
    // failure, so a long outage could exhaust maxAttempts and leave the
    // entry permanently 'dead' even though the write was always going to
    // succeed once the lock cleared. Attempt count is left untouched; it
    // just retries right after this worker-wide pause ends.
    await col.updateOne({ _id: entry._id }, {
      $set: { status: 'failed', lastError: message, nextAttemptAt: new Date(workerPausedUntil), updatedAt: now }
    });
    return;
  }

  const attempts = entry.attempts + 1;
  if (attempts >= entry.maxAttempts) {
    await col.updateOne({ _id: entry._id }, { $set: { status: 'dead', attempts, lastError: message, updatedAt: now } });
    logger.error(`[OUTBOX ERROR] entry ${entry._id} (${entry.kind}) exhausted retries -> dead | Reason: ${message}`);
    return;
  }

  const delay = Math.min(BASE_DELAY_MS * 2 ** entry.attempts, MAX_DELAY_MS);
  await col.updateOne({ _id: entry._id }, {
    $set: { status: 'failed', attempts, lastError: message, nextAttemptAt: new Date(Date.now() + delay), updatedAt: now }
  });
  logger.warn(`[OUTBOX ERROR] entry ${entry._id} (${entry.kind}) failed (attempt ${attempts}/${entry.maxAttempts}) | Reason: ${message} | Retrying in ${Math.round(delay / 1000)}s`);
}

/**
 * How long to stand down after a quota error: at least QUOTA_PAUSE_MS, and
 * never less than what is left of the shared global lock, so the retry cannot
 * land inside a lock it already knows about.
 */
export function quotaPauseMs(now = Date.now(), lock = getGlobalQuotaLock()) {
  const left = lock && lock.expiresAt ? lock.expiresAt - now + 1000 : 0;
  return Math.max(QUOTA_PAUSE_MS, left);
}

/**
 * Hand entries this tick claimed but never ran back to the queue.
 *
 * BUG FOUND AND FIXED 2026-12-16 (entries taking over an hour to reach
 * Sheets). The loop used to `break` the moment a quota pause began and leave
 * the rest of its batch - up to 19 entries - in 'processing'. Nothing
 * reclaims 'processing' until STALE_PROCESSING_MS (10 min) has passed, so
 * every quota hit silently parked a whole batch for ten extra minutes, on top
 * of the pause itself. They were never attempted, so this puts them back as
 * plain 'pending' with their attempts untouched.
 */
async function releaseUnprocessed(col, entries, resumeAt) {
  if (!entries.length) return;
  const now = new Date();
  await col.updateMany(
    { _id: { $in: entries.map((e) => e._id) }, status: 'processing' },
    { $set: { status: 'pending', nextAttemptAt: new Date(resumeAt), updatedAt: now } }
  );
  logger.warn(`[OUTBOX] released ${entries.length} claimed-but-unrun entr${entries.length === 1 ? 'y' : 'ies'} back to the queue (resume ~${Math.round((resumeAt - Date.now()) / 1000)}s)`);
}

function resumeAtMs() {
  const lock = getGlobalQuotaLock();
  return Math.max(workerPausedUntil, lock && lock.expiresAt ? lock.expiresAt + 1000 : 0, Date.now() + 5000);
}

async function tick() {
  if (ticking || Date.now() < workerPausedUntil) return;
  /* While the shared quota lock is up, claim NOTHING. A replay run now would
     throw "already locked out" without ever reaching Google, and that message
     is classed as a quota error - so each one used to start a fresh worker
     pause, which ended in another locked-out replay and another pause. That
     chain is what turned a one-minute quota blip into hours (2026-12-16).
     Standing by costs the entries nothing: no attempt is counted and their
     nextAttemptAt is untouched, so they run on the first tick after the lock
     clears. */
  if (getGlobalQuotaLock()) return;
  ticking = true;
  try {
    const col = getCollection(OUTBOX_COLLECTION);
    const claimed = await claimBatch(col);
    for (let i = 0; i < claimed.length; i++) {
      /* Checked BEFORE each entry, not after: a lock another request tripped
         mid-batch would otherwise cost every remaining entry a wasted
         lockout-error round trip. */
      if (Date.now() < workerPausedUntil || getGlobalQuotaLock()) {
        await releaseUnprocessed(col, claimed.slice(i), resumeAtMs());
        break;
      }
      const entry = claimed[i];
      const start = process.hrtime.bigint();
      try {
        const fn = resolveReplay(entry.kind);
        // runAsOutboxReplay: the permission check this write already passed
        // at submit time must not run a second time here — see
        // utils/replayContext.js for the ACCESS_DENIED failures that fixed.
        const result = await runAsOutboxReplay(() => fn(...(entry.args || [])));
        if (GUARD_REJECTION_SENTINELS.has(result)) {
          await markGuardRejection(col, entry, result);
        } else {
          await markDone(col, entry, Number(process.hrtime.bigint() - start) / 1e6);
        }
      } catch (err) {
        await markFailure(col, entry, err);
      }
    }
    await warnIfOverSla();
  } catch (err) {
    logger.error('[OUTBOX ERROR] tick failed:', err?.message || err);
  } finally {
    ticking = false;
  }
}

/**
 * Summary of what is still owed to Sheets, against the delivery target.
 * Pure so it can be tested without a database.
 */
export function summarizeBacklog(entries, now = Date.now(), slaMs = OUTBOX_SLA_MS) {
  let oldest = 0;
  let overSla = 0;
  for (const e of entries) {
    const age = now - new Date(e.createdAt).getTime();
    if (age > oldest) oldest = age;
    if (age > slaMs) overSla++;
  }
  return { owed: entries.length, oldestMinutes: Math.round(oldest / 60000), overSla, slaMinutes: Math.round(slaMs / 60000) };
}

let backlogCache = { at: 0, value: null };

/** Cached for 30s - /api/health is polled, and this is a Mongo query. */
export async function getOutboxBacklog() {
  if (backlogCache.value && Date.now() - backlogCache.at < 30000) return backlogCache.value;
  try {
    const entries = await getCollection(OUTBOX_COLLECTION)
      .find({ status: { $in: ['pending', 'processing', 'failed'] } }, { projection: { createdAt: 1 } })
      .toArray();
    backlogCache = { at: Date.now(), value: summarizeBacklog(entries) };
  } catch (err) {
    return { error: String(err?.message || err).slice(0, 120) };
  }
  return backlogCache.value;
}

let lastSlaWarnAt = 0;

async function warnIfOverSla() {
  if (Date.now() - lastSlaWarnAt < 5 * 60 * 1000) return;
  const b = await getOutboxBacklog();
  if (b && b.overSla > 0) {
    lastSlaWarnAt = Date.now();
    logger.error(`[OUTBOX SLA] ${b.overSla} entr${b.overSla === 1 ? 'y has' : 'ies have'} been waiting for Sheets longer than ${b.slaMinutes} min (oldest ${b.oldestMinutes} min, ${b.owed} owed in total).`);
  }
}

export function startOutboxWorker() {
  if (intervalHandle) return;
  intervalHandle = setInterval(() => {
    tick().catch((e) => logger.error('[OUTBOX ERROR] unhandled tick error:', e));
  }, env.outboxPollMs);
  logger.info(`[OUTBOX] worker started (poll every ${env.outboxPollMs}ms)`);
}

export function stopOutboxWorker() {
  if (intervalHandle) { clearInterval(intervalHandle); intervalHandle = null; }
}
