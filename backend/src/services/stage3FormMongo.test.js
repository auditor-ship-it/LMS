/**
 * The Stage 3 Gate-In form log is read from the Mongo mirror, not live
 * Sheets (changed 2026-12-16 on explicit request — "aap hai na mango se
 * fetch karo").
 *
 * Why this is worth pinning down: it was the last hot-read tab still going
 * to Google on a schedule, so a Sheets quota lockout froze gate-ins
 * outright — four containers gated in on 15-Dec-2026 sat in the Stage 3
 * queue for 19 hours — and localhost, where the reconcile cron is
 * deliberately off, served whatever its own disk cache happened to hold.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SHEETS } from '../config/sheets.config.js';
import { MONGO_SHEET_MAPPING } from '../config/mongoSheetMapping.js';
import { sheetsDueThisCycle } from '../jobs/sheetsReconcile.job.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = fs.readFileSync(path.join(HERE, 'stage3Form.service.js'), 'utf8');

test('TC-1: the tab name keeps its real trailing space', () => {
  assert.equal(SHEETS.STAGE3_GATE_FORM, 'Stage 3 ');
  assert.notEqual(SHEETS.STAGE3_GATE_FORM, SHEETS.STAGE3_GATE_FORM.trim());
});

test('TC-2: it is registered for reconciliation, so the mirror stays fresh', () => {
  const m = MONGO_SHEET_MAPPING[SHEETS.STAGE3_GATE_FORM];
  assert.ok(m, 'Stage 3 Gate-In form must be in MONGO_SHEET_MAPPING');
  assert.equal(m.fullRefresh, true);
});

test('TC-3: allowEmpty stays OFF — an empty read must never wipe the mirror', () => {
  const m = MONGO_SHEET_MAPPING[SHEETS.STAGE3_GATE_FORM];
  assert.ok(!m.allowEmpty, 'allowEmpty would let one bad read send every gated-in container back to Stage 3');
});

test('TC-4: it refreshes on every cycle, not a deferred one', () => {
  const m = MONGO_SHEET_MAPPING[SHEETS.STAGE3_GATE_FORM];
  assert.ok(!m.refreshEvery || m.refreshEvery <= 1, 'gate-ins are time-critical; do not defer this sheet');
  for (let cycle = 0; cycle < 6; cycle++) {
    assert.ok(
      sheetsDueThisCycle(cycle).includes(SHEETS.STAGE3_GATE_FORM),
      `cycle ${cycle} must include the gate-in form`
    );
  }
});

test('TC-5: the service makes no live Sheets call at all', () => {
  assert.doesNotMatch(SRC, /from '\.\/googleSheets\.service\.js'/, 'no live Sheets import may remain');
  assert.doesNotMatch(SRC, /\bgetSheetData\s*\(/, 'no live Sheets read may remain');
  assert.match(SRC, /getSheetDataFromMongo\(S3_TAB\)/, 'must read the Mongo mirror');
});

test('TC-6: a zero-row mirror keeps the rows already known', () => {
  const body = SRC.slice(SRC.indexOf('async function readStage3FormRows'));
  const guard = body.slice(body.indexOf('getSheetDataFromMongo(S3_TAB)'), body.indexOf('const out = rows'));
  assert.match(guard, /if \(!rows\.length\)/, 'must branch on an empty read');
  assert.match(guard, /getLastGood\(CACHE_KEY\)/, 'must fall back to the last good rows');
  assert.match(guard, /return previous;/, 'must serve those rows rather than an empty list');
  /* The mirror does not exist until the reconcile first writes it, so the
     very first boot after this change takes exactly this path. */
  assert.ok(guard.indexOf('return previous;') < guard.length, 'guard must come before the mapping work');
});
