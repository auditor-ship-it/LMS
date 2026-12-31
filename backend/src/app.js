import express from 'express';
import cors from 'cors';
import { notFoundHandler, errorHandler } from './middlewares/errorHandler.js';
import { responseCache } from './middlewares/responseCache.middleware.js';
import { requestLogger } from './middlewares/requestLogger.middleware.js';
import { optionalAuth } from './middlewares/auth.middleware.js';

import authRoutes from './routes/auth.routes.js';
import rolesRoutes from './routes/roles.routes.js';
import uploadRoutes from './routes/upload.routes.js';
import verifyRoutes from './routes/verify.routes.js';
import approveRoutes from './routes/approve.routes.js';
import expiryRoutes from './routes/expiry.routes.js';
import offLeaseRoutes from './routes/offlease.routes.js';
import newLeaseRoutes from './routes/newLease.routes.js';
import tasksRoutes from './routes/tasks.routes.js';
import dashboardRoutes from './routes/dashboard.routes.js';
import monthlyReportRoutes from './routes/monthlyReportPage.routes.js';
import apiKeysRoutes from './routes/apiKeys.routes.js';
import syncStatusRoutes from './routes/syncStatus.routes.js';
import publicRoutes from './routes/public.routes.js';
import ssoRoutes from './routes/sso.routes.js';
import refundsRoutes from './routes/refunds.routes.js';
import refundReviewRoutes from './routes/refundReview.routes.js';
import inspectionApprovalReviewRoutes from './routes/inspectionApprovalReview.routes.js';
import finalConfirmationInvoiceLinkRoutes from './routes/finalConfirmationInvoiceLink.routes.js';
import renewalReminderLinkRoutes from './routes/renewalReminderLink.routes.js';
import whatsappReportRoutes from './routes/whatsappReport.routes.js';
import { getGlobalQuotaLock } from './utils/quotaLock.js';
import { getLastCycleInfo } from './jobs/sheetsReconcile.job.js';
import { getOutboxBacklog } from './jobs/outboxWorker.js';

/**
 * Lease Management's own, standalone backend — a narrower copy of the
 * original shared backend/src/app.js carrying only the route modules
 * lease-management's frontend actually calls (auth, roles, uploads, verify,
 * approve, expiry, offlease, tasks, plus the Deployed Summary slice of
 * dashboard). No Collections/Receivables/report-suite/dispute/etc. routes
 * here — see the split-into-three-apps plan.
 */
export function createApp() {
  const app = express();

  // Express's built-in ETag/conditional-GET is a SECOND, independent cache
  // layer sitting on top of responseCache.middleware.js's own explicit,
  // bust-on-write cache — and the two disagree. Express computes an ETag
  // from response content alone, with no idea a write just happened; a
  // browser that already holds an ETag from an earlier fetch of the same
  // URL sends it back as If-None-Match, and Express answers 304 (reusing
  // the browser's stale copy) EVEN WHEN our own middleware just served
  // freshly-written data with res.status(200) — Express silently downgrades
  // that to 304 underneath us. Confirmed 2026-08-21: a second Renew action
  // fired seconds after a first got exactly this — real fresh data computed
  // server-side, then discarded in favor of the browser's pre-write cached
  // body. responseCache.middleware.js is the single intended source of
  // freshness truth here; Express's passive layer only ever fights it.
  app.set('etag', false);

  app.use(cors());
  app.use(express.json({ limit: '25mb' })); // generous limit: base64 file uploads pass through JSON bodies

  // First in the chain — establishes the per-request logging context every
  // downstream Mongo/Sheets access reports into (see requestContext.js).
  app.use(requestLogger);

  /* Unauthenticated on purpose, and deliberately says WHICH build is running.
     A deploy that ships the frontend but leaves the old Node process up is
     invisible from outside: the UI is new, the API is old, and the only
     symptoms are wrong numbers and 404s on routes that plainly exist in the
     repo. Diagnosing that took a full investigation; `curl /api/health` should
     answer it in one line.

     Commit comes from the environment (set it in the deploy script, e.g.
     GIT_COMMIT=$(git rev-parse --short HEAD)) — not shelled out to git here,
     which would be a process spawn per request and wrong anyway if the
     checkout moves on without a restart. `startedAt` needs no configuration
     and is the decisive one: a process older than your last deploy did not
     pick it up. */
  const STARTED_AT = new Date().toISOString();
  app.get('/api/health', async (req, res) => res.json({
    ok: true,
    service: 'lease-management-backend',
    commit: process.env.GIT_COMMIT || 'unset',
    startedAt: STARTED_AT,
    uptimeSeconds: Math.round(process.uptime()),
    /* Both of the fields below exist because Sheets->Mongo can stop dead
       with nothing else about the process looking wrong at all: it answers
       requests normally, serves the (now frozen) Mongo mirrors, and reports
       a long healthy uptime, while not a single live sheet read has
       succeeded for hours. That is exactly what happened for days in
       December 2026 - see quotaLock.js. sheetsQuotaLock.active true for
       longer than its own 5-minute window, or lastSyncCycle.sheetsRead 0
       with sheetsDue above 0, is the whole diagnosis in one request. */
    sheetsQuotaLock: (() => {
      const lock = getGlobalQuotaLock();
      return lock
        ? { active: true, expiresAt: new Date(lock.expiresAt).toISOString() }
        : { active: false };
    })(),
    lastSyncCycle: getLastCycleInfo(),
    /* Mongo -> Sheets: what is still owed, and how long the oldest has waited
       against the 30-minute delivery target. overSla above 0 means a write the
       user made is late reaching the sheet. */
    outbox: await getOutboxBacklog()
  }));

  // Resolves req.user (if a valid session token is present) for every
  // request. responseCache below no longer gates on req.user or the request
  // path — see its own header comment — it just watches every JSON response
  // for a quota error it should record. Each route's own requireAuth still
  // rejects genuinely unauthenticated requests.
  app.use(optionalAuth);
  app.use(responseCache);

  app.use('/api/auth', authRoutes);
  app.use('/api/roles', rolesRoutes);
  app.use('/api/uploads', uploadRoutes);
  app.use('/api/verify', verifyRoutes);
  app.use('/api/approve', approveRoutes);
  app.use('/api/expiry', expiryRoutes);
  app.use('/api/offlease', offLeaseRoutes);
  app.use('/api/new-lease', newLeaseRoutes);
  app.use('/api/tasks', tasksRoutes);
  app.use('/api/dashboard', dashboardRoutes);
  app.use('/api/monthly-report', monthlyReportRoutes);
  app.use('/api/api-keys', apiKeysRoutes);
  app.use('/api/sync-status', syncStatusRoutes);
  app.use('/api/refunds', refundsRoutes);
  // No-login, signed-link review (see refundReview.routes.js's own comment) —
  // same "must stay reachable with no session" posture as /api/sso below.
  app.use('/api/refund-review', refundReviewRoutes);
  // No-login, signed-link Stage 4A (Inspection Approval) review — same
  // posture as /api/refund-review above. See inspectionApprovalReview.routes.js.
  app.use('/api/inspection-approval-review', inspectionApprovalReviewRoutes);
  // No-login, signed-link Stage 4.5 Accounts invoice page (PI / Tax upload) — same posture.
  app.use('/api/final-confirmation-invoice', finalConfirmationInvoiceLinkRoutes);
  // No-login, signed-link renewal reminder action (Renew/Off-Lease) — same
  // posture as /api/refund-review above. See renewalReminderLink.routes.js.
  app.use('/api/renewal-reminder-link', renewalReminderLinkRoutes);
  // Daily WhatsApp Report admin API (QR link, settings, preview, send now) —
  // admin-only via requirePermission('whatsappReportAdmin') inside the
  // router itself, same pattern as dashboardRoutes. See routes/whatsappReport.routes.js.
  app.use('/api/whatsapp-report', whatsappReportRoutes);
  // Public, read-only, key-gated — no LMS session/login involved. See
  // publicApiAuth.middleware.js + routes/public.routes.js for the auth model.
  app.use('/api/public/v1', publicRoutes);
  // Sales OS -> Lease Management SSO renewal handoff. /sales-os/session is
  // deliberately reachable with no prior session (see sso.routes.js) — this
  // router must stay ahead of nothing else and behind nothing that would
  // 401 it first.
  app.use('/api/sso', ssoRoutes);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
