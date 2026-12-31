/**
 * EVERY SEND-BACK IS DATED, IN MONGO AND ON THE SHEET.
 *
 * Covers the 2026-12-14 request: "jo bhi stage se send back hota hai uska
 * bhi date store hona chhaiye hai mango db and sheet pe".
 *
 * Two kinds of test here, for two different failure modes:
 *
 *   1. _resolveStampAt is exercised for real — it is the single rule every
 *      send-back path now leans on, and its failure mode is SILENT: a bad
 *      input falls back to now, so the entry still appears and only the time
 *      on it is wrong. Nothing downstream would complain.
 *
 *   2. The rest read the SOURCE of the two services. These paths cannot be
 *      called without Mongo, Google Sheets and a signed-in user, and the
 *      regression they guard against is a path being added (or an existing
 *      one edited) WITHOUT its history entry — which is exactly a source-
 *      level property. Same approach, and the same reason, as
 *      frontend/src/services/offLeaseTrackArgs.test.js TC-3.
 *
 * Run: node --test src/services/offleaseSendBackAudit.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { _resolveStampAt } from './offleaseMoveHistory.service.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const OFFLEASE_SRC = readFileSync(join(HERE, 'offlease.service.js'), 'utf8');
const REFUNDS_SRC = readFileSync(join(HERE, 'refunds.service.js'), 'utf8');
const HISTORY_SRC = readFileSync(join(HERE, 'offleaseMoveHistory.service.js'), 'utf8');

/** The body of `name`, from its declaration to the next top-level
 *  declaration — enough to assert what one function does and does not do,
 *  without a parser. */
function bodyOf(src, name) {
  const start = src.indexOf(`export async function ${name}(`);
  assert.notEqual(start, -1, `${name} not found — was it renamed?`);
  const after = src.slice(start + 10);
  const nextDecl = after.search(/\n(?:export (?:async )?function|\/\*\*\n \* [A-Z])/);
  return nextDecl === -1 ? after : after.slice(0, nextDecl);
}

/* ============================================================
   TC-1 — the stamp rule, for real
   ============================================================ */

test('TC-1a: an ISO string off the outbox is used exactly, not re-stamped', () => {
  // The real shape: the Fast path wrote this the moment the user clicked,
  // the replay runs later and must not substitute its own clock.
  const iso = '2026-12-11T11:51:58.000Z';
  assert.equal(_resolveStampAt(iso).toISOString(), iso);
});

test('TC-1b: a Date is passed through untouched', () => {
  const d = new Date('2026-11-27T04:30:00.000Z');
  assert.equal(_resolveStampAt(d).getTime(), d.getTime());
});

test('TC-1c: nothing supplied falls back to now', () => {
  const before = Date.now();
  for (const v of [undefined, null, '']) {
    const got = _resolveStampAt(v).getTime();
    assert.ok(got >= before && got <= Date.now() + 1000,
      `${JSON.stringify(v)} should fall back to now, got ${new Date(got).toISOString()}`);
  }
});

test('TC-1d: garbage falls back to now instead of throwing or storing Invalid Date', () => {
  // A send-back must never fail because of its own audit trail, and an
  // "Invalid Date" written into the sheet would be worse than a fallback.
  const before = Date.now();
  for (const v of ['not a date', 'row_17', new Date('nonsense'), {}, 0 / 0]) {
    let got;
    assert.doesNotThrow(() => { got = _resolveStampAt(v); }, `threw on ${String(v)}`);
    assert.ok(got instanceof Date, `not a Date for ${String(v)}`);
    assert.ok(!Number.isNaN(got.getTime()), `Invalid Date for ${String(v)}`);
    assert.ok(got.getTime() >= before, `did not fall back to now for ${String(v)}`);
  }
});

test('TC-1e: a numeric epoch is honoured rather than silently dropped', () => {
  const ms = Date.UTC(2026, 10, 27, 4, 30, 0);
  assert.equal(_resolveStampAt(ms).getTime(), ms);
});

/* ============================================================
   TC-2 — every send-back path logs a dated entry
   ============================================================ */

/* Each live (sheet-writing) send-back function, and the moment variable it
   must stamp its history entry with. Adding a new send-back without adding
   it here is the gap this file exists to make loud — see TC-5. */
const SEND_BACK_PATHS = [
  // [function, source, the variable carrying the real moment]
  ['saveOffLeaseSendBack', OFFLEASE_SRC, 'sentBackAtIso'],
  ['saveOffLeaseSendBackToStage1', OFFLEASE_SRC, 'sentBackAtIso'],
  ['saveOffLeaseSendBackFromApproval', OFFLEASE_SRC, 'sentBackAt'],
  ['saveOffLeaseSendBackFromBilling', OFFLEASE_SRC, 'sentBackAtIso'],
  ['saveOffLeaseInspectionApprovalAction', OFFLEASE_SRC, 'decidedAt'],
  ['saveOffLeaseFinalConfirmationAction', OFFLEASE_SRC, 'decidedAt'],
  ['expireOldHolds', OFFLEASE_SRC, null], // cron, not a request path — append time IS the moment
  ['decideRefundSendBack', REFUNDS_SRC, 'sentBackAt']
];

test('TC-2a: every send-back path appends a SENT_BACK history entry', () => {
  for (const [name, src] of SEND_BACK_PATHS) {
    const body = bodyOf(src, name);
    const logs = body.includes('_logOffLeaseSendBack(')
      || (body.includes('addMoveHistoryEntry(') && body.includes("event: 'SENT_BACK'"));
    assert.ok(logs, `${name} does not append a SENT_BACK entry — a send-back with no date`);
  }
});

test('TC-2b: each one stamps it with the real moment, not append time', () => {
  for (const [name, src, moment] of SEND_BACK_PATHS) {
    if (!moment) continue;
    const body = bodyOf(src, name);
    assert.ok(new RegExp(`at: ${moment}\\b`).test(body),
      `${name} logs its entry without "at: ${moment}" — the replay would stamp it whenever the outbox drained`);
  }
});

test('TC-2c: history logging never fails the send-back it is auditing', () => {
  for (const [name, src] of SEND_BACK_PATHS) {
    const body = bodyOf(src, name);
    if (body.includes('_logOffLeaseSendBack(')) continue; // the helper catches internally
    const at = body.indexOf('addMoveHistoryEntry(');
    assert.ok(body.lastIndexOf('try {', at) > -1 && body.indexOf('catch', at) > -1,
      `${name} calls addMoveHistoryEntry outside a try/catch`);
  }
});

/* ============================================================
   TC-3 — the Fast paths carry the moment into the replay
   ============================================================ */

/* Each Mongo-first path, and the replay kind it enqueues. Mongo is written
   now and the sheet later; if the moment is not carried across, the two
   stores disagree about when the send-back happened — which is precisely
   what "mongo db and sheet pe" rules out. */
const FAST_PATHS = [
  ['saveOffLeaseSendBackFast', OFFLEASE_SRC, 'offlease.saveOffLeaseSendBack'],
  ['saveOffLeaseSendBackToStage1Fast', OFFLEASE_SRC, 'offlease.saveOffLeaseSendBackToStage1'],
  ['saveOffLeaseSendBackFromApprovalFast', OFFLEASE_SRC, 'offlease.saveOffLeaseSendBackFromApproval'],
  ['saveOffLeaseSendBackFromBillingFast', OFFLEASE_SRC, 'offlease.saveOffLeaseSendBackFromBilling'],
  ['saveOffLeaseInspectionApprovalActionFast', OFFLEASE_SRC, 'offlease.saveOffLeaseInspectionApprovalAction'],
  ['saveOffLeaseFinalConfirmationActionFast', OFFLEASE_SRC, 'offlease.saveOffLeaseFinalConfirmationAction'],
  ['decideRefundSendBackFast', REFUNDS_SRC, 'refunds.decideRefundSendBack']
];

test('TC-3a: every Fast send-back passes a timestamp into its replay', () => {
  for (const [name, src, kind] of FAST_PATHS) {
    const body = bodyOf(src, name);
    const line = body.split('\n').find((l) => l.includes(`enqueueSheetReplay('${kind}'`));
    assert.ok(line, `${name} does not enqueue ${kind}`);
    assert.ok(/toISOString\(\)/.test(line),
      `${name} enqueues ${kind} without a timestamp — the sheet would be stamped at replay time:\n    ${line.trim()}`);
  }
});

test('TC-3b: no Fast path enqueues FEWER arguments than its live function declares', () => {
  // The exact bug class that lost three Stage 1 fields on 2026-12-11: a
  // caller and a callee disagreeing about the argument list, silently.
  for (const [fastName, src, kind] of FAST_PATHS) {
    const liveName = kind.split('.')[1];
    const decl = src.slice(src.indexOf(`export async function ${liveName}(`));
    const params = decl.slice(decl.indexOf('(') + 1, decl.indexOf(')')).split(',').filter((p) => p.trim());

    const line = bodyOf(src, fastName).split('\n').find((l) => l.includes(`enqueueSheetReplay('${kind}'`));
    const argsText = line.slice(line.indexOf('[') + 1, line.lastIndexOf(']'));
    // Count top-level commas only — an inline { ...opts, x: y } is ONE argument.
    let depth = 0;
    let args = argsText.trim() ? 1 : 0;
    for (const ch of argsText) {
      if ('([{'.includes(ch)) depth++;
      else if (')]}'.includes(ch)) depth--;
      else if (ch === ',' && depth === 0) args++;
    }
    assert.ok(args >= params.length,
      `${fastName} replays ${liveName} with ${args} argument(s) but it declares ${params.length} — the trailing one(s) would arrive undefined`);
  }
});

/* ============================================================
   TC-4 — both stores, in one call
   ============================================================ */

test('TC-4: addMoveHistoryEntry writes the sheet AND the Mongo mirror', () => {
  // This is the whole reason one history entry satisfies "mongo db and
  // sheet pe". If either write were dropped, every test above would still
  // pass and half the requirement would be silently gone.
  const body = HISTORY_SRC.slice(HISTORY_SRC.indexOf('export async function addMoveHistoryEntry'));
  assert.ok(body.includes('appendRow(H_SHEET, row)'), 'no longer appends to the sheet');
  assert.ok(body.includes('appendMongoMirrorRow(H_SHEET, row)'), 'no longer appends to the Mongo mirror');
});

/* ============================================================
   TC-5 — THE REGRESSION: a new send-back path with no date
   ============================================================ */

test('TC-5: every function that writes a Sent Back status is on the covered list', () => {
  /* Walks BOTH services for any live function that writes the string
     'Sent Back' into a column, and fails if it is not one of the paths
     TC-2 checks. A new send-back added next year is caught here rather
     than discovered months later as a record with no date on it. */
  const covered = new Set(SEND_BACK_PATHS.map(([n]) => n));
  const allowed = new Set([
    // Writes the marker as part of READING/clearing, not as a send-back of
    // its own — listed explicitly so the exemption is a decision, not a gap.
    'saveOffLeaseStage', 'saveOffLeaseStageFast'
  ]);

  const missing = [];
  for (const src of [OFFLEASE_SRC, REFUNDS_SRC]) {
    const re = /export async function (\w+)\s*\(/g;
    let m;
    const decls = [];
    while ((m = re.exec(src)) !== null) decls.push([m[1], m.index]);
    for (let i = 0; i < decls.length; i++) {
      const [name, at] = decls[i];
      const body = src.slice(at, i + 1 < decls.length ? decls[i + 1][1] : src.length);
      if (name.endsWith('Fast')) continue;           // Fast paths are TC-3's job
      /* WRITES the marker, as opposed to merely comparing against it — a
         bare /'Sent Back'/ would match every === check in the file and
         flag read-only queue builders. Three real shapes: a literal sheet
         write, a plain assignment, and the Approve/Reject ternary Stage 4A
         and 4.5 both use. */
      const writes = /values: \[\['Sent Back'\]\]/.test(body)
        || /[^=!<>] = 'Sent Back';/.test(body)
        || /\? 'Sent Back' :/.test(body);
      if (!writes) continue;
      if (covered.has(name) || allowed.has(name)) continue;
      missing.push(name);
    }
  }
  assert.deepEqual(missing, [],
    `these write a "Sent Back" status but are not in SEND_BACK_PATHS, so nothing checks that they record a date: ${missing.join(', ')}`);
});

/* ============================================================
   TC-Billing-Fast — the replay argument must be declared
   ============================================================ */

test('Billing send-back fast path declares sentBackAt before using it', () => {
  // It was passed to enqueueSheetReplay without a declaration: a
  // ReferenceError after the Mongo write, so the sheet replay (and its
  // history entry) never happened.
  const body = bodyOf(OFFLEASE_SRC, 'saveOffLeaseSendBackFromBillingFast');
  assert.match(body, /const sentBackAt = new Date\(\)/);
  assert.ok(body.indexOf('const sentBackAt') < body.indexOf('sentBackAt.toISOString()'));
});
