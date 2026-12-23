import test from 'node:test';
import assert from 'node:assert/strict';
import { pickGateFormForClient, isGatedIn } from './stage3Form.service.js';

const r = (status, customer, date) => ({ status, customer, date, timestamp: `${date} 10:00:00` });

test('GP-1 a client-matching Gate-OUT row must not hide the later Gate-IN rows (TRIU6617353)', () => {
  const rows = [
    r('Outward (Gate-Out)', 'ZENFOLD HYD ', '2026-08-10'),
    r('Inward (Gate-In)', 'Mumbai Depot', '2026-10-23'),
    r('Inward (Gate-In)', '', '2026-10-23'),
    r('Outward (Gate-Out)', 'JODAS EXPOIM PVT LTD', '2026-12-22')
  ];
  const sinceMs = new Date('2026-08-10T00:00:00').getTime();
  assert.equal(isGatedIn(pickGateFormForClient(rows, 'ZENFOLD SUSTAINABLE TECHNOLOGIES PRIVATE LIMITED', sinceMs)), true);
});
test('GP-2 an Inward row for the matching client is still preferred among Inward rows', () => {
  const rows = [r('Inward (Gate-In)', 'Other Co', '2026-10-01'), r('Inward (Gate-In)', 'ZENFOLD HYD', '2026-10-02'), r('Inward (Gate-In)', 'Other Co', '2026-10-03')];
  assert.equal(pickGateFormForClient(rows, 'Zenfold Hyd', 0).date, '2026-10-02');
});
test('GP-3 only Outward rows: unchanged, never reads as gated in', () => {
  const rows = [r('Outward (Gate-Out)', 'ZENFOLD HYD', '2026-08-10')];
  const pick = pickGateFormForClient(rows, 'ZENFOLD HYD', 0);
  assert.equal(pick.status, 'Outward (Gate-Out)');
  assert.equal(isGatedIn(pick), false);
});
