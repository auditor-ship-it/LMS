/**
 * A queued Sheets write must not be thrown away the first time it is early.
 *
 * Run: node --test src/jobs/outboxGuardRetry.test.js
 *
 * WHY THIS FILE EXISTS. 2026-12-15, reported as "abhi 5 the yaha ab 3 ho
 * gye". Two renewal submissions vanished from Renew Approval Pending with
 * no error shown anywhere.
 *
 * Submitting a renewal queues TWO Sheets writes. expiry.saveExpiryAction
 * sets column W to "Documents Pending"; expiry.completeDocStage then
 * re-reads the live Sheet and refuses with INVALID_STATE unless W already
 * says exactly that. Nothing orders them, and they ran reversed:
 *
 *   SEGU9055868  saveExpiryAction done 07:53:57, completeDocStage done 07:44:00
 *   CXRU1309957  saveExpiryAction done 09:05:47, completeDocStage done 09:00:44
 *
 * The worker treated that first rejection as final, marked the entry
 * terminal, and wrote nothing. sheetsReconcile then rebuilt Mongo from the
 * unchanged Sheet and the submissions were gone.
 *
 * These are source-level tests: tick() reaches Mongo and Google, so the
 * decision itself is what is pinned here.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const WORKER = readFileSync(new URL('./outboxWorker.js', import.meta.url), 'utf8');

test('TC-1 a guard rejection retries instead of ending terminal at once', () => {
  assert.match(WORKER, /await markGuardRejection\(col, entry, result\)/,
    'the rejection path must go through the retry step');
  assert.ok(!/await markSkipped\(col, entry, result\);/.test(WORKER),
    'the old straight-to-terminal call is what lost the submissions');
});

test('TC-2 it does end terminal once the retries are spent', () => {
  /* Narrowing must not become "retry forever": a real rejection has to
     surface on the Sync Status page, as it always did. */
  assert.match(WORKER, /if \(attempts >= GUARD_REJECTION_MAX_ATTEMPTS\) return markSkipped\(col, entry, result, attempts\)/);
  assert.match(WORKER, /const GUARD_REJECTION_MAX_ATTEMPTS = 3;/);
});

test('TC-3 the interim state keeps the reconcile suppressed', () => {
  /* THE point. While the write is still owed to Sheets, Mongo holds it and
     the Sheet does not. sheetsReconcile suppresses its full refresh for
     pending/processing/FAILED — not for the terminal states. Parking the
     retry anywhere else would let the refresh wipe Mongo mid-retry, which
     is the original data loss by another route. */
  const fn = WORKER.slice(WORKER.indexOf('async function markGuardRejection'), WORKER.indexOf('async function markFailure'));
  assert.match(fn, /status: 'failed'/);
  assert.ok(!/status: 'skipped'/.test(fn), 'skipped is terminal and is NOT suppressed by the reconcile');
  assert.ok(!/status: 'done'/.test(fn), 'nothing was written, so it is not done');
});

test('TC-4 each retry is scheduled, not spun', () => {
  const fn = WORKER.slice(WORKER.indexOf('async function markGuardRejection'), WORKER.indexOf('async function markFailure'));
  assert.match(fn, /nextAttemptAt: new Date\(Date\.now\(\) \+ delay\)/);
  assert.match(fn, /Math\.min\(BASE_DELAY_MS \* 2 \*\* entry\.attempts, MAX_DELAY_MS\)/,
    'same escalating backoff every other retry in this worker uses');
  assert.match(fn, /const attempts = entry\.attempts \+ 1;/,
    'the attempt must be counted or the cap never bites');
});

test('TC-5 the sentinel set is unchanged', () => {
  /* These four are the "guard rejected, nothing written" returns used
     across expiry.service.js and offlease.service.js. Widening this set
     would start retrying things that are not rejections at all. */
  assert.match(WORKER, /new Set\(\['ALREADY_PROCESSED', 'INVALID_STATE', 'MISSING_PO_OR_AGR', 'AWAITING_APPROVAL'\]\)/);
});

test('TC-6 a real error still fails the normal way', () => {
  /* The catch arm is untouched: quota pauses the worker, everything else
     burns an attempt and eventually goes dead. */
  assert.match(WORKER, /\} catch \(err\) \{\r?\n\s+await markFailure\(col, entry, err\);/);
  assert.match(WORKER, /if \(isGoogleQuotaError\(err\)\)/);
});
