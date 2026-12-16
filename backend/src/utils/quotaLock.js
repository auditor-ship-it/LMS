/**
 * Single source of truth for the global Google Sheets quota circuit
 * breaker — shared between googleSheets.service.js (which trips it the
 * MOMENT a quota error is first seen, before burning through its own retry
 * attempts) and responseCache.middleware.js (which reads it to short-circuit
 * every other request instantly instead of letting each one independently
 * discover the same quota exhaustion the slow way).
 *
 * Tripping this as early as possible matters: a burst of N concurrent
 * requests that all hit the API around the same moment used to each run
 * their own 5-attempt exponential-backoff retry (up to ~15s and 5 more
 * quota-consuming attempts EACH) before any of them reported failure and
 * set this lock — meaning the burst that exhausted the quota kept hammering
 * it for another 15+ seconds afterward, which is exactly the kind of
 * self-inflicted pile-on that turns a brief spike into a full lockout.
 * Tripping it on the FIRST quota error lets every other in-flight/queued
 * request bail out immediately instead.
 */
import { cacheGet, cachePut } from './memoryCache.js';

/* 90s, down from 300s (2026-12-16). The limit this guards is Google's
   "Read requests per minute per user" - it resets within 60 seconds, so a
   five-minute lockout blocked every Sheets call for ~4 minutes after the
   quota had already recovered. Worse, it was exactly the reconcile cron's
   own period: the cycle's late reads tripped the lock, which then expired
   about a minute AFTER the next cycle began, so that cycle found it locked
   and skipped all of its sheets in 0.3s, and the pattern repeated every
   cycle (observed live: "read 0 / 17" cycle after cycle, with the quota
   itself long recovered). 90s covers one full reset window with margin and
   cannot line up with the 5-minute cron. */
export const LOCKOUT_SECONDS = Number(process.env.SHEETS_QUOTA_LOCKOUT_SECONDS) || 90;
export const GLOBAL_LOCK_KEY = 'httplock:global';

/**
 * BUG FOUND AND FIXED 2026-12-16 - the lock used to renew itself forever.
 *
 * Tripping overwrote the entry unconditionally, pushing the expiry a full
 * LOCKOUT_SECONDS into the future EVERY time it was called. That made the
 * lock self-sustaining, because BEING locked out is itself reported as a
 * quota error:
 *
 *   a real 429 -> trip (5 min)
 *     -> any request that touches Sheets now throws withQuotaRetry's
 *        "already locked out" message WITHOUT ever calling Google
 *     -> errorHandler's isGoogleQuotaError matches that message and
 *        answers 429
 *     -> responseCache sees a 429 body and trips again (+5 min)
 *
 * With ordinary user traffic the window never closed. Every LIVE Sheets
 * read stayed blocked for days - the Sheets->Mongo reconcile job and the
 * Stage 3 Gate-In form refresh included - which is why sheet edits stopped
 * reaching Mongo and gate-ins stopped appearing in the app, and why only a
 * redeploy (which clears this in-memory lock) ever brought them back.
 * Confirmed live 2026-12-16: the process had been up 19h and no sheet read
 * had succeeded in the previous 36 minutes, while the identical read from
 * another machine on the same service account returned in under a second.
 *
 * The lockout is now anchored to the FIRST error: while a lock is live,
 * tripping is a no-op. If the quota really is still exhausted when it
 * expires, the next attempt hits a real 429 and opens a fresh window - so
 * genuine outages are still covered, they just can no longer be extended
 * by the very traffic they are blocking.
 */
export function tripGlobalQuotaLock() {
  const existing = cacheGet(GLOBAL_LOCK_KEY);
  if (existing) return existing;
  const lock = { trippedAt: Date.now(), expiresAt: Date.now() + LOCKOUT_SECONDS * 1000 };
  cachePut(GLOBAL_LOCK_KEY, lock, LOCKOUT_SECONDS);
  return lock;
}

export function getGlobalQuotaLock() {
  return cacheGet(GLOBAL_LOCK_KEY);
}
