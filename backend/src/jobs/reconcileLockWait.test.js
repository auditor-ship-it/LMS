/**
 * A live quota lock is a short pause, not a verdict on the whole cycle
 * (2026-12-16).
 *
 * Observed on production right after the self-renewing-lock fix shipped:
 * cycle after cycle reported "read 0 / 17" and finished in 0.3s. The lockout
 * was 300s and the reconcile cron fires every 300s, so the cycle's own late
 * reads tripped the lock, it expired about a minute AFTER the next cycle
 * began, and that cycle found it locked and skipped every sheet. Google's
 * limit is per MINUTE, so the quota had long recovered each time.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { lockWaitMs } from './sheetsReconcile.job.js';
import { LOCKOUT_SECONDS } from '../utils/quotaLock.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = fs.readFileSync(path.join(HERE, 'sheetsReconcile.job.js'), 'utf8');
const NOW = 1_800_000_000_000;

test('TC-1: no lock means no wait', () => {
  assert.equal(lockWaitMs(NOW, null), 0);
  assert.equal(lockWaitMs(NOW, undefined), 0);
  assert.equal(lockWaitMs(NOW, {}), 0);
});

test('TC-2: a live lock is waited out, resuming just after it expires', () => {
  assert.equal(lockWaitMs(NOW, { expiresAt: NOW + 30_000 }), 31_000);
});

test('TC-3: an already-expired lock costs nothing', () => {
  assert.equal(lockWaitMs(NOW, { expiresAt: NOW - 1 }), 0);
  assert.equal(lockWaitMs(NOW, { expiresAt: NOW }), 0);
});

test('TC-4: the wait is capped, so a stuck lock cannot hold the cycle hostage', () => {
  assert.equal(lockWaitMs(NOW, { expiresAt: NOW + 60 * 60 * 1000 }), 2 * 60 * 1000);
});

test('TC-5: the default lockout is shorter than the cron period and fits a minute window', () => {
  assert.ok(LOCKOUT_SECONDS >= 60, 'must outlast Google\'s per-minute reset');
  assert.ok(LOCKOUT_SECONDS < 300, 'must not equal the 5-minute reconcile cron period - that is what phase-locked it');
});

test('TC-6: a full lockout is always outwaited by one cycle step', () => {
  const full = { expiresAt: NOW + LOCKOUT_SECONDS * 1000 };
  assert.ok(lockWaitMs(NOW, full) >= LOCKOUT_SECONDS * 1000, 'the cap must not cut a normal lock short');
});

test('TC-7: the cycle consults the lock before every sheet, before reading it', () => {
  const loop = SRC.slice(SRC.indexOf('for (let i = 0; i < sheetNames.length; i++)'));
  const body = loop.slice(0, loop.indexOf('const r = await reconcileSheet(sheetName);') + 60);
  assert.match(body, /lockWaitMs\(\)/, 'must compute the wait inside the loop');
  assert.match(body, /await sleep\(waitMs\)/, 'must actually wait');
  assert.ok(body.indexOf('lockWaitMs()') < body.indexOf('reconcileSheet(sheetName)'), 'wait must precede the read');
});
