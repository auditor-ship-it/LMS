/**
 * GET /api/refunds was reading the whole Off-Lease Tracking sheet from Google
 * once per container of every fully-approved bill, on every dashboard load
 * (found 2026-12-16 from the VPS journal: 1,406 live reads of that sheet in
 * ten minutes, bursts of up to 325 a minute against a limit of 60).
 *
 * That burst is what kept tripping the Google quota lock, which delayed every
 * Mongo -> Sheets write and every Sheets -> Mongo refresh for the whole app.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sdRefundRowsToComplete } from './offlease.service.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OL = fs.readFileSync(path.join(HERE, 'offlease.service.js'), 'utf8');
const REFUNDS = fs.readFileSync(path.join(HERE, 'refunds.service.js'), 'utf8');
const COL = 5; // arbitrary status column for the pure helper
const row = (container, lease, status) => { const r = []; r[0] = container; r[1] = lease; r[COL] = status; return r; };

test('TC-1: a row already Completed needs nothing', () => {
  assert.deepEqual(sdRefundRowsToComplete([row('ABCU1', 'OF1', 'Completed')], 'ABCU1', 'OF1', COL), []);
});

test('TC-2: a Submitted or blank row needs completing', () => {
  const rows = [row('ABCU1', 'OF1', 'Submitted'), row('ZZZU9', 'OF9', ''), row('ABCU2', 'OF2', '')];
  assert.deepEqual(sdRefundRowsToComplete(rows, 'ABCU1', 'OF1', COL), [0]);
  assert.deepEqual(sdRefundRowsToComplete(rows, 'ABCU2', 'OF2', COL), [2]);
});

test('TC-3: a container with no row at all needs nothing (the common no-op)', () => {
  assert.deepEqual(sdRefundRowsToComplete([row('ABCU1', 'OF1', '')], 'NOPE9', 'OF1', COL), []);
});

test('TC-4: casing and stray whitespace around the container number do not matter', () => {
  assert.deepEqual(sdRefundRowsToComplete([row('  abcu1 ', 'OF1', '')], 'ABCU1', '', COL), [0]);
});

test('TC-5: a reused container is scoped to the lease the bill names', () => {
  const rows = [row('TRIU1', 'OF38', 'Completed'), row('TRIU1', 'OF77', 'Submitted')];
  assert.deepEqual(sdRefundRowsToComplete(rows, 'TRIU1', 'OF77', COL), [1], 'only the named lease');
  assert.deepEqual(sdRefundRowsToComplete(rows, 'TRIU1', 'OF38', COL), [], 'OF38 is already done');
});

test('TC-6: with no lease named, every matching row not yet Completed is healed', () => {
  const rows = [row('TRIU1', 'OF38', 'Submitted'), row('TRIU1', 'OF77', 'Submitted')];
  assert.deepEqual(sdRefundRowsToComplete(rows, 'TRIU1', '', COL), [0, 1]);
});

test('TC-7: the fast path asks the Mongo mirror and returns before any live read', () => {
  const fn = OL.slice(OL.indexOf('export async function markOffLeaseSdRefundApproved'));
  const body = fn.slice(0, fn.indexOf('\n}\n'));
  const fast = body.indexOf('if (opts.fastCheck)');
  assert.notEqual(fast, -1, 'fast path must be opt-in');
  assert.ok(fast < body.indexOf('withSheetLock'), 'must come before the lock');
  assert.ok(fast < body.indexOf('getSheetData(OL_SHEET)'), 'must come before the live read');
  assert.match(body.slice(fast, body.indexOf('withSheetLock')), /getSheetDataFromMongo\(OL_SHEET\)/);
  assert.match(body.slice(fast, body.indexOf('withSheetLock')), /\)\.length\) return;/, 'returns when nothing needs healing');
});

test('TC-8: if the mirror cannot be read, the live path still runs', () => {
  const fn = OL.slice(OL.indexOf('export async function markOffLeaseSdRefundApproved'));
  const fast = fn.slice(fn.indexOf('if (opts.fastCheck)'), fn.indexOf('withSheetLock'));
  assert.match(fast, /catch \(e\)/, 'a mirror failure must be swallowed');
  assert.doesNotMatch(fast, /catch \(e\) \{[^}]*return/, 'and must not return, or a heal would be skipped');
});

test('TC-9: the live path uses the same helper, so the two cannot disagree', () => {
  const fn = OL.slice(OL.indexOf('export async function markOffLeaseSdRefundApproved'));
  const live = fn.slice(fn.indexOf('withSheetLock'), fn.indexOf('\n}\n'));
  assert.match(live, /sdRefundRowsToComplete\(rows, containerNo, offLeaseId, info\.statusCol\)/);
});

test('TC-10: both read-time self-heals opt in, and the approval path does not', () => {
  const opted = REFUNDS.split('{ fastCheck: true }').length - 1;
  assert.equal(opted, 2, 'getRefundEntries and getRefundEntriesForContainer must both use the fast path');
  const lines = REFUNDS.split(/\r?\n/).filter((l) => l.includes('markOffLeaseSdRefundApproved('));
  const approval = lines.filter((l) => !l.includes('fastCheck') && /await markOffLeaseSdRefundApproved\(/.test(l));
  assert.ok(approval.length >= 1, 'decideRefundApproval keeps its original live behaviour');
});
