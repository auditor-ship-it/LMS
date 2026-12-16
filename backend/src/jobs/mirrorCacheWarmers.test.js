/**
 * Caches built from the Mongo mirrors must warm on EVERY instance, not only
 * where ENABLE_SHEETS_SYNC is on (split out 2026-12-16).
 *
 * localhost deliberately runs with that flag off, because two instances
 * reconciling the same spreadsheet doubles every Google read. But these two
 * jobs stopped calling Google long ago — they only read collections the
 * reconcile already filled — so leaving them behind the flag meant localhost
 * never refreshed them at all and served its own boot-time snapshot for
 * ever. Four containers gated in on 15-Dec-2026 were still sitting in the
 * Stage 3 queue there the next afternoon, long after the mirror was right.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const read = (p) => fs.readFileSync(path.join(HERE, p), 'utf8');
const JOBS = read('index.js');
const SERVER = read('../server.js');

/** The body of server.js's `if (env.enableSheetsSync) { ... }` branch. */
function sheetsSyncBranch() {
  const start = SERVER.indexOf('if (env.enableSheetsSync) {');
  assert.notEqual(start, -1, 'the gated branch must still exist');
  const end = SERVER.indexOf('\n  }', start);
  assert.notEqual(end, -1);
  return SERVER.slice(start, end);
}

test('TC-1: the warmers have their own registration function', () => {
  assert.match(JOBS, /export function registerMirrorCacheWarmers\(\)/);
});

test('TC-2: both warmers are scheduled exactly once, and inside it', () => {
  for (const job of ['refreshStage3FormCache', 'warmFmsCache']) {
    const scheduled = JOBS.split(`safeRun('${job}'`).length - 1;
    assert.equal(scheduled, 1, `${job} must be scheduled exactly once — twice means it runs twice a tick`);
  }
  const fn = JOBS.slice(JOBS.indexOf('export function registerMirrorCacheWarmers()'));
  const body = fn.slice(0, fn.indexOf('\n}'));
  assert.match(body, /safeRun\('refreshStage3FormCache'/);
  assert.match(body, /safeRun\('warmFmsCache'/);
});

test('TC-3: server.js registers them outside the ENABLE_SHEETS_SYNC gate', () => {
  assert.match(SERVER, /\n\s*registerMirrorCacheWarmers\(\);/, 'must be called at all');
  assert.doesNotMatch(
    sheetsSyncBranch(),
    /registerMirrorCacheWarmers/,
    'gating these on ENABLE_SHEETS_SYNC is what froze gate-ins on localhost'
  );
});

test('TC-4: both warm at boot, so a restart does not wait for the next tick', () => {
  assert.match(SERVER, /warmFmsCache\(\)\.catch\(/);
  assert.match(SERVER, /refreshStage3FormCache\(\)\.catch\(/);
  assert.doesNotMatch(sheetsSyncBranch(), /warmFmsCache\(\)\.catch\(/, 'the boot warm-up moved out of the gate too');
});

test('TC-5: the precondition holds — neither source calls Google', () => {
  for (const f of ['../services/stage8.service.js', '../services/stage3Form.service.js']) {
    const src = read(f);
    assert.doesNotMatch(src, /from '\.\/googleSheets\.service\.js'/, `${f} must not import live Sheets`);
    assert.doesNotMatch(src, /\bgetSheetData\s*\(/, `${f} must not read Sheets live`);
  }
});
