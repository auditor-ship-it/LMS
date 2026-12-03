/**
 * Drains _pending_uploads (see pendingUpload.service.js) — retries file
 * uploads that failed to reach Google Drive only because the shared
 * Sheets/Drive quota was briefly exhausted. Separate interval/collection
 * from the outbox worker (outboxWorker.js): that one replays SHEETS writes
 * (small JSON payloads, cheap, needs to run often); this one re-uploads
 * actual file bytes to Drive (heavier, less urgent), so it polls slower.
 */
import { processPendingUploads } from '../services/pendingUpload.service.js';
import { logger } from '../utils/logger.js';

const POLL_MS = 45000; // 45s

let intervalHandle = null;

export function startPendingUploadWorker() {
  if (intervalHandle) return;
  intervalHandle = setInterval(() => {
    processPendingUploads().catch((e) => logger.error('[PENDING-UPLOAD ERROR] unhandled tick error:', e));
  }, POLL_MS);
  logger.info(`[PENDING-UPLOAD] worker started (poll every ${POLL_MS}ms)`);
}

export function stopPendingUploadWorker() {
  if (intervalHandle) { clearInterval(intervalHandle); intervalHandle = null; }
}
