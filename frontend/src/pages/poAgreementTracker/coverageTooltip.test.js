/**
 * PO & Agreement Tracker — month-coverage tooltip crash.
 *
 * Node's built-in test runner, no new dependency — same house style as
 * uploadFileSafety.test.js next to it.
 *
 * Run: node --test src/pages/poAgreementTracker/coverageTooltip.test.js
 *
 * WHY THIS FILE EXISTS. 2026-12-15, live on /po-agreement-tracker: the
 * entire page fell to the error boundary with
 *
 *   Something went wrong
 *   Cannot read properties of null (reading 'from')
 *
 * The cell-coverage test and the cell TOOLTIP consulted different things.
 * Coverage was "the current period covers this month OR some backfilled
 * history period does"; the tooltip then read the CURRENT period's
 * `range.from`. Those are not the same object, so a month covered only
 * by history — with the current range null — threw on every render.
 *
 * resolveCoverageRange returns null in ordinary, common situations: no
 * usable current start/valid-till, or the container was deployed after the
 * month in question. It was the AAK India agreement backfilled onto
 * CICU8118070 / CICU8118167 at 09:03 that finally lined the two up.
 *
 * The fix makes the mismatch unrepresentable: coveringPeriodFor returns
 * the period that actually did the covering, so the tooltip can only
 * describe the period the test consulted. These tests re-implement that
 * helper exactly (the page is .jsx and cannot be imported by node --test)
 * and additionally assert the page source still routes through it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const PAGE = readFileSync(new URL('./PoAgreementTrackerPage.jsx', import.meta.url), 'utf8');

/* Mirror of the page's own two helpers, kept deliberately small. */
function coverageMonthsForYear(startStr, endStr, year) {
  if (!startStr || !endStr) return null;
  const [sy, sm] = startStr.split('-').map(Number);
  const [ey, em] = endStr.split('-').map(Number);
  if (ey < year || sy > year) return null;
  return { from: sy < year ? 0 : sm - 1, to: ey > year ? 11 : em - 1 };
}
function coveringPeriodFor(m, range, history, year) {
  if (range && m >= range.from && m <= range.to) return { range, source: 'current' };
  for (const h of history || []) {
    const r = coverageMonthsForYear(h.startDate, h.endDate, year);
    if (r && m >= r.from && m <= r.to) return { range: r, source: 'history', entry: h };
  }
  return null;
}

/* The real AAK India row: an agreement period backfilled onto a container
   whose own current range could not be resolved. */
const AAK_HISTORY = [{ startDate: '2026-11-15', endDate: '2026-12-01' }];

test('TC-1 the crash: history covers the month while the current range is null', () => {
  const cover = coveringPeriodFor(10, null, AAK_HISTORY, 2026); // November
  assert.ok(cover, 'November must still read as covered — that part was never wrong');
  assert.equal(cover.source, 'history');
  /* The pre-fix caller did `range.from !== range.to` with range === null,
     which is exactly the TypeError the user saw. */
  assert.doesNotThrow(() => cover.range.from !== cover.range.to);
  assert.deepEqual(cover.range, { from: 10, to: 11 });
});

test('TC-2 a history-covered month is described by the history period\'s own dates', () => {
  const cover = coveringPeriodFor(11, null, AAK_HISTORY, 2026); // December
  assert.equal(cover.source, 'history');
  assert.equal(cover.entry.startDate, '2026-11-15');
  assert.equal(cover.entry.endDate, '2026-12-01');
});

test('TC-3 the current period still wins when it covers the month', () => {
  const cover = coveringPeriodFor(5, { from: 0, to: 11 }, AAK_HISTORY, 2026);
  assert.equal(cover.source, 'current');
  assert.deepEqual(cover.range, { from: 0, to: 11 });
});

test('TC-4 an uncovered month returns null, so no tooltip is built', () => {
  assert.equal(coveringPeriodFor(0, null, AAK_HISTORY, 2026), null); // January
  assert.equal(coveringPeriodFor(5, null, [], 2026), null);
  assert.equal(coveringPeriodFor(5, null, undefined, 2026), null);
});

test('TC-5 a single-month current range still reads as a single month', () => {
  const cover = coveringPeriodFor(3, { from: 3, to: 3 }, [], 2026);
  assert.equal(cover.range.from, cover.range.to, 'drives the "valid upto" wording');
});

test('TC-6 the page never dereferences the unconsulted range again', () => {
  /* The regression in one line: the tooltip must not reach past the
     covering period back to the raw `range`. */
  assert.ok(!/const title = inRange/.test(PAGE),
    'the boolean-then-deref shape is what crashed; it must be gone');
  assert.match(PAGE, /const cover = coveringPeriodFor\(/);
  assert.match(PAGE, /const inRange = Boolean\(cover\)/);
  assert.ok(!/\? \(range\.from !== range\.to/.test(PAGE),
    'tooltip must read cover.range, never the possibly-null range');
});

test('TC-7 the helper returns the covering period, not a bare boolean', () => {
  assert.match(PAGE, /function coveringPeriodFor\(m, range, history, year\)/);
  assert.ok(!/function isMonthCoveredByAny/.test(PAGE),
    'the boolean helper is what allowed the two sides to disagree');
  assert.match(PAGE, /return \{ range, source: 'current' \}/);
  assert.match(PAGE, /source: 'history', entry: h/);
});
