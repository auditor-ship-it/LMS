import test from 'node:test';
import assert from 'node:assert/strict';
import { buildOffLeaseKeySet, isGoingOffLease } from './offLeaseExclusion.service.js';

const OL = [
  ['SITE CABIN 59', '', 'Office Cabin', 'Site Cabin', 'CLI149', 'EXCELLENT PROJECTS INDIA PVT LTD'],
  ['Site Cabin 56', 'OF0030', '20FT Cabin', 'Site Cabin', 'CLI149', 'ORBITTAL ELECTROMECH ENGINEERING PROJECTS PVT LTD'],
  ['', '', '', '', '', 'no container']
];

test('OX-1: matches container + client, ignoring case/spacing/punctuation', () => {
  const s = buildOffLeaseKeySet(OL);
  assert.equal(isGoingOffLease(s, 'Site Cabin 59', 'Excellent Projects India Pvt. Ltd.'), true);
  assert.equal(isGoingOffLease(s, 'SITE CABIN 56', 'Orbittal Electromech Engineering Projects Pvt Ltd'), true);
});

test('OX-2: same container name under a DIFFERENT client is not excluded', () => {
  const s = buildOffLeaseKeySet(OL);
  assert.equal(isGoingOffLease(s, 'Site Cabin 59', 'ORBITTAL ELECTROMECH ENGINEERING PROJECTS PVT LTD'), false);
  assert.equal(isGoingOffLease(s, 'CRIU4025301', 'FEV INDIA PRIVATE LIMITED'), false);
});
