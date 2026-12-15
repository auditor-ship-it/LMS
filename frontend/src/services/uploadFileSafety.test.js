/**
 * Upload safety — the one rule that stops a chosen file being lost quietly,
 * in ANY form in this app.
 *
 * Node's built-in test runner, no new dependency — same house style as
 * offLeaseTrackArgs.test.js next to it.
 *
 * Run: node --test src/services/uploadFileSafety.test.js
 *
 * WHY THIS FILE EXISTS. Three separate forms were confirmed saving a blank
 * where a file had been chosen, and 33 uploads sat orphaned in Drive:
 *
 *   2026-12-11  Off-Lease modal   SZLU9656796, SZLU9181601
 *   2026-12-15  Add Period        5 Dr Reddy rows, then CICU8118167
 *
 * The shape is always the same. Drive's shared quota is exhausted;
 * uploadToDrive returns null rather than throwing (deliberate — a user
 * should not see an error for something the server can finish on its own);
 * the server queues the file and answers with no URL; and the form reads
 * that as "no file chosen" and saves an empty cell. If the queued entry
 * carried no attach target, the retry then succeeded into nothing.
 *
 * Fixing each form one at a time is what let this recur three times, so the
 * rule now lives at the single choke point every upload passes through
 * (services/upload.service.js). These tests pin that rule.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { resolveUploadResult } from '../utils/uploadResult.js';

const SERVICE = fs.readFileSync(new URL('./upload.service.js', import.meta.url), 'utf8');
const API = fs.readFileSync(new URL('../api/upload.api.js', import.meta.url), 'utf8');

test('TC-1 a real URL is returned unchanged', () => {
  const url = 'https://drive.google.com/file/d/1KRMnf0U_HvrdNbqGuaEr9Ks0k3czcAIb/view';
  assert.equal(resolveUploadResult({ url, deferred: false, recoverable: false }), url);
});

test('TC-2 THE REGRESSION: a deferred, UNrecoverable upload must throw', () => {
  /* Exactly what the server answered at 09:03:37 on 2026-12-15, one second
     before CICU8118167's history row saved with an empty file column. The
     old code returned '' here and the form stored a blank. */
  assert.throws(
    () => resolveUploadResult({ url: null, deferred: true, recoverable: false }),
    /could not be uploaded/i,
    'a file that will never be attached must not look like a successful upload'
  );
});

test('TC-3 a deferred but RECOVERABLE upload stays silent', () => {
  /* The server has a target for it and will patch the URL in by itself —
     this is the 2026-12-03 behaviour ("the user should not be able to see
     this error... it should add the data afterwards") and must survive. */
  assert.equal(resolveUploadResult({ url: null, deferred: true, recoverable: true }), '');
});

test('TC-4 an empty-string URL counts as no URL, not as a value', () => {
  assert.throws(() => resolveUploadResult({ url: '', recoverable: false }), /could not be uploaded/i);
  assert.equal(resolveUploadResult({ url: '', recoverable: true }), '');
});

test('TC-5 an older server that answers a bare string still works', () => {
  /* Deploys are not atomic: a new frontend can briefly talk to the previous
     backend, which replied with r.data.url only. Treated exactly as before
     rather than throwing on every upload during the changeover. */
  assert.equal(resolveUploadResult('https://drive.google.com/file/d/abc/view'), 'https://drive.google.com/file/d/abc/view');
  assert.equal(resolveUploadResult(''), '');
});

test('TC-6 a malformed or empty answer is treated as a failure, not a blank', () => {
  for (const bad of [undefined, null, {}, { deferred: true }]) {
    assert.throws(() => resolveUploadResult(bad), /could not be uploaded/i,
      `${JSON.stringify(bad)} must not silently become an empty cell`);
  }
});

test('TC-7 the guard lives at the shared choke point, not in one form', () => {
  /* The whole point: every form in the app (stage forms, renewal, refunds,
     New Lease, Off-Lease modal, Add Period) calls uploadStageFile, so the
     rule has to be here. A future form gets it for free. */
  assert.match(SERVICE, /export async function uploadStageFile/);
  assert.match(SERVICE, /resolveUploadResult\(await uploadFileToDrive\(/,
    'uploadStageFile must route its answer through the rule');
});

test('TC-8 the api layer forwards the fields the rule depends on', () => {
  /* resolveUploadResult can only tell the two cases apart if the server's
     own answer reaches it — returning r.data.url alone (the pre-fix shape)
     would drop `recoverable` and silently re-open the bug. */
  assert.match(API, /\.then\(\(r\) => r\.data\)/,
    'the whole body must come back, not just the url');
  assert.doesNotMatch(API, /\.then\(\(r\) => r\.data\.url\)/);
  for (const field of ['attach', 'field', 'rowNum', 'rowNums', 'containerNos']) {
    assert.match(API, new RegExp(`\\b${field}\\b`), `${field} must still be forwarded to the server`);
  }
});
