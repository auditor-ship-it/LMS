import { apiClient } from '../shared/auth/index.js';

/**
 * POST /api/uploads — generic base64 -> Google Drive URL uploader. Same real
 * backend endpoint the main app's stage forms use for photo/document fields.
 *
 * `attach`/`field`/`rowNum` (all optional) — explicit request 2026-12-03:
 * lets the backend patch the real file URL back into this exact row once a
 * quota-delayed upload eventually succeeds in the background, instead of
 * the file being silently lost (see upload.controller.js's own
 * ATTACH_TARGETS doc comment for the full reasoning). Omit all three for
 * the old best-effort-only behavior, unchanged for every other caller.
 */
/* `containerNos` — for an upload whose row does not exist yet, so it
   cannot be addressed by rowNum (the Off-Lease Container modal's Email
   Confirmation). See upload.controller.js's offleaseEmailConfirmation
   target for how the row is resolved later. */
export const uploadFileToDrive = ({ base64Data, mimeType, fileName, attach, field, rowNum, rowNums, containerNo, containerNos }) =>
  apiClient.post('/uploads', { base64Data, mimeType, fileName, attach, field, rowNum, rowNums, containerNo, containerNos }).then((r) => r.data.url);
