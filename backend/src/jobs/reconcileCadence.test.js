/**
 * How long a sheet edit waits before it reaches Mongo.
 *
 * Run: node --test src/jobs/reconcileCadence.test.js
 *
 * WHY THIS FILE EXISTS. 2026-12-15: "mango pe update kyu nahi ho raha hai
 * itna time lagta hai sheet se mango". A Submitted By cell edited by hand at
 * 11:03 was still not in Mongo twenty minutes later.
 *
 * The reconcile read all 24 sheets every cycle with a deliberate 4s gap
 * between each — 92s of pure sleeping before counting a single read — and
 * measured 6m40s end to end against a 5-minute cron. runSheetsReconciliation
 * bails out early when the previous cycle is still running, so roughly every
 * second tick was dropped and the real sheet->Mongo lag was 10-15 minutes.
 *
 * The fix reads the sheets people actually work in every cycle and gives the
 * external workbooks, role tables and append-only logs a slower cadence.
 * These tests pin the part that must never regress: the hot sheets.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { sheetsDueThisCycle } from './sheetsReconcile.job.js';
import { MONGO_SHEET_MAPPING } from '../config/mongoSheetMapping.js';
import { SHEETS } from '../config/sheets.config.js';

const ALL = Object.keys(MONGO_SHEET_MAPPING);
const CYCLES = 60;

/* The tabs the app is built around. A manual edit in either of these is what
   the user is waiting on, so neither may ever be deferred. */
const HOT = [SHEETS.DEPLOYED, SHEETS.OFF_LEASE_TRACKING];

test('TC-1 the hot sheets are read on EVERY cycle, without exception', () => {
  for (let c = 0; c < CYCLES; c++) {
    const due = sheetsDueThisCycle(c);
    for (const h of HOT) assert.ok(due.includes(h), `${h} missing from cycle ${c}`);
  }
});

test('TC-2 the hot sheets are read FIRST, before the cycle can run long', () => {
  /* Order matters as much as inclusion: a quota trip or a slow read midway
     through must not be what decides whether Deployed got refreshed. */
  for (let c = 0; c < CYCLES; c++) {
    const due = sheetsDueThisCycle(c);
    /* EVERY every-cycle sheet, not just the two headline ones — the sort is
       what guarantees this, and checking only Deployed/Off-Lease Tracking
       would pass by luck of their position in the mapping. */
    const lastEveryCycle = due.reduce((acc, n, i) => ((MONGO_SHEET_MAPPING[n].refreshEvery || 1) === 1 ? i : acc), -1);
    const firstDeferred = due.findIndex((n) => (MONGO_SHEET_MAPPING[n].refreshEvery || 1) > 1);
    if (firstDeferred !== -1) assert.ok(lastEveryCycle < firstDeferred, `a deferred sheet precedes an every-cycle one on cycle ${c}`);
    for (const h of HOT) assert.ok(due.indexOf(h) < (firstDeferred === -1 ? Infinity : firstDeferred));
  }
});

test('TC-3 every sheet is still read regularly — none is abandoned', () => {
  const seen = new Map(ALL.map((n) => [n, 0]));
  for (let c = 0; c < CYCLES; c++) for (const n of sheetsDueThisCycle(c)) seen.set(n, seen.get(n) + 1);
  for (const [name, count] of seen) {
    const every = MONGO_SHEET_MAPPING[name].refreshEvery || 1;
    assert.ok(count > 0, `${name} was never read in ${CYCLES} cycles`);
    assert.ok(count >= Math.floor(CYCLES / every) - 1, `${name} read only ${count}x, expected ~${CYCLES / every}`);
  }
});

test('TC-4 the cycle really is shorter — that was the whole point', () => {
  let worst = 0;
  for (let c = 0; c < CYCLES; c++) worst = Math.max(worst, sheetsDueThisCycle(c).length);
  assert.ok(worst < ALL.length, `worst cycle still reads all ${ALL.length} sheets`);
  /* 4s of sleep per sheet: the budget that has to fit inside a 5-min cron
     alongside the reads themselves. */
  assert.ok((worst - 1) * 4 <= 75, `worst cycle sleeps ${(worst - 1) * 4}s, too close to the 300s cron`);
});

test('TC-5 deferred sheets are SPREAD, not bunched onto one cycle', () => {
  /* If every slow sheet shared a cycle, that cycle would be the old 24-sheet
     one all over again, just less often — and the lag would come back
     periodically instead of constantly. */
  const sizes = [];
  for (let c = 0; c < CYCLES; c++) sizes.push(sheetsDueThisCycle(c).length);
  const spread = Math.max(...sizes) - Math.min(...sizes);
  assert.ok(spread <= 6, `cycle sizes swing by ${spread} sheets — the slow ones are bunching`);
});

test('TC-6 nothing deferred is a sheet the app writes through the outbox', () => {
  /* A Mongo-first write lands in Mongo and reaches Sheets later; its sheet
     must keep being reconciled promptly or the two drift. */
  const written = [SHEETS.DEPLOYED, SHEETS.OFF_LEASE_TRACKING, SHEETS.PO_AGREEMENT_HISTORY, SHEETS.OFF_LEASE_REMARKS];
  for (const name of written) {
    assert.equal(MONGO_SHEET_MAPPING[name]?.refreshEvery || 1, 1, `${name} is written by the app and must not be deferred`);
  }
});

test('TC-7 an unlisted sheet keeps the old every-cycle behaviour', () => {
  /* The default has to be the safe one: anything not deliberately classified
     behaves exactly as it did before this change. */
  const unlisted = ALL.filter((n) => MONGO_SHEET_MAPPING[n].refreshEvery == null);
  assert.ok(unlisted.length > 0);
  for (let c = 0; c < 8; c++) {
    const due = sheetsDueThisCycle(c);
    for (const n of unlisted) assert.ok(due.includes(n), `${n} has no cadence set but was skipped on cycle ${c}`);
  }
});
