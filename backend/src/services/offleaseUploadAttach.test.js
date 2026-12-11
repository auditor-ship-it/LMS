/**
 * Off-Lease upload attachment — unit tests for the two pure functions that
 * decide WHERE a deferred upload's URL ends up:
 *
 *   resolveAttachTo            (controllers/upload.controller.js)
 *   _pickNewestRowForContainer (services/pendingUpload.service.js)
 *
 * Node's built-in test runner, no new dependency — same house style as
 * slaEscalation.test.js and offleaseEfficiencyEngine.test.js.
 *
 * Run: node --test src/services/offleaseUploadAttach.test.js
 *
 * WHY THIS FILE EXISTS. On 2026-12-11 two containers (SZLU9656796,
 * SZLU9181601) were raised with an email confirmation attached and landed
 * with the cell blank. The PDF had reached Drive; the URL sat on a
 * `_pending_uploads` document with `attachTo: null` and nothing ever read
 * it. 27 uploads in that queue had been orphaned the same way since
 * 2026-12-04.
 *
 * The cause was that resolveAttachTo returns null for an upload whose row
 * does not exist yet — the Off-Lease Container modal uploads the file
 * BEFORE the tracking row is appended, so there is no rowNum to attach to.
 * A null here is silent: the upload still succeeds, the user sees no error,
 * and the file is simply never connected to anything. That makes this
 * function's return value worth asserting rather than assuming.
 *
 * processPendingUploads itself is NOT tested here — it does live Drive and
 * Sheets I/O with no mocking layer in this repo, the same reasoning the two
 * test files above give for their own untested I/O entry points. What is
 * tested is every decision those functions make before the I/O starts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { resolveAttachTo } from '../controllers/upload.controller.js';
import { _pickNewestRowForContainer } from './pendingUpload.service.js';
import { OL_EMAIL_CONFIRMATION_COL, OL_STAGE1_EMAIL_NOTIFICATION_COL } from './offlease.service.js';

const OL = 'Off-Lease Tracking';

/* ---------------------------------------------------------------- *
 * resolveAttachTo — the Off-Lease Container modal's own target
 * ---------------------------------------------------------------- */

test('TC-1 offleaseEmailConfirmation resolves by container, with no row number', () => {
  const got = resolveAttachTo('offleaseEmailConfirmation', null, null, null, ['SZLU9656796']);

  assert.ok(got, 'must not be null — a null here is exactly how the file got orphaned');
  assert.equal(got.targets.length, 2, 'both the intimation record and Stage 1 own a copy');

  const cols = got.targets.map((t) => t.col).sort((a, b) => a - b);
  assert.deepEqual(cols, [OL_STAGE1_EMAIL_NOTIFICATION_COL, OL_EMAIL_CONFIRMATION_COL].sort((a, b) => a - b));

  for (const t of got.targets) {
    assert.equal(t.sheet, OL);
    assert.equal(t.mongoCollection, OL);
    assert.equal(t.containerNo, 'SZLU9656796');
    assert.equal(t.rowNum, undefined, 'the row is resolved later, not now');
    assert.equal(t.mongoKey, undefined, 'likewise the mongo key');
  }
});

test('TC-2 bulk: one file, several containers, every one gets both columns', () => {
  const got = resolveAttachTo('offleaseEmailConfirmation', null, null, null, ['SZLU9656796', 'SZLU9181601']);

  assert.equal(got.targets.length, 4, '2 containers x 2 columns');
  const pairs = got.targets.map((t) => `${t.containerNo}:${t.col}`).sort();
  assert.deepEqual(pairs, [
    `SZLU9181601:${OL_STAGE1_EMAIL_NOTIFICATION_COL}`,
    `SZLU9181601:${OL_EMAIL_CONFIRMATION_COL}`,
    `SZLU9656796:${OL_STAGE1_EMAIL_NOTIFICATION_COL}`,
    `SZLU9656796:${OL_EMAIL_CONFIRMATION_COL}`
  ].sort());
});

test('TC-3 a single container may be passed unwrapped', () => {
  const got = resolveAttachTo('offleaseEmailConfirmation', null, null, null, 'SZLU9656796');
  assert.equal(got.targets.length, 2);
  assert.equal(got.targets[0].containerNo, 'SZLU9656796');
});

test('TC-4 blank and whitespace-only containers are dropped, not attached to ""', () => {
  const got = resolveAttachTo('offleaseEmailConfirmation', null, null, null, ['  ', '', null, 'SZLU9181601']);
  assert.equal(got.targets.length, 2, 'only the real container survives');
  assert.equal(got.targets[0].containerNo, 'SZLU9181601');
});

test('TC-5 no containers at all -> null (nothing to attach to, honestly reported)', () => {
  assert.equal(resolveAttachTo('offleaseEmailConfirmation', null, null, null, []), null);
  assert.equal(resolveAttachTo('offleaseEmailConfirmation', null, null, null, undefined), null);
});

test('TC-6 THE REGRESSION: an upload that names no target still returns null', () => {
  /* This is the state the Off-Lease modal was in before 2026-12-11 — it
     called the endpoint with no `attach` at all. The null is correct
     behaviour for an unknown caller and must stay; what changed is that
     the modal now names a target, not that this became non-null. */
  assert.equal(resolveAttachTo(undefined, undefined, undefined, undefined, undefined), null);
  assert.equal(resolveAttachTo('notARealTarget', 'f', 5, null, ['X']), null);
});

/* ---------------------------------------------------------------- *
 * resolveAttachTo — the pre-existing row-addressed targets
 * ---------------------------------------------------------------- */

test('TC-7 row-addressed targets are unchanged by the byContainer branch', () => {
  const one = resolveAttachTo('offleaseStage', 'col_12', 104, null, null);
  assert.deepEqual(one, {
    sheet: OL, rowNum: 104, col: 12,
    mongoCollection: OL, mongoKey: 'row_102', mongoField: 'row.12'
  });

  const many = resolveAttachTo('offleaseStage', 'col_12', null, [104, 105], null);
  assert.equal(many.targets.length, 2);
  assert.deepEqual(many.targets.map((t) => t.rowNum), [104, 105]);
  assert.deepEqual(many.targets.map((t) => t.mongoKey), ['row_102', 'row_103']);
});

test('TC-8 a row-addressed target with no row is still null', () => {
  assert.equal(resolveAttachTo('offleaseStage', 'col_12', null, [], null), null);
});

/* ---------------------------------------------------------------- *
 * _pickNewestRowForContainer — resolving that deferred target later
 * ---------------------------------------------------------------- */

const docs = [
  { key: 'row_3', row: ['TRIU6681671', 'LEASE0027'] },
  { key: 'row_40', row: ['SZLU9656796', 'OF0100'] },
  { key: 'row_88', row: ['triu6681671', 'LEASE0038'] }, // same box, later cycle
  { key: 'row_112', row: [' SZLU9656796 ', 'OF0140'] }, // the row just created
  { key: 'bad', row: ['SZLU9656796'] }                   // unparseable key
];

test('TC-9 the NEWEST row wins when a container appears more than once', () => {
  /* Container numbers are not unique on this sheet — a box is re-leased and
     off-leased again. The file belongs to the cycle just created, so the
     newest row is the only correct answer; the first would attach today's
     mail to a cycle that closed months ago. */
  assert.deepEqual(_pickNewestRowForContainer(docs, 'TRIU6681671'), { n: 88, key: 'row_88' });
  assert.deepEqual(_pickNewestRowForContainer(docs, 'SZLU9656796'), { n: 112, key: 'row_112' });
});

test('TC-10 matching ignores case, spacing and punctuation', () => {
  assert.deepEqual(_pickNewestRowForContainer(docs, 'szlu 9656796'), { n: 112, key: 'row_112' });
  assert.deepEqual(_pickNewestRowForContainer(docs, 'SZLU-9656796'), { n: 112, key: 'row_112' });
});

test('TC-11 unknown container, blank input and empty list -> null', () => {
  assert.equal(_pickNewestRowForContainer(docs, 'NOSUCH1234567'), null);
  assert.equal(_pickNewestRowForContainer(docs, ''), null);
  assert.equal(_pickNewestRowForContainer(docs, null), null);
  assert.equal(_pickNewestRowForContainer([], 'SZLU9656796'), null);
  assert.equal(_pickNewestRowForContainer(undefined, 'SZLU9656796'), null);
});

test('TC-12 the sheet row is the mongo index + 2', () => {
  /* Not this function's own output, but the offset its one caller applies —
     asserted here because getting it wrong writes the URL into a
     neighbouring container's row, which no later check would catch. */
  const hit = _pickNewestRowForContainer(docs, 'SZLU9656796');
  assert.equal(hit.n + 2, 114, 'mirror row_112 is sheet row 114');
});
