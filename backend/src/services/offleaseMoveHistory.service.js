/**
 * STAGE 2 "MOVE TO STAGE" / "SEND BACK" AUDIT TRAIL
 *
 * Append-only, in its own sheet, same pattern as offleaseRemarks.service.js
 * (Off-Lease Remarks) and Stage 9's own movement log: a record accumulates
 * events, nothing is ever overwritten or deleted, so a container's full
 * movement history survives a Send Back even though offlease.service.js
 * clears the live Off-Lease Tracking row's own move-state columns on one —
 * this sheet is the only place that history still exists afterward.
 *
 * Keyed on container + lease ID, like the remarks thread — a container can
 * be off-leased under two leases at once and their histories must not merge.
 */
import { appendRow, insertSheetIfMissing } from './googleSheets.service.js';
import { getSheetDataFromMongo, appendMongoMirrorRow } from './mongoSheetData.service.js';
import { SHEETS } from '../config/sheets.config.js';
import { safeStr } from '../utils/format.js';
import { withSheetLock } from '../utils/sheetMutex.js';
import { cacheGet, cachePut, cacheRemove } from '../utils/memoryCache.js';

const H_SHEET = SHEETS.OFF_LEASE_MOVE_HISTORY;

export const H_HEADERS = [
  'Timestamp', 'Container No', 'Lease ID', 'Client Name', 'Event',
  'Reason', 'Comment / Type', 'Remarks', 'Date', 'From Stage', 'To Stage', 'By'
];

const isMissingSheet = (e) => String(e?.message || '').includes('Unable to parse range');

const pad2 = (n) => String(n).padStart(2, '0');
const dmyTime = (d) => `${safeStr(d)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;

const key = (container, leaseId) =>
  `${safeStr(container).trim().toUpperCase()}::${safeStr(leaseId).trim().toUpperCase()}`;

/* Cached the same way the remarks thread is — one read serves both the
 * "show history in this record's modal" caller and any future index view,
 * dropped on every write so a just-logged event is reflected at once. */
const ROWS_CACHE_KEY = 'offlease:move-history-rows';
const ROWS_TTL_SECONDS = 60;

function invalidate() { cacheRemove(ROWS_CACHE_KEY); }

/* Mongo-mirror-backed — added 2026-09-30 (explicit request: eliminate live
 * Sheets reads causing quota errors). addMoveHistoryEntry patches the mirror
 * instantly via appendMongoMirrorRow, so a just-logged event still shows
 * without waiting for the next reconcile cycle. This function has no
 * edit/delete counterpart (append-only, nothing ever targets a row number
 * derived from it), so unlike offleaseRemarks.service.js there is no
 * "must stay live for row-accuracy" call site to preserve here. */
async function readAll() {
  try {
    const { rows } = await getSheetDataFromMongo(H_SHEET);
    return rows
      .map((r) => ({
        timestamp: safeStr(r[0]),
        containerNo: safeStr(r[1]),
        leaseId: safeStr(r[2]),
        clientName: safeStr(r[3]),
        event: safeStr(r[4]),
        reason: safeStr(r[5]),
        commentType: safeStr(r[6]),
        remarks: safeStr(r[7]),
        date: safeStr(r[8]),
        fromStage: safeStr(r[9]),
        toStage: safeStr(r[10]),
        by: safeStr(r[11])
      }))
      .filter((r) => r.containerNo.trim() !== '');
  } catch (e) {
    if (isMissingSheet(e)) return [];
    throw e;
  }
}

async function readAllCached() {
  const hit = cacheGet(ROWS_CACHE_KEY);
  if (hit) return hit;
  const rows = await readAll();
  cachePut(ROWS_CACHE_KEY, rows, ROWS_TTL_SECONDS);
  return rows;
}

/** The full history for one record, newest first. */
export async function getMoveHistory(containerNo, leaseId) {
  const k = key(containerNo, leaseId);
  return (await readAllCached()).filter((r) => key(r.containerNo, r.leaseId) === k).reverse();
}

/**
 * Appends one event. Called from inside offlease.service.js's
 * saveOffLeaseMoveToStage(Fast)/saveOffLeaseSendBack(Fast), themselves
 * already holding the Off-Lease Tracking sheet lock — this appends to a
 * DIFFERENT sheet, so it takes its own lock rather than reusing that one.
 * Best-effort by design of the caller (never allowed to fail the move
 * itself) — see those functions' own try/catch around this call.
 */
/**
 * The moment an entry is STAMPED with: the one the caller supplies when it
 * knows it (a Date, or an ISO string off the outbox), today's date and time
 * otherwise. Pulled out of addMoveHistoryEntry and exported 2026-12-14 so
 * the rule has one definition and a real test — every send-back path now
 * depends on it (see _logOffLeaseSendBack in offlease.service.js), and a
 * silent fallback to now is exactly the failure that would go unnoticed:
 * the entry still appears, just with the wrong time on it.
 *
 * Anything unusable — null, undefined, an empty string, a malformed date,
 * an Invalid Date — falls back to now rather than throwing. A send-back
 * must never fail because of its own audit trail.
 */
export function _resolveStampAt(at) {
  if (at instanceof Date) return Number.isNaN(at.getTime()) ? new Date() : at;
  if (at === null || at === undefined || at === '') return new Date();
  const d = new Date(at);
  return Number.isNaN(d.getTime()) ? new Date() : d;
}

export async function addMoveHistoryEntry({ containerNo, leaseId, clientName, event, reason, commentType, remarks, date, fromStage, toStage, by, at }) {
  /* `at` — the moment the event ACTUALLY happened, for a caller that
     knows it and is appending later than that. Added 2026-12-11 for the
     Billing Send Back entry, which is written from the outbox replay of
     saveOffLeaseSendBackFromBilling rather than from the request itself:
     during a Sheets quota outage that replay can run hours behind, and
     Stage 1.1's TAT is measured FROM this timestamp, so stamping it at
     append time would quietly report the send-back as having happened
     whenever the queue drained. Every existing caller omits it and keeps
     the old behaviour exactly. */
  const stampAt = _resolveStampAt(at);
  const row = [
    dmyTime(stampAt), safeStr(containerNo).trim().toUpperCase(), safeStr(leaseId).trim(), safeStr(clientName).trim(),
    safeStr(event).trim(), safeStr(reason).trim(), safeStr(commentType).trim(), safeStr(remarks).trim(),
    safeStr(date).trim(), safeStr(fromStage).trim(), safeStr(toStage).trim(), safeStr(by || '').trim()
  ];

  return withSheetLock(H_SHEET, async () => {
    /* Append first, create only on failure — same reasoning as the remarks
       thread: creating eagerly costs a full spreadsheets.get per save. */
    try {
      await appendRow(H_SHEET, row);
    } catch (e) {
      if (!isMissingSheet(e)) throw e;
      await insertSheetIfMissing(H_SHEET, H_HEADERS);
      await appendRow(H_SHEET, row);
    }
    await appendMongoMirrorRow(H_SHEET, row);
    invalidate();
  });
}
