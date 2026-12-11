/**
 * Off-Lease "add to tracking" — argument-chain consistency.
 *
 * Node's built-in test runner, reading the three files as TEXT (no React,
 * no bundler, no DOM): `node --test src/services/offLeaseTrackArgs.test.js`
 * from the frontend folder.
 *
 * WHY THIS EXISTS. On 2026-12-11, SZLU9656796 and SZLU9181601 were raised
 * with an Off-Lease Intimation Date, a Final Billing Date and a Client
 * Email, and all three arrived at the sheet blank. Nothing was broken in
 * the modal, the api layer, the controller or the service — every one of
 * them handled the fields correctly. The loss happened in one wrapper:
 *
 *     LeaseExpiryPage  ->  trackContainer(...9 arguments...)
 *     trackContainer(a, b, c, d, e, f)            <- declared SIX
 *        -> addToOffLeaseTracking(a, b, c, d, e, f)
 *
 * JavaScript discards extra arguments without a word, so the three fields
 * were dropped one call short of the network with no error anywhere — not
 * in the console, not in the response, not in the sheet. The only visible
 * symptom was blank cells hours later.
 *
 * A type checker would catch this; this repo has none. So the chain is
 * asserted here instead: the three layers are a pure positional
 * pass-through, and every link must agree on length and order.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const read = (rel) => readFileSync(join(here, rel), 'utf8');

const SERVICE = read('./offLease.service.js');
const API = read('../api/offlease.api.js');
const PAGE = read('../pages/leaseExpiry/LeaseExpiryPage.jsx');

/** Split an argument list on top-level commas only — `it.row?.[0]` and
 *  `{ a, b }` must each count as ONE argument. */
function splitArgs(src) {
  const out = [];
  let depth = 0;
  let cur = '';
  for (const ch of src) {
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) depth--;
    if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** The text between the parens that follow `marker`, balanced. */
function parenAfter(src, marker, from = 0) {
  const start = src.indexOf(marker, from);
  assert.notEqual(start, -1, `could not find ${JSON.stringify(marker)} — did it get renamed?`);
  /* From the START of the marker, not its end: some markers (an
     `apiClient.post('/path'` call) already contain the opening paren. */
  const open = src.indexOf('(', start);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '(') depth++;
    else if (src[i] === ')') {
      depth--;
      if (depth === 0) return { body: src.slice(open + 1, i), end: i };
    }
  }
  throw new Error(`unbalanced parens after ${marker}`);
}

const trackDecl = splitArgs(parenAfter(SERVICE, 'export async function trackContainer').body);
const trackCall = splitArgs(parenAfter(SERVICE, 'await addToOffLeaseTracking').body);
const apiDecl = splitArgs(parenAfter(API, 'export const addToOffLeaseTracking =').body);

test('TC-1 trackContainer declares every parameter the api layer accepts', () => {
  assert.deepEqual(trackDecl, apiDecl,
    'trackContainer is a pure pass-through — its parameters must match addToOffLeaseTracking exactly, in order');
});

test('TC-2 trackContainer forwards every parameter it declares, in order', () => {
  assert.deepEqual(trackCall, trackDecl,
    'a parameter declared but not forwarded is silently dropped — this is the 2026-12-11 bug');
});

test('TC-3 THE REGRESSION: no caller passes more arguments than trackContainer takes', () => {
  /* The real failure. Both call sites in handleOffLeaseSubmit (bulk and
     single) were passing nine while trackContainer took six, and JS threw
     the last three away without complaint. */
  const calls = [];
  let from = 0;
  for (;;) {
    const at = PAGE.indexOf('trackContainer(', from);
    if (at === -1) break;
    const { body, end } = parenAfter(PAGE, 'trackContainer(', at);
    calls.push(splitArgs(body));
    from = end;
  }

  assert.ok(calls.length >= 2, `expected the bulk and single call sites, found ${calls.length}`);
  for (const [i, args] of calls.entries()) {
    assert.ok(args.length <= trackDecl.length,
      `call site ${i + 1} passes ${args.length} arguments to a function that declares ${trackDecl.length} — ` +
      `the extra ones are discarded silently. Passed: ${args.join(' | ')}`);
  }
});

test('TC-4 the three fields lost in the incident are all present in the chain', () => {
  for (const field of ['intimationDate', 'finalBillingDate', 'clientEmailId']) {
    assert.ok(trackDecl.includes(field), `trackContainer must declare ${field}`);
    assert.ok(apiDecl.includes(field), `addToOffLeaseTracking must declare ${field}`);
    assert.ok(API.includes(field), `${field} must be in the POST body`);
  }
});

test('TC-5 the api layer posts every parameter it declares', () => {
  /* Declaring a parameter and then leaving it out of the request body is
     the same failure one layer further down, and just as quiet. */
  const { body } = parenAfter(API, "apiClient.post('/offlease/tracking'");
  for (const param of apiDecl) {
    assert.ok(new RegExp(`\\b${param}\\b`).test(body),
      `${param} is declared but never reaches the request body`);
  }
});

/* ---------------------------------------------------------------- *
 * The second half of the same incident: the email confirmation file
 * ---------------------------------------------------------------- */

const MODAL = read('../pages/leaseExpiry/OffLeaseModal.jsx');
const UPLOAD_API = read('../api/upload.api.js');

test('TC-6 the Off-Lease modal tells the uploader where the file belongs', () => {
  /* The other half of 2026-12-11. This upload runs BEFORE its row exists,
     so it cannot attach by rowNum; it passes container numbers instead and
     the retry worker resolves the row later. Before the fix the call named
     no target at all, so a quota-deferred upload was queued with
     `attachTo: null` and the file was orphaned in Drive for good — 27 of
     them had accumulated since 2026-12-04. */
  const { body } = parenAfter(MODAL, 'await onUploadFile(');
  const args = splitArgs(body);

  assert.equal(args.length, 2,
    'the file alone is not enough — the upload must also say what it is for');
  assert.match(args[1], /attach:\s*'offleaseEmailConfirmation'/,
    'must name the attach target that upload.controller.js knows');
  assert.match(args[1], /containerNos/,
    'must carry the containers, since there is no row number yet');
});

test('TC-7 the upload api forwards containerNos to the server', () => {
  const { body } = parenAfter(UPLOAD_API, "apiClient.post('/uploads'");
  assert.match(body, /\bcontainerNos\b/,
    'declared in the modal but dropped here would orphan the file just as quietly');
});
