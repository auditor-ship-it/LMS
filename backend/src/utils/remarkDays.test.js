import test from 'node:test';
import assert from 'node:assert/strict';
import { remarkDay, remarkDaysForStage, todayKey, REMARK_RULE_START } from './remarkDays.js';

test('RD-1: parses both stamp shapes, rejects junk', () => {
  assert.equal(remarkDay('28/12/2026 09:30:00'), '2026-12-28');
  assert.equal(remarkDay('05-01-2027 10:00'), '2027-01-05');
  assert.equal(remarkDay('nonsense'), null);
  assert.equal(remarkDay(''), null);
});

test('RD-2: only days on/after the rule start and for the current stage (or untagged) count', () => {
  const rows = [
    { timestamp: '27/12/2026 10:00:00', stage: '1' },   // before the rule
    { timestamp: '28/12/2026 10:00:00', stage: '1' },
    { timestamp: '28/12/2026 17:00:00', stage: '1' },   // same day twice -> once
    { timestamp: '29/12/2026 10:00:00', stage: '' },    // record-wide
    { timestamp: '30/12/2026 10:00:00', stage: '6' }    // other stage
  ];
  assert.deepEqual(remarkDaysForStage(rows, 1), ['2026-12-28', '2026-12-29']);
  assert.deepEqual(remarkDaysForStage(rows, 6), ['2026-12-29', '2026-12-30']);
  assert.deepEqual(remarkDaysForStage(rows, null), ['2026-12-29']);
  assert.equal(REMARK_RULE_START, '2026-12-28');
});

test('RD-3: todayKey is local YYYY-MM-DD', () => {
  assert.equal(todayKey(new Date(2026, 11, 28, 23, 59)), '2026-12-28');
});
