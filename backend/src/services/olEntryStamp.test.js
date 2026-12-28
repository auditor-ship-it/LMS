import test from 'node:test';
import assert from 'node:assert/strict';
import { buildEntryStampMap, pickEntryStamp } from './olEntryStamp.service.js';

// cols: 0 container, 1 client, 2 update, 3 status
const rows = [
  ['Site Cabin 56', 'ORBITTAL ELECTROMECH ENGINEERING PROJECTS PVT LTD', '24/07/2026 16:25:43', 'Off-Lease'],
  ['SITE CABIN 56', 'EXCELLENT PROJECTS INDIA PVT LTD', '24/12/2026 12:50:33', 'Off-Lease'],
  ['Site Cabin 52', 'Luthra Projects', '03/10/2026 12:34:27', 'Off-Lease'],
  ['SITE CABIN 52', 'EXCELLENT PROJECTS INDIA PVT LTD', '24/12/2026 12:50:33', 'Off-Lease'],
  ['SITE CABIN 59', 'ORBITTAL ELECTROMECH ENGINEERING PROJECTS PVT LTD', '', ''],
  ['SITE CABIN 59', 'EXCELLENT PROJECTS INDIA PVT LTD', '24/12/2026 12:50:33', 'Off-Lease'],
  ['TRIU1', 'Only Client Ltd', '01/12/2026 10:00:00', 'Off-Lease']
];
const map = buildEntryStampMap(rows, { updCol: 2, stsCol: 3, clientCol: 1 });

test('ES-1: the stamp of THIS client wins, not the first off-lease of the container name', () => {
  assert.equal(pickEntryStamp(map, 'SITE CABIN 56', 'Excellent Projects India Pvt Ltd'), '24/12/2026 12:50:33');
  assert.equal(pickEntryStamp(map, 'Site Cabin 56', 'ORBITTAL ELECTROMECH ENGINEERING PROJECTS PVT LTD'), '24/07/2026 16:25:43');
  assert.equal(pickEntryStamp(map, 'SITE CABIN 52', 'EXCELLENT PROJECTS INDIA PVT LTD'), '24/12/2026 12:50:33');
});

test('ES-2: single candidate still resolves; unknown client among several gives blank (no wrong date)', () => {
  assert.equal(pickEntryStamp(map, 'TRIU1', 'Different Name'), '01/12/2026 10:00:00');
  assert.equal(pickEntryStamp(map, 'SITE CABIN 56', 'Totally Other Client'), '');
  assert.equal(pickEntryStamp(map, 'NOPE', 'x'), '');
});
