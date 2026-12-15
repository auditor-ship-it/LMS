import { uploadFileToDrive } from '../api/upload.api.js';
import { resolveUploadResult } from '../utils/uploadResult.js';

/**
 * EVERY file upload in this app goes through here — the stage forms, the
 * renewal forms, the refund forms, the Off-Lease modal, Add Period. That
 * makes it the one place that can guarantee a file is never lost quietly,
 * which is what was asked for on 2026-12-15 ("aese problem koi bhi form
 * mai na aaye") after the same silent loss turned up on a third form.
 *
 * THE FAILURE THIS PREVENTS. When Drive's shared quota is exhausted,
 * uploadToDrive returns null instead of throwing — deliberate, so the user
 * is not shown an error for something the server can finish by itself
 * (2026-12-03). The server queues the file and answers with no URL. Callers
 * read that as "no file chosen" and saved an empty cell, and if the queued
 * entry had no attach target the recovered URL was then orphaned forever.
 * Three forms were confirmed hit this way and 33 uploads were left orphaned.
 *
 * THE RULE. A missing URL is only acceptable when the server confirms it can
 * put the file where it belongs on its own (`recoverable`). Otherwise this
 * throws, so the form shows its normal upload error and the person can retry
 * — instead of a save that looks successful and silently has no file. Every
 * caller already wraps this in try/catch for a genuine network failure, so
 * each reports it in its own existing way; none of them needed changing.
 *
 * `attach`/`field`/`rowNum` — see upload.api.js's own doc comment.
 */
export async function uploadStageFile(payload, attachTo) {
  return resolveUploadResult(await uploadFileToDrive({ ...payload, ...(attachTo || {}) }));
}
