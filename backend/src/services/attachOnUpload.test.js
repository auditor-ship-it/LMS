/**
 * Attach-on-upload — "upload hote hi save hona chhaiye hai" (2026-12-15).
 *
 * Run: node --test src/services/attachOnUpload.test.js
 *
 * WHY THIS FILE EXISTS. A chosen file used to stay in the browser until
 * Save/Submit was pressed. Everything lost in that window was lost for
 * good: 5 Dr Reddy rows and 2 AAK India rows on 2026-12-15, 33 orphaned
 * Drive uploads before them. The file now goes to Drive the moment it is
 * picked AND its URL is written into the row's own cell straight away.
 *
 * Two rules this must not break while doing that:
 *
 *   1. MONGO-FIRST. The request path may not call Sheets. A Sheets quota
 *      lockout must never reach the person uploading, and must never cost
 *      them the file. Mongo is patched inline; the Sheet write is queued.
 *   2. The queued write must survive the reconcile. sheetsReconcile does a
 *      deleteMany+insertMany from the Sheet; if it runs before the queued
 *      cell write lands it would wipe the just-attached URL back out of
 *      Mongo. That is exactly how a renewal submission was lost today.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolveAttachTo } from '../controllers/upload.controller.js';
import { OUTBOX_REGISTRY } from '../jobs/outboxRegistry.js';
import { SHEETS } from '../config/sheets.config.js';
import { DRAFT_PO_FILE_COL } from '../services/expiry.service.js';

const CONTROLLER = readFileSync(new URL('../controllers/upload.controller.js', import.meta.url), 'utf8');
const RECONCILE = readFileSync(new URL('../jobs/sheetsReconcile.job.js', import.meta.url), 'utf8');
const PENDING = readFileSync(new URL('./pendingUpload.service.js', import.meta.url), 'utf8');

test('TC-1 the replay target is registered, or every queued attach dies', () => {
  /* An unknown kind makes outboxWorker throw, retry, and finally mark the
     entry dead — the URL would reach Mongo and never the Sheet. */
  assert.ok('upload.attachFileToCell' in OUTBOX_REGISTRY);
  assert.equal(typeof OUTBOX_REGISTRY['upload.attachFileToCell'], 'function');
});

test('TC-2 a successful upload attaches instead of just answering with a URL', () => {
  assert.match(CONTROLLER, /\} else if \(attachTo\) \{/,
    'the success branch must attach, not only the failure branch');
  assert.match(CONTROLLER, /attachUrlToTargets\(targets, url\)/);
  assert.match(CONTROLLER, /enqueueSheetReplay\('upload\.attachFileToCell'/);
});

test('TC-3 MONGO-FIRST: the request path makes no Sheets call', () => {
  /* The one rule that must hold for every write in this app. */
  assert.ok(!/batchUpdateValues/.test(CONTROLLER),
    'uploadFile must never write to Sheets while the user waits');
  assert.match(CONTROLLER, /enqueueSheetReplay/);
});

test('TC-4 the reconcile is held off while the cell write is queued', () => {
  /* Without this the full refresh reads a Sheet whose cell is still empty
     and deletes the URL out of Mongo again. */
  assert.match(RECONCILE, /'upload\.': \[SHEETS\.DEPLOYED, SHEETS\.OFF_LEASE_TRACKING, SHEETS\.PO_AGREEMENT_HISTORY\]/);
});

test('TC-5 the retry worker still writes to Sheets directly', () => {
  /* processPendingUploads is a background worker, not a request path —
     a live Sheets write there is the whole point of the retry queue. */
  assert.match(PENDING, /if \(sheetUpdates\.length\) await batchUpdateValues\(sheetUpdates\)/);
});

test('TC-6 the renewal PO file resolves to its real row and column', () => {
  /* The form in the report: Update Agreement -> PO File (PO basis). */
  const t = resolveAttachTo('leaseExpiryDraft', 'poFile', 217, null, null);
  assert.equal(t.sheet, SHEETS.DEPLOYED);
  assert.equal(t.rowNum, 217);
  assert.equal(t.col, DRAFT_PO_FILE_COL);
  assert.equal(t.mongoKey, 'row_215');
  assert.equal(t.mongoField, `row.${DRAFT_PO_FILE_COL}`);
});

test('TC-7 the bulk form attaches one file to every selected row', () => {
  const t = resolveAttachTo('leaseExpiryDraft', 'poFile', null, [215, 220, 221], null);
  assert.equal(t.targets.length, 3);
  assert.deepEqual(t.targets.map((x) => x.rowNum), [215, 220, 221]);
  for (const x of t.targets) assert.equal(x.col, DRAFT_PO_FILE_COL);
});

test('TC-8 a target-less upload still cannot be attached, and says so', () => {
  /* The orphan case. attached stays false and the caller is told. */
  assert.equal(resolveAttachTo('leaseExpiryDraft', 'poFile', null, null, null), null);
  assert.equal(resolveAttachTo(null, 'poFile', 217, null, null), null);
  assert.match(CONTROLLER, /attached = targets\.length > 0/);
  assert.match(CONTROLLER, /res\.json\(\{ url, deferred: !url, recoverable, attached \}\)/);
});
