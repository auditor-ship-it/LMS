import { google } from 'googleapis';
import { Readable } from 'stream';
import { getDriveAuthClient, withQuotaRetry } from './googleSheets.service.js';
import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';

let _driveClient = null;
function getDriveClient() {
  if (!_driveClient) {
    _driveClient = google.drive({ version: 'v3', auth: getDriveAuthClient() });
  }
  return _driveClient;
}

/** Same quota-error shape check as errorHandler.js / memoryCache.js —
 *  duplicated here to keep this service independent of the middlewares layer.
 *  BUG FOUND AND FIXED 2026-12-03 ("this issue I am facing again and again",
 *  live on Lease Expiry's bulk "Update Agreement" form): missing the
 *  "already locked out" match errorHandler.js's own isGoogleQuotaError
 *  already has — withQuotaRetry throws THAT exact message (not a real 429,
 *  no "quota exceeded" text) the instant the in-process circuit breaker is
 *  already tripped by some OTHER concurrent call, which is the common case
 *  during a burst. Without this, that specific error fell through the
 *  catch below to `throw e` instead of returning null, so the one upload
 *  call in this whole flow that was supposed to let the form submit
 *  anyway without the file instead failed the entire Submit and surfaced
 *  the raw quota error straight to the user. */
function isQuotaError(err) {
  const status = err?.code || err?.response?.status;
  const message = String(err?.message || err?.response?.data?.error?.message || '');
  return status === 429 || /quota exceeded/i.test(message) || /already locked out/i.test(message);
}

/**
 * Port of uploadToDrive(base64Data, mimeType, fileName) (LMS.js) — uploads to
 * the "Lease Attachments" equivalent folder (GOOGLE_DRIVE_FOLDER_ID) and
 * returns a shareable URL, same shape as the original's folder.createFile(blob).getUrl().
 *
 * NEVER throws a quota error to the caller: if the Sheets/Drive quota is
 * exhausted, the upload is skipped (returns null) and the form still submits
 * with a blank URL. This is the universal "user must never see a Sheets
 * rate-limit error" guarantee — the file data is already captured in the
 * form payload, and a blank URL is far better than a failed submission.
 * A missing GOOGLE_DRIVE_FOLDER_ID (configuration error) still throws,
 * since that's an admin fix, not a transient quota issue.
 */
export async function uploadToDrive(base64Data, mimeType, fileName) {
  if (!env.googleDriveFolderId) {
    throw new Error('GOOGLE_DRIVE_FOLDER_ID is not configured — share a Drive folder with the service account and set it in backend/.env. See README.md.');
  }
  const drive = getDriveClient();
  const buffer = Buffer.from(base64Data, 'base64');

  let res;
  try {
    /* Reuses withQuotaRetry for retry/backoff + global lock protection.
       On a quota error after all retries are exhausted, we deliberately
       return null instead of throwing — the caller's form submission must
       never fail because Drive/Sheets is temporarily rate-limited. */
    res = await withQuotaRetry(`uploadToDrive(${fileName})`, () => drive.files.create({
      requestBody: {
        name: fileName,
        parents: [env.googleDriveFolderId]
      },
      media: {
        mimeType,
        body: Readable.from(buffer)
      },
      fields: 'id, webViewLink, webContentLink',
      // Required for the target folder to be treated as living inside a Shared
      // Drive — without this, Drive API v3 tries to count the upload against
      // the service account's own personal storage, which is always 0 ("Service
      // Accounts do not have storage quota"). Still requires GOOGLE_DRIVE_FOLDER_ID
      // to actually be a folder inside a real Shared Drive (see error handling below).
      supportsAllDrives: true
    }));
  } catch (e) {
    if (isQuotaError(e)) {
      logger.error(`[DRIVE] Upload quota hit for '${fileName}', returning null — form will submit without this file: ${e?.message || e}`);
      return null;
    }
    throw e;
  }

  return res.data.webViewLink;
}

export async function deleteFromDrive(fileId) {
  const drive = getDriveClient();
  try {
    await drive.files.delete({ fileId, supportsAllDrives: true });
  } catch (e) {
    // Mirrors original's best-effort cleanup-on-failure semantics.
  }
}

export function extractFileId(url) {
  if (!url) return null;
  const m = String(url).match(/[-\w]{25,}/);
  return m ? m[0] : null;
}

/** Raw bytes of a Drive file, for embedding as an inline (cid) email
 *  attachment rather than a clickable link — see
 *  offlease.service.js's _sendOffLeaseInspectionEmail. Returns null on any
 *  failure (wrong permissions, deleted file, etc.) rather than throwing: a
 *  photo that can't be fetched should fall back to a link, not break the
 *  whole notification. */
export async function downloadFromDrive(fileId) {
  if (!fileId) return null;
  try {
    const drive = getDriveClient();
    const res = await drive.files.get(
      { fileId, alt: 'media', supportsAllDrives: true },
      { responseType: 'arraybuffer' }
    );
    return Buffer.from(res.data);
  } catch (e) {
    return null;
  }
}
