import test from 'node:test';
import assert from 'node:assert/strict';
import { _holdExpiryIso, OL_HOLD_TIMESTAMP_COL } from './offlease.service.js';

const row = (stamp) => { const r = []; r[OL_HOLD_TIMESTAMP_COL] = stamp; return r; };
const fmt = (iso) => { const a = new Date(iso); return `${a.getFullYear()}-${a.getMonth() + 1}-${a.getDate()} ${a.getHours()}:${a.getMinutes()}`; };

test('HX-1: released at the 09:10 run on the 7th day after the hold date', () => {
  // expireOldHolds compares DATES (parseDate drops time-of-day), so a hold placed
  // any time on 28/12/2026 is released by the 09:10 run on 04/01/2027.
  for (const stamp of ['28/12/2026 13:00:00', '28/12/2026 07:00:00']) {
    assert.equal(fmt(_holdExpiryIso(row(stamp))), '2027-1-4 9:10');
  }
});

test('HX-2: unreadable stamp gives blank, not a guess', () => {
  assert.equal(_holdExpiryIso(row('garbage')), '');
  assert.equal(_holdExpiryIso(row('')), '');
});
