import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAccountsNoteMail } from './offlease.service.js';
import { remarkDaysForStage } from '../utils/remarkDays.js';

test('Accounts query mail: subject names the query, lease, container and client', () => {
  const m = buildAccountsNoteMail({ leaseId: 'OF0112', containerNo: 'CCLU1030700', clientName: 'Refrac Consultancy', kind: 'Query', text: 'Is the PI amount final?', link: 'https://x/y?a=1&b=2' });
  assert.equal(m.subject, 'Accounts query — OF0112 · CCLU1030700 (Refrac Consultancy)');
  assert.match(m.body, /Query: Is the PI amount final\?/);
  assert.match(m.html, /Accounts has added a <strong>query<\/strong>/);
  assert.match(m.html, /a=1&amp;b=2/);   // link is escaped in the HTML
});

test('Accounts remark mail: anything but "query" is a remark, and markup in the text is escaped', () => {
  const m = buildAccountsNoteMail({ leaseId: '', containerNo: 'C1', clientName: '', kind: 'whatever', text: '<script>alert(1)</script>\nline 2' });
  assert.equal(m.subject, 'Accounts remark — C1 (-)');
  assert.ok(!m.html.includes('<script>'));
  assert.match(m.html, /&lt;script&gt;/);
  assert.match(m.html, /<br>line 2/);
});

test('an Accounts note tagged Stage 4.5 never counts as the daily remark of another stage', () => {
  const rows = [
    { stage: '4.5', timestamp: '02/01/2027 10:00:00' },   // Accounts note
    { stage: '', timestamp: '03/01/2027 10:00:00' }       // ordinary record-wide remark
  ];
  assert.deepEqual(remarkDaysForStage(rows, 6), ['2027-01-03']);
});
