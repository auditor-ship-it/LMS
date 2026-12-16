/**
 * Mongo -> Sheets delivery time (2026-12-16: "entry aane mein 1 ghanta ya
 * usse zyada lag raha hai ... half hour ke frame mein hi aana chahiye").
 *
 * Measured over the previous 24h: 12 of 149 replays took over 30 minutes,
 * 26 over 10, the slowest 67. Three causes, each pinned down below.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { quotaPauseMs, summarizeBacklog } from './outboxWorker.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = fs.readFileSync(path.join(HERE, 'outboxWorker.js'), 'utf8');
const NOW = 1_800_000_000_000;
const tickBody = () => SRC.slice(SRC.indexOf('async function tick()'), SRC.indexOf('export function summarizeBacklog'));

test('TC-1: a quota pause is minutes, not the old five', () => {
  const p = quotaPauseMs(NOW, null);
  assert.ok(p >= 60_000, 'must outlast Google\'s per-minute reset');
  assert.ok(p <= 3 * 60_000, 'must not creep back towards the 5-minute pause that compounded into hours');
});

test('TC-2: the pause never ends inside a lock it already knows about', () => {
  const lock = { expiresAt: NOW + 10 * 60_000 };
  assert.ok(quotaPauseMs(NOW, lock) >= 10 * 60_000, 'retrying into a live lock only earns another pause');
});

test('TC-3: an expired lock does not lengthen the pause', () => {
  assert.equal(quotaPauseMs(NOW, { expiresAt: NOW - 5000 }), quotaPauseMs(NOW, null));
});

test('TC-4: the worker claims nothing while the shared lock is up', () => {
  const body = tickBody();
  const guard = body.indexOf('if (getGlobalQuotaLock()) return;');
  assert.notEqual(guard, -1, 'tick must stand by on a live lock');
  assert.ok(guard < body.indexOf('claimBatch(col)'), 'the check has to come BEFORE anything is claimed');
});

test('TC-5: unrun entries from a claimed batch go back to the queue, not to \'processing\'', () => {
  const body = tickBody();
  assert.match(body, /releaseUnprocessed\(col, claimed\.slice\(i\)/, 'the rest of the batch must be released');
  assert.doesNotMatch(body, /if \(Date\.now\(\) < workerPausedUntil\) break;/, 'the old break-and-strand must be gone');
  const rel = SRC.slice(SRC.indexOf('async function releaseUnprocessed'), SRC.indexOf('function resumeAtMs'));
  assert.match(rel, /status: 'pending'/, 'released entries become pending');
  assert.doesNotMatch(rel, /attempts/, 'a run that never happened must not cost an attempt');
});

test('TC-6: the pause/lock check runs before each entry, not after', () => {
  const body = tickBody();
  const loop = body.slice(body.indexOf('for (let i = 0'));
  assert.ok(loop.indexOf('workerPausedUntil || getGlobalQuotaLock()') < loop.indexOf('resolveReplay(entry.kind)'));
});

test('TC-7: backlog summary counts what is owed and what is past the target', () => {
  const m = 60_000;
  const entries = [
    { createdAt: new Date(NOW - 5 * m) },
    { createdAt: new Date(NOW - 45 * m) },
    { createdAt: new Date(NOW - 90 * m) }
  ];
  assert.deepEqual(summarizeBacklog(entries, NOW, 30 * m), { owed: 3, oldestMinutes: 90, overSla: 2, slaMinutes: 30 });
});

test('TC-8: an empty backlog is clean', () => {
  assert.deepEqual(summarizeBacklog([], NOW, 30 * 60_000), { owed: 0, oldestMinutes: 0, overSla: 0, slaMinutes: 30 });
});

test('TC-9: the delivery target defaults to 30 minutes', () => {
  assert.equal(summarizeBacklog([], NOW).slaMinutes, 30);
});
