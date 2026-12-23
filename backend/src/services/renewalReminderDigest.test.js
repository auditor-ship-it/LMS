import test from 'node:test';
import assert from 'node:assert/strict';
import { qualifiesForReminder } from './renewalReminderDigest.service.js';

test('RD-1 both Agreement and PO expiring or overdue: listed', () => {
  assert.equal(qualifiesForReminder(-5, 9, 30), true);
  assert.equal(qualifiesForReminder(30, 30, 30), true);
});
test('RD-2 Agreement expiring but PO safe: not listed', () => {
  assert.equal(qualifiesForReminder(-5, 400, 30), false);
});
test('RD-3 PO expiring but Agreement safe: not listed', () => {
  assert.equal(qualifiesForReminder(500, 9, 30), false);
});
test('RD-4 only one date on file: judged on that date alone', () => {
  assert.equal(qualifiesForReminder(9, null, 30), true);
  assert.equal(qualifiesForReminder(null, 9, 30), true);
  assert.equal(qualifiesForReminder(400, null, 30), false);
});
test('RD-5 no dates at all: not listed', () => {
  assert.equal(qualifiesForReminder(null, null, 30), false);
});
