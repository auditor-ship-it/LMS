import { env } from './config/env.js';
import { createApp } from './app.js';
import { registerCronJobs, registerSheetsSync, registerMirrorCacheWarmers, registerWhatsappReportScheduler } from './jobs/index.js';
import { startOutboxWorker } from './jobs/outboxWorker.js';
import { startPendingUploadWorker } from './jobs/pendingUploadWorker.js';
import { startSheetsWriteBehind } from './jobs/sheetsWriteBehind.job.js';
import { warmFmsCache } from './services/stage8.service.js';
import { refreshStage3FormCache } from './services/stage3Form.service.js';
import { connectMongo } from './config/db.js';
import { loadRuntimeSecretsFromMongo } from './config/runtimeSecrets.js';
import { isCentral, initCentral } from './services/centralSheets.service.js';
import { logger } from './utils/logger.js';

logger.info('[SERVER] Starting Lease Management backend...');

/**
 * Node terminates the whole process on an unhandled promise rejection by
 * default (since Node 15) — one Google Sheets quota error (or any other
 * error) thrown from code that isn't awaited inside a request's try/catch
 * would otherwise take the entire server down for every user until someone
 * manually restarts it. Log and keep serving instead.
 */
// TEMP DEBUG 2026-11-12 — file mirror of these two handlers while root-causing
// the WhatsApp "Send now" Network Error report; remove alongside the other
// whatsapp-send-debug.log writes once that's fixed.
async function debugLogToFile(label, val) {
  try {
    const fs = await import('node:fs');
    fs.appendFileSync('C:/Users/crpll/LMS/backend/whatsapp-send-debug.log',
      `${new Date().toISOString()} [${label}] ${val?.stack || val}\n`);
  } catch {}
}
process.on('unhandledRejection', (reason) => {
  logger.error('[ERROR] Unhandled rejection:', reason);
  void debugLogToFile('unhandledRejection', reason);
});
process.on('uncaughtException', (err) => {
  logger.error('[ERROR] Uncaught exception:', err);
  void debugLogToFile('uncaughtException', err);
});

// Same Mongo database/connection string as the other two apps (shared by
// design — see the split-into-three-apps plan) — connect before serving,
// since routes call getCollection() synchronously off the shared connection.
await connectMongo();
// See runtimeSecrets.js's own doc comment — fills in optional secrets (like
// REFUND_REVIEW_SECRET) from Mongo when the server's own .env doesn't have
// them, so a feature doesn't stay disabled purely for lack of server access.
await loadRuntimeSecretsFromMongo();
// DATA_SOURCE=central: sheet data comes from the central PostgreSQL `lease` schema (fails fast if unreachable).
await initCentral();

const app = createApp();

app.listen(env.port, env.host, () => {
  logger.info(`[SERVER] Lease Management API running on ${env.host}:${env.port} (${env.nodeEnv})`);
  // This backend owns its own cron + Sheets<->Mongo sync (see jobs/index.js)
  // — scoped to only the jobs Lease Management's domain needs, independent
  // of the other two apps' backends. See splendid-rolling-candy.md Phase 1c.
  if (env.enableCron) {
    registerCronJobs();
    logger.info('[SERVER] Cron jobs ENABLED (ENABLE_CRON=true)');
  } else {
    logger.info('[SERVER] Cron jobs disabled (set ENABLE_CRON=true in .env to enable the automation triggers)');
  }

  if (env.enableSheetsSync) {
    registerSheetsSync();
    logger.info('[SYNC] Background sync service started');
  } else {
    logger.info('[SERVER] Sheets<->Mongo sync disabled (set ENABLE_SHEETS_SYNC=true in .env to enable it)');
  }

  /* Deliberately NOT behind either flag — see registerMirrorCacheWarmers
     in jobs/index.js. These read the Mongo mirrors and never call Google,
     so an instance with the sync flag off (localhost) still needs them:
     without this it serves its own boot-time snapshot for ever, which is
     exactly why gate-ins went stale there. */
  registerMirrorCacheWarmers();

  /* BUG FOUND AND FIXED 2026-10-19 (Off-Lease Record page stuck on
     "Loading stage data..."): these only ran on their crons (every 5 min,
     offsets :03/:04) — so for up to ~5 minutes after a fresh
     deploy/restart, the FIRST request touching STAGE-8/9/10 paid the full
     ~17-22s cold read, and (since 2026-12-16) gate-in state was simply
     unknown. Fire-and-forget so they start warming immediately instead of
     waiting for the next tick; never blocks startup or a request, and any
     failure is just logged, because the cron keeps retrying. */
  warmFmsCache().catch((e) => logger.error('[CACHE] warmFmsCache (boot warm-up) failed:', e?.message || e));
  refreshStage3FormCache().catch((e) => logger.error('[CACHE] refreshStage3FormCache (boot warm-up) failed:', e?.message || e));

  // Daily WhatsApp Report scheduler — own independent gate (env.enableWhatsappReport,
  // default OFF). See jobs/index.js's registerWhatsappReportScheduler doc comment.
  if (env.enableWhatsappReport) {
    registerWhatsappReportScheduler();
    logger.info('[SERVER] Daily WhatsApp Report scheduler ENABLED (ENABLE_WHATSAPP_REPORT=true)');
  } else {
    logger.info('[SERVER] Daily WhatsApp Report scheduler disabled (set ENABLE_WHATSAPP_REPORT=true in .env to enable automatic sends)');
  }

  // Mongo-first writes (2026-08-26): drains _sync_outbox, replaying each
  // fast-path write against the real Google Sheet in the background. Runs
  // independent of ENABLE_CRON/ENABLE_SHEETS_SYNC — this is the write half
  // of the app's own data path, not a periodic housekeeping job.
  if (isCentral()) {
    logger.info('[CENTRAL] outbox worker NOT started — central mode writes directly to the central tables; Google Sheets are only written by the write-behind mirror when CENTRAL_SHEETS_MIRROR=on');
    startSheetsWriteBehind();
  } else {
    startOutboxWorker();
  }

  // File uploads to Google Drive share the same quota as Sheets regardless
  // of DATA_SOURCE — started unconditionally (explicit request 2026-12-03,
  // see pendingUpload.service.js's own header comment).
  startPendingUploadWorker();
});
