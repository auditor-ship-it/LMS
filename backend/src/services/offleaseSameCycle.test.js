/**
 * SAME CONTAINER + SAME CLIENT, NEW LEASE CYCLE, MUST BE OFF-LEASABLE AGAIN.
 *
 * Request 2026-12-30: SMPP's HNKU6097218 / MRKU0040856 were off-leased
 * (OF0033 / OF0036), leased again from 31-08-2026 under a new order, and the
 * old records blocked the new off-lease as "Already in Off-Lease tracking".
 *
 * Run: node --test src/services/offleaseSameCycle.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { _isSameOffLeaseCycle } from './offlease.service.js';

const SRC = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'offlease.service.js'), 'utf8');

test('a different Deployed Date is a new cycle, not a duplicate', () => {
  assert.equal(_isSameOffLeaseCycle('12-03-2026', '31/08/2026'), false);
});

test('the same Deployed Date is the same cycle, whatever the separator', () => {
  assert.equal(_isSameOffLeaseCycle('12-03-2026', '12/03/2026'), true);
  assert.equal(_isSameOffLeaseCycle('12-03-2026', '12-03-2026'), true);
});

test('a missing date on either side stays a duplicate (old, safe behaviour)', () => {
  assert.equal(_isSameOffLeaseCycle('', '31/08/2026'), true);
  assert.equal(_isSameOffLeaseCycle('12-03-2026', ''), true);
  assert.equal(_isSameOffLeaseCycle(undefined, null), true);
});

test('both add paths apply the cycle rule, not just container + client', () => {
  const uses = SRC.split('_isSameOffLeaseCycle(r[7], deployedCell)').length - 1;
  assert.equal(uses, 2, 'addToOffLeaseTracking and addToOffLeaseTrackingFast must both use it');
});
