import test from 'node:test';
import assert from 'node:assert/strict';
import { missingRemarkDays, shortDay } from './remarkPending.js';

const base = { start: '2026-12-28', today: '2026-12-30' };

test('RP-1: no remarks -> earlier days missed, today only due', () => {
  const r = missingRemarkDays({ ...base, remarkDates: [] });
  assert.deepEqual(r.missed, ['2026-12-28', '2026-12-29']);
  assert.equal(r.dueToday, true);
});

test('RP-2: a remark covers only its own day', () => {
  const r = missingRemarkDays({ ...base, remarkDates: ['2026-12-29', '2026-12-30'] });
  assert.deepEqual(r.missed, ['2026-12-28']);
  assert.equal(r.dueToday, false);
});

test('RP-3: stage entered later starts the count later; entry before rule start is clamped', () => {
  assert.deepEqual(missingRemarkDays({ ...base, entryAt: '2026-12-29T05:00:00', remarkDates: [] }).missed, ['2026-12-29']);
  assert.deepEqual(missingRemarkDays({ ...base, entryAt: '2026-11-01T05:00:00', remarkDates: [] }).missed, ['2026-12-28', '2026-12-29']);
});

test('RP-4: on the first day nothing is missed, only due; shortDay formats', () => {
  const r = missingRemarkDays({ start: '2026-12-28', today: '2026-12-28', remarkDates: [] });
  assert.deepEqual(r, { missed: [], dueToday: true });
  assert.equal(shortDay('2026-12-28'), '28-Dec');
});
