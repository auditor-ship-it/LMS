import test from 'node:test';
import assert from 'node:assert/strict';
import { parseEmails, noticeRecipients, buildExpiryNotice, EXPIRY_NOTICE_TEST_RECIPIENT } from './expiryDecisionNotice.service.js';

test('EN-1 client addresses are found in a free-text cell, once each', () => {
  assert.deepEqual(parseEmails('A@x.com; b@y.in, a@x.com / n/a'), ['A@x.com', 'b@y.in']);
  assert.deepEqual(parseEmails(''), []);
});
test('EN-2 test mode sends only to the auditor but still lists the real recipients', () => {
  const r = noticeRecipients({ clientEmails: ['c@x.com'], salePersonEmail: 's@crystalgroup.in' });
  assert.deepEqual(r.actual, [EXPIRY_NOTICE_TEST_RECIPIENT]);
  assert.deepEqual(r.intended, ['c@x.com', 's@crystalgroup.in', 'pushpa.shetty@crystalgroup.in', 'crm@crystalgroup.in']);
});
test('EN-3 a missing sale person or client address is just left out', () => {
  assert.deepEqual(noticeRecipients({}).intended, ['pushpa.shetty@crystalgroup.in', 'crm@crystalgroup.in']);
});
test('EN-4 the notice names the decision and the container and escapes values', () => {
  const m = buildExpiryNotice({ decision: 'Off-Lease', container: 'ABCD1234567', clientName: 'A <b> Ltd', intended: ['x@y.com'], fields: [['Remarks', 'ok']], actedBy: 'me@x.com' });
  assert.match(m.subject, /Off-Lease – ABCD1234567/);
  assert.match(m.html, /A &lt;b&gt; Ltd/);
  assert.match(m.body, /TEST MODE/);
});
