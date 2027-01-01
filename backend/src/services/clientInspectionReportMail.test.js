import test from 'node:test';
import assert from 'node:assert/strict';
import { parseClientEmails, buildClientInspectionReportMail, stage4InspectionMailRecipients, clientReportRecipients } from './offlease.service.js';

test('parseClientEmails: several addresses, any separator, duplicates and junk dropped', () => {
  assert.deepEqual(parseClientEmails('a@x.com, b@y.in; a@x.com  c@z.org'), ['a@x.com', 'b@y.in', 'c@z.org']);
  assert.deepEqual(parseClientEmails('not an email, , @x.com'), []);
  assert.deepEqual(parseClientEmails(undefined), []);
});

const lines = [
  { n: 1, section: 'Inspection', item: 'Right Side', status: 'Good', final: '', photo: '', inspectorRemark: '', approverRemark: '' },
  { n: 2, section: 'Inspection', item: 'Floor (Inside)', status: 'Damage', final: '5000', photo: 'https://drive.google.com/file/d/abc/view', inspectorRemark: 'dirty <b>area</b>', approverRemark: '' }
];

test('client report mail: final amount per line only — no total, no estimates, no approval line, logo included', () => {
  const m = buildClientInspectionReportMail({ leaseId: 'OF0112', containerNo: 'CCLU1030700', clientName: 'Refrac', lines, photoCids: new Set(['cr-photo-2']), hasLogo: true, noClientEmail: false });
  assert.equal(m.subject, 'Inspection Report — OF0112 · CCLU1030700 (Refrac)');
  assert.match(m.html, /cid:crystal-logo/);
  assert.match(m.html, /cid:cr-photo-2/);
  assert.match(m.html, /₹5,000/);
  assert.ok(!/Total/i.test(m.html), 'no total anywhere');
  assert.ok(!/Estimate|CEO Approval|Approved ·|via review link/i.test(m.html), 'no internal estimate / approval wording');
  assert.ok(!/not sent to the client/.test(m.html));
  assert.match(m.html, /dirty &lt;b&gt;area&lt;\/b&gt;/);   // remark text is escaped
});

const CC = ['pushpa.shetty@crystalgroup.in', 'shivani.dhall@crystalgroup.in', 'crm@crystalgroup.in', 'mansi.agarwal@crystalgroup.in'];

test('Stage 4 submission mail never goes TO the client', () => {
  // the form's Email ID holds only the client's address -> Shivani is TO, rest CC
  let r = stage4InspectionMailRecipients('client@x.com', 'client@x.com, other@x.com', CC);
  assert.equal(r.to, 'shivani.dhall@crystalgroup.in');
  assert.ok(!r.cc.includes('shivani.dhall@crystalgroup.in') && r.cc.length === 3);
  // an inspector address alongside the client's stays; the client's is dropped
  r = stage4InspectionMailRecipients('sitaram@crystalgroup.in, client@x.com', 'client@x.com', CC);
  assert.equal(r.to, 'sitaram@crystalgroup.in');
  // nothing to do when it has no client address (unchanged behaviour)
  r = stage4InspectionMailRecipients('sitaram@crystalgroup.in', 'client@x.com', CC);
  assert.equal(r.to, 'sitaram@crystalgroup.in');
  assert.deepEqual(r.cc, CC);
});

test('client report recipients: client email + form Email ID, never a Crystal address', () => {
  assert.deepEqual(clientReportRecipients('A@x.com', 'a@x.com, b@y.in'), ['a@x.com', 'b@y.in']);
  assert.deepEqual(clientReportRecipients('', 'sitaram@crystalgroup.in'), []);
  assert.deepEqual(clientReportRecipients(undefined, 'na'), []);
});

test('client report mail: with no client email the CRM copy says so', () => {
  const m = buildClientInspectionReportMail({ leaseId: '', containerNo: 'C1', clientName: '', lines: [], photoCids: new Set(), hasLogo: false, noClientEmail: true });
  assert.match(m.html, /not sent to the client/);
  assert.ok(!/cid:crystal-logo/.test(m.html));
  assert.match(m.html, /No costed line items/);
});
