/**
 * The one rule that stops a chosen file being lost quietly, in any form.
 *
 * Lives in utils/, with no imports of its own, so it can be unit-tested
 * without dragging in the API client and the React auth context (the same
 * reason offLeaseTrackArgs.test.js resorts to reading source text). Its one
 * caller is services/upload.service.js's uploadStageFile, which every file
 * upload in this app goes through.
 *
 * BACKGROUND. When Drive's shared quota is exhausted, uploadToDrive returns
 * null instead of throwing — deliberate, so nobody is shown an error for
 * something the server can finish on its own (2026-12-03). The server
 * queues the file for background retry and answers with no URL.
 *
 * That answer has two very different meanings, and telling them apart is
 * the whole job here:
 *   recoverable  — the queued entry carries an attach target, so the real
 *                  URL will be written into the right cell by itself.
 *                  Stay silent; this is the intended behaviour.
 *   NOT recoverable — the entry has no target. The retry will succeed into
 *                  nothing and the file is orphaned in Drive forever.
 *                  Returning '' here is what made three separate forms save
 *                  a blank over a file the user had chosen (Off-Lease modal
 *                  2026-12-11; Add Period 2026-12-15, twice), with 33
 *                  uploads orphaned before it was traced. Throw instead, so
 *                  the form shows its normal upload error and the person
 *                  can retry.
 */
export function resolveUploadResult(res) {
  // A plain string means an older server build that predates
  // { url, deferred, recoverable } — treat it exactly as before, so a
  // non-atomic deploy doesn't fail every upload during the changeover.
  if (typeof res === 'string') return res;
  const url = res?.url || '';
  if (!url && !res?.recoverable) {
    throw new Error('The file could not be uploaded just now and would not have been saved. Please try again in a moment.');
  }
  return url;
}
