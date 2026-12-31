/**
 * Monthly Report — the pure rules (month ranges, renewal / agreement buckets).
 * Run: node --test src/services/monthlyReport.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { monthRange, recentMonths, monthKeyOfDate, buildRenewalTab, buildAgreementTab } from './monthlyReportPage.service.js';

const d = (s) => { const [dd, mm, yy] = s.split('-').map(Number); return new Date(yy, mm - 1, dd); };
const base = { customer: 'C', size: '40FT', type: 'Reefer', location: 'X', salePerson: 'S', deployed: d('01-01-2026'), poValidity: null, offLeased: false, renewedDate: null, submitted: null, approval: '', approvalDate: null, approver: '', draftCycle: '', draftValidity: null, submittedBy: '' };

test('monthRange covers exactly one calendar month', () => {
  const r = monthRange('2026-12');
  assert.equal(r.start.getMonth(), 11);
  assert.equal(r.end.getFullYear(), 2027);
  assert.equal(r.lastDay.getDate(), 31);
  assert.equal(monthRange('2026-13'), null);
  assert.equal(monthRange('junk'), null);
});

test('recentMonths is newest first and ends with the current month', () => {
  const m = recentMonths(3, new Date(2027, 0, 15));
  assert.deepEqual(m.map((x) => x.key), ['2027-01', '2026-12', '2026-11']);
  assert.equal(monthKeyOfDate(new Date(2026, 5, 9)), '2026-06');
});

test('renewal tab: expiring contracts are bucketed by renewal status; off-leased are ignored', () => {
  const rows = [
    { ...base, container: 'A', validUpto: d('10-12-2026') },
    { ...base, container: 'B', validUpto: d('20-12-2026'), approval: 'Approved', approvalDate: d('05-12-2026') },
    { ...base, container: 'C', validUpto: d('25-12-2026'), approval: 'Pending' },
    { ...base, container: 'D', validUpto: d('26-12-2026'), approval: 'Sent Back' },
    { ...base, container: 'E', validUpto: d('27-12-2026'), offLeased: true },
    { ...base, container: 'F', validUpto: d('01-11-2026') }
  ];
  const t = buildRenewalTab(rows, '2026-12');
  assert.equal(t.summary.expiring, 4);
  assert.equal(t.summary.notStarted, 1);
  assert.equal(t.summary.renewed, 1);
  assert.equal(t.summary.pending, 1);
  assert.equal(t.summary.sentBack, 1);
  assert.equal(t.summary.renewedInMonth, 1);
  assert.equal(t.summary.overdueEarlier, 1);
  assert.equal(t.rows.length, 4);
  assert.equal(t.rows[0].container, 'A');
});

test('agreement tab: submissions are listed by the month submitted', () => {
  const rows = [
    { ...base, container: 'A', validUpto: d('10-12-2027'), submitted: d('03-12-2026'), approval: 'Approved' },
    { ...base, container: 'B', validUpto: d('10-12-2027'), submitted: d('04-11-2026'), approval: 'Pending' }
  ];
  const t = buildAgreementTab(rows, '2026-12', new Date(2026, 11, 31));
  assert.equal(t.rows.length, 1);
  assert.equal(t.rows[0].status, 'Approved');
  assert.equal(t.snapshot.deployed, 2);
});

test('a malformed month gives an empty report instead of throwing', () => {
  assert.deepEqual(buildRenewalTab([], 'bad').rows, []);
  assert.deepEqual(buildAgreementTab([], 'bad').rows, []);
});
