/**
 * STAGE 3 (GATE IN) PENDING — PUBLISHED TAB
 *
 * Explicit request 2026-12-08 ("pls create one import range offlease stage 3
 * pending data show" -> "jo live stage mai woh condition deo and heder bhi"):
 * a Google Sheets view of the Stage 3 pending queue that can be pulled into
 * any other workbook with a one-line IMPORTRANGE, carrying the SAME rows and
 * the SAME headers the live Stage 3 page shows.
 *
 * WHY A PUBLISHED TAB AND NOT AN IMPORTRANGE FORMULA
 * The obvious answer — a QUERY/FILTER over IMPORTRANGE of Off-Lease Tracking
 * — cannot work, and this was measured, not assumed (2026-12-08, live data):
 *
 *   sheet-only predicate (Stage 1 Completed + Intimation Approved +
 *     Gate In status blank + not already "Inward (Gate-In)" on the depot
 *     form + not jumped past via Move To Stage) ......................  77 rows
 *   + the best formula-shaped approximation of the FMS delivery gate ..  52 rows
 *   what the live Stage 3 page actually shows .........................   3 rows
 *
 * The gap is the delivery gate. Stage 3's real release signal is NOT in this
 * workbook at all: Transportation's own status column (99) is never written
 * (see OL_STAGE_INFO[6] and getOffLeaseData's "unfillable Stage 2 status
 * column" comment), so a row enters Stage 3 only via `delivered` —
 * getDeliveredKeysWithClient's three-tab join in the EXTERNAL FMS workbook:
 * the container must appear in STAGE-8 AND STAGE-9 (both filtered to
 * Movement Type = Offlease, and either cell may list several containers at
 * once), one of that row's three candidate DO numbers must turn up somewhere
 * in a STAGE-10 row (STAGE-10 has no container column and no reliable DO
 * column, so matchByDo scans the whole row), and finally the FMS client name
 * must match the Off-Lease row's client through `clientMatches` — substring
 * either way, else Levenshtein <= 2. A spreadsheet formula cannot express
 * that last step at all, and the measurements above show what dropping it
 * costs: a 52-row list presented as a 3-row queue.
 *
 * So the queue is computed HERE, by the one function the page itself calls
 * (getOffLeaseData), and written out. The tab is a rendering of the live
 * answer, never a second implementation of it — if the page's rules change,
 * this follows automatically with no edit here.
 *
 * FAILS CLOSED, DELIBERATELY. Both of the signals this queue depends on are
 * caches that can be cold or briefly unavailable, and in both cases the
 * queue still COMPUTES — it just computes the wrong answer, silently:
 *   - no deliveredKeys  -> nothing is released into Stage 3 -> 0 rows
 *   - no gateFormIndex  -> nobody looks gated in            -> way too many rows
 * Either one would overwrite a correct shared view with a confident lie, so
 * each is checked first and the publish is skipped instead, leaving the
 * previous contents in place. A tab that is five minutes stale is recoverable;
 * a tab that reads "0 pending" because an unrelated cache was cold is not.
 */
import { getOffLeaseData, OL_STAGE3_INTERNAL } from './offlease.service.js';
import { getDeliveredKeysWithClient } from './stage8.service.js';
import { getGateFormIndexSync } from './stage3Form.service.js';
import { insertSheetIfMissing, updateRange, getRange, colLetter } from './googleSheets.service.js';
import { getCollection } from './mongo.service.js';
import { enqueueSheetReplay } from './outbox.service.js';
import { dmyTime } from '../utils/format.js';
import { logger } from '../utils/logger.js';

/** Lives in the main workbook (SHEETS.OFF_LEASE_TRACKING's own spreadsheet)
 *  so one IMPORTRANGE authorisation covers it alongside everything else the
 *  business already pulls from there. */
export const STAGE3_PENDING_TAB = 'Stage 3 Pending (Live)';

/* The refresh stamp sits in K1/L1 — two clear columns to the right of the
   nine data columns (A..I), so the obvious import range stays A:I and never
   drags a timestamp into the data. J is left empty as the gap. */
const STAMP_RANGE = 'K1:L1';

/** How far down to look when working out how many rows the previous publish
 *  left behind, so a shrinking queue gets its stale tail blanked rather than
 *  left on screen as phantom pending rows. */
const MAX_SCAN_ROWS = 5000;

export async function publishStage3PendingTab() {
  /* Same two signals getOffLeaseDashboardData gathers before calling
     getOffLeaseData — see this file's header for why each is a hard
     precondition here rather than a best-effort enrichment. */
  let deliveredKeys;
  try {
    deliveredKeys = await getDeliveredKeysWithClient();
  } catch (e) {
    logger.warn(`[STAGE3-TAB] skipped — STAGE-8/9/10 delivery keys unavailable (${e.message})`);
    return { published: false, reason: 'delivered-keys-unavailable' };
  }
  if (!deliveredKeys?.size) {
    logger.warn('[STAGE3-TAB] skipped — delivery keys empty; publishing now would blank a correct queue');
    return { published: false, reason: 'delivered-keys-empty' };
  }

  const gateFormIndex = getGateFormIndexSync();
  if (!gateFormIndex?.size) {
    logger.warn('[STAGE3-TAB] skipped — Gate-In form cache cold; publishing now would list already-gated-in containers');
    return { published: false, reason: 'gate-form-cache-cold' };
  }

  /* No user: _offLeaseAccessGate returns null for an unscoped caller, so the
     published tab is the FULL queue, not one salesperson's slice of it. That
     is the point — this tab is a shared operational view. */
  const { headers, data } = await getOffLeaseData(OL_STAGE3_INTERNAL, { deliveredKeys, gateFormIndex });
  const rows = data.map((d) => d.row);
  const stamp = dmyTime(new Date());

  /* MONGO FIRST, THEN SHEET — explicit instruction 2026-12-08 ("pls chcek
     first mango then sheet pls solve this"), the same ordering
     poAgreementHistory.service.js was rebuilt to use after a slow live
     Sheets call blocked a whole save (see its header). The snapshot lands
     in Mongo immediately; the Sheets write goes through the outbox, so a
     Sheets outage or quota hit delays the published tab instead of losing
     the run, and the outbox worker retries it on its own.
     Idempotent by design: this is a full-grid REPLACE keyed to one
     document, not an append, so a retry — or two runs overlapping — writes
     the same grid rather than duplicating rows. */
  await getCollection(STAGE3_PENDING_TAB).updateOne(
    { key: 'snapshot' },
    { $set: { key: 'snapshot', headers, rows, rowCount: rows.length, updatedAt: new Date(), stamp } },
    { upsert: true }
  );

  await enqueueSheetReplay('offleaseStage3Tab.writeStage3PendingTab', [{ headers, rows, stamp }], { actor: 'system' });

  logger.info(`[STAGE3-TAB] ${rows.length} pending Gate-In row(s) stored in Mongo; Sheets write queued for '${STAGE3_PENDING_TAB}'`);
  return { published: true, rows: rows.length };
}

/**
 * OUTBOX REPLAY TARGET — the live-Sheets half of the publish above, and the
 * ONLY place this tab is written. Never touches Mongo, so the two halves
 * can never disagree or double up; registered in jobs/outboxRegistry.js.
 *
 * Takes the already-computed grid rather than recomputing it: a retry must
 * publish the queue as it was when the run succeeded in Mongo, not a fresh
 * one, so Mongo and the tab describe the same moment.
 */
export async function writeStage3PendingTab({ headers, rows, stamp }) {
  await insertSheetIfMissing(STAGE3_PENDING_TAB, headers);

  /* Pad with blank rows down to whatever the last publish wrote, so a queue
     that shrank from 9 rows to 3 does not leave 6 stale containers sitting
     below the real ones. */
  let prevRows = 0;
  try {
    prevRows = (await getRange(STAGE3_PENDING_TAB, `A1:A${MAX_SCAN_ROWS}`)).length;
  } catch (e) {
    prevRows = 0;
  }

  const body = [headers, ...rows];
  const blank = new Array(headers.length).fill('');
  while (body.length < prevRows) body.push([...blank]);

  const lastCol = colLetter(headers.length - 1);
  await updateRange(STAGE3_PENDING_TAB, `A1:${lastCol}${body.length}`, body);
  await updateRange(STAGE3_PENDING_TAB, STAMP_RANGE, [['Updated', stamp || dmyTime(new Date())]]);

  logger.info(`[STAGE3-TAB] wrote ${rows.length} pending Gate-In row(s) to '${STAGE3_PENDING_TAB}'`);
  return 'OK';
}
