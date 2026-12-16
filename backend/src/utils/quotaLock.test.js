/**
 * Regression tests for the self-renewing Google Sheets quota lockout
 * (found live 2026-12-16 — see quotaLock.js's own doc comment).
 *
 * The bug was not that the lock existed, but that BEING locked out is
 * itself reported as a quota error, so every request the lock blocked
 * pushed the expiry another full window into the future. Under ordinary
 * traffic the window never closed and every live Sheets read — the
 * Sheets->Mongo reconcile and the Stage 3 Gate-In form refresh included —
 * stayed blocked until the process was redeployed.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tripGlobalQuotaLock, getGlobalQuotaLock, GLOBAL_LOCK_KEY, LOCKOUT_SECONDS } from './quotaLock.js';
import { cacheRemove } from './memoryCache.js';

const WINDOW_MS = LOCKOUT_SECONDS * 1000;
const realNow = Date.now;

/** Runs fn with the clock frozen at `ms` — memoryCache reads Date.now() for
 *  both the expiry it stores and the expiry it checks, so this controls
 *  the lock's whole lifetime without any real waiting. */
function at(ms, fn) {
  Date.now = () => ms;
  try { return fn(); } finally { Date.now = realNow; }
}

function reset() { cacheRemove(GLOBAL_LOCK_KEY); }

test('TC-1: a first trip opens a window of exactly LOCKOUT_SECONDS', () => {
  reset();
  const T = 1_800_000_000_000;
  const lock = at(T, () => tripGlobalQuotaLock());
  assert.equal(lock.expiresAt, T + WINDOW_MS);
  assert.equal(at(T + 1000, () => getGlobalQuotaLock()).expiresAt, T + WINDOW_MS);
});

test('TC-2: tripping again while locked does NOT push the expiry out', () => {
  reset();
  const T = 1_800_000_000_000;
  at(T, () => tripGlobalQuotaLock());
  at(T + 2000, () => tripGlobalQuotaLock());
  /* Scaled to the window, not a fixed number of seconds: the test must
     stay INSIDE the lock however long LOCKOUT_SECONDS is configured. */
  const inside = Math.floor(WINDOW_MS / 2);
  at(T + inside, () => tripGlobalQuotaLock());
  assert.equal(
    at(T + inside + 1, () => getGlobalQuotaLock()).expiresAt,
    T + WINDOW_MS,
    'expiry must stay anchored to the FIRST error, not the latest trip'
  );
});

test('TC-3: the window really closes, and a later real error opens a fresh one', () => {
  reset();
  const T = 1_800_000_000_000;
  at(T, () => tripGlobalQuotaLock());
  assert.ok(at(T + WINDOW_MS - 1000, () => getGlobalQuotaLock()), 'still locked just before expiry');
  assert.equal(at(T + WINDOW_MS + 1000, () => getGlobalQuotaLock()), null, 'lock must expire');

  const T2 = T + WINDOW_MS + 1000;
  const fresh = at(T2, () => tripGlobalQuotaLock());
  assert.equal(fresh.expiresAt, T2 + WINDOW_MS, 'a genuine ongoing outage still gets covered');
});

test('TC-4: the live feedback loop — blocked traffic can no longer hold the lock open', () => {
  reset();
  const T = 1_800_000_000_000;
  at(T, () => tripGlobalQuotaLock()); // one real 429

  /* Exactly what used to happen on production: withQuotaRetry throws
     "already locked out" without calling Google, errorHandler answers 429,
     responseCache sees the 429 body and trips. Once every 2s for 4 minutes
     is a quiet app by this system's standards. */
  for (let t = T + 2000; t < T + WINDOW_MS - 2000; t += 2000) at(t, () => tripGlobalQuotaLock());

  assert.equal(
    at(T + WINDOW_MS + 1000, () => getGlobalQuotaLock()),
    null,
    'blocked requests, one every 2s for the whole window, must not extend the lockout by even one ms'
  );
});

test('TC-5: trip consults the live lock before writing one', () => {
  const src = fs.readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), 'quotaLock.js'),
    'utf8'
  );
  const body = src.slice(src.indexOf('export function tripGlobalQuotaLock'));
  const head = body.slice(0, body.indexOf('cachePut'));
  assert.match(head, /cacheGet\(GLOBAL_LOCK_KEY\)/, 'must read the existing lock first');
  assert.match(head, /if \(existing\) return existing;/, 'must bail out while a lock is live');
});
