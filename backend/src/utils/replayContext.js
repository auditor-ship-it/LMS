/**
 * Marks the call stack as "this is an outbox replay, not a fresh user
 * request" — set by jobs/outboxWorker.js around every replayed write, read
 * by permission guards that must not run a SECOND time on a replay.
 *
 * BUG FOUND AND FIXED 2026-12-07 (confirmed live on the Sync Status page:
 * `offlease.saveOffLeaseStage` MOFU6834090 and
 * `offlease.saveOffLeaseApprovalAction` TRIU6616871, both stuck at
 * "ACCESS_DENIED: You do not have permission to perform this action", so
 * neither record's data ever reached the live Google Sheet):
 *
 * Every Mongo-first write authorizes the user ONCE, up front, in its Fast
 * path (e.g. saveOffLeaseStageFast's own checkActionPermission) and only
 * then commits to Mongo and queues the Sheets replay. The replay target is
 * the ORIGINAL live-Sheets function (see outbox.service.js's header comment
 * on why that is deliberate) — which starts with that same permission check.
 * So the check ran twice, seconds apart, against whatever the permission
 * table said at each moment. Anything that changes in between — an admin
 * editing the Roles & Access grid, or just the roles cache (ROLES_CACHE_TTL)
 * expiring and reloading between the two calls — makes the SECOND check fail
 * and permanently blocks a write that was already authorized and already
 * committed. The user sees their action succeed in the app (Mongo is
 * correct) while the sheet silently never catches up.
 *
 * Re-authorizing a replay was never the intent and never added safety: an
 * outbox entry can only be created by a code path that already authorized
 * the caller, and the data is already live in Mongo by then — the replay is
 * purely "copy what already happened into Sheets". The guard stays fully
 * active for every ordinary (interactive) call, including the direct
 * DATA_SOURCE=central path where these same functions ARE the user's write.
 *
 * Same AsyncLocalStorage shape centralSheets.service.js's googleBypass
 * already uses for its own ambient "this call is special" flag.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const replayStore = new AsyncLocalStorage();

/** Runs `fn` with the replay flag set for its whole async call tree. */
export const runAsOutboxReplay = (fn) => replayStore.run(true, fn);

/** True only inside a runAsOutboxReplay call tree. */
export const isOutboxReplay = () => replayStore.getStore() === true;
