/**
 * The reconcile must not be able to die silently and stay dead.
 *
 * Run: node --test src/jobs/reconcileWatchdog.test.js
 *
 * WHY THIS FILE EXISTS. 2026-12-15, the root cause behind "5-6 din se
 * problem ... sheet pe hoga change woh mango pe jaye".
 *
 * Confirmed live: Render had been up 41 minutes with no restart, had run
 * exactly ONE reconcile cycle (finished 11:09), and produced nothing in the
 * 26 minutes after it. Five cron ticks fired and did nothing. All 24 sheet
 * mirrors were stale — the one-document collections exactly as stale as the
 * 7000-document ones, so it was not size, not quota and not the suppression
 * guard. A hand-edited cell sat unseen in Mongo for over half an hour.
 *
 * Two faults in series:
 *
 *   1. googleapis sets NO request timeout. A stalled call never settles.
 *   2. cycleInProgress is cleared in a finally. A promise that never
 *      settles never reaches it, so the flag stuck true and every later
 *      tick returned at the guard. Only a redeploy ever cleared it — which
 *      is why each deploy "fixed" things for a while.
 *
 * Both halves are pinned here. Source-level: the hang is in Google's HTTP
 * layer and a cycle reaches Mongo and Sheets, so neither is reachable from
 * a unit test.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const SHEETS_SVC = readFileSync(new URL('../services/googleSheets.service.js', import.meta.url), 'utf8');
const JOB = readFileSync(new URL('./sheetsReconcile.job.js', import.meta.url), 'utf8');

test('TC-1 every Google call has a request timeout', () => {
  /* Fault 1. Without this a single stalled socket hangs the caller for ever. */
  assert.match(SHEETS_SVC, /google\.options\(\{ timeout: GOOGLE_HTTP_TIMEOUT_MS \}\)/);
  assert.match(SHEETS_SVC, /const GOOGLE_HTTP_TIMEOUT_MS = Number\(process\.env\.GOOGLE_HTTP_TIMEOUT_MS\) \|\| 90000;/);
});

test('TC-2 the timeout is set globally, not per call site', () => {
  /* There are dozens of call sites across this file and googleDrive.service;
     a per-call timeout would be forgotten by the next one added. */
  const optIdx = SHEETS_SVC.indexOf('google.options(');
  const firstUse = SHEETS_SVC.indexOf('google.sheets(');
  assert.ok(optIdx !== -1 && optIdx < firstUse, 'the default must be set before any client is built');
});

test('TC-3 a stuck cycle is taken over, not waited on for ever', () => {
  /* Fault 2. The guard must be able to clear WITHOUT the finally running. */
  assert.match(JOB, /const STALE_CYCLE_MS = 20 \* 60 \* 1000;/);
  assert.match(JOB, /const runningFor = Date\.now\(\) - cycleStartedAt;/);
  assert.match(JOB, /if \(runningFor < STALE_CYCLE_MS\) \{/);
});

test('TC-4 the start time is actually recorded', () => {
  /* The classic way to write this bug back in: keep the guard, forget to
     stamp the clock, and runningFor is always Date.now() - 0 — enormous —
     so EVERY overlapping cycle is treated as stuck and they pile up. */
  assert.match(JOB, /cycleStartedAt = cycleStart;/);
  assert.match(JOB, /let cycleStartedAt = 0;/);
  const guardIdx = JOB.indexOf('const runningFor');
  const stampIdx = JOB.indexOf('cycleStartedAt = cycleStart;');
  assert.ok(stampIdx > guardIdx, 'the stamp belongs after the guard, on the path that starts a cycle');
});

test('TC-5 a genuinely slow cycle is still left alone', () => {
  /* A healthy full cycle measured 6m40s. The threshold must sit well above
     that or two cycles end up running over the same sheets at once. */
  const m = JOB.match(/const STALE_CYCLE_MS = (\d+) \* 60 \* 1000;/);
  assert.ok(m, 'threshold not found');
  assert.ok(Number(m[1]) >= 15, `threshold is ${m[1]} min, too close to a real cycle`);
});

test('TC-6 taking over is reported as an error, not swallowed', () => {
  /* This ran for days unnoticed. If it happens again it has to be loud. */
  assert.match(JOB, /\[SYNC ERROR\] Previous sync cycle has been running for/);
});

test('TC-7 the normal reset is still in a finally', () => {
  /* The watchdog is the safety net, not the mechanism. */
  assert.match(JOB, /\} finally \{\r?\n\s+cycleInProgress = false;/);
});
