/**
 * Off-Lease TAT (Turnaround Time) Tracking — explicit spec 2026-11-04
 * ("Offlease New TAT Tracking System"), covering all 11 stages (1, 1A, 2, 3,
 * 4, 5, 6, 6A, 6B, 6C, 7) with Entry/Planned/Actual/Delay per stage.
 *
 * This is a NEW, dedicated engine — intentionally NOT a replacement of the
 * two existing, narrower ones already in this codebase:
 *   - offleaseSla.service.js's applySla()/SLA_MS — generic "previous stage's
 *     own status column" walk, feeds the Container History tab's SLA column.
 *     Different (smaller, stale) budgets, no Stage 6/6A/6B/6C coverage.
 *   - offlease.service.js's attachStageTat/_attachTransportGateInTat — feeds
 *     the per-stage pending-queue pages (StagePageBase.jsx). Same
 *     Stage-8/9/10-for-Transportation and Stage-10-for-Gate-In sourcing this
 *     file reuses, but scoped to one stage's queue at a time, not a whole
 *     record's 11-stage history, and again no Stage 6/6A/6B/6C coverage.
 * Both stay exactly as they are; this file is additive.
 *
 * CHAINING RULE (explicit spec, Hindi follow-up 2026-11-04 — "Previous stage
 * ka actual completion time hi next stage ka entry time hona chahiye"): a
 * stage's Entry time is the PREVIOUS stage's own Actual completion time,
 * walked in display order 1 -> 1A -> 2 -> 3 -> 4 -> 5 -> 6 -> 6A -> 6B -> 6C
 * -> 7 — with ONE deliberate exception, confirmed directly against a live
 * screenshot the same day ("Tarnsportion stage 10 fetch the Vehicle Reached
 * at Site Date... this date and gate in timestamp and calculate the dely"):
 * Stage 3 (Gate In)'s entry is STAGE-10's own "vehicle reached at site"
 * timestamp, NOT Stage 2 (Transportation)'s actual completion — this matches
 * _attachTransportGateInTat's own, already-debugged reasoning (see its doc
 * comment: Transportation and Gate In must never both read "running"
 * simultaneously, and Gate In needs a real signal of its own rather than
 * borrowed time).
 */
import { getSheetDataFromMongo } from './mongoSheetData.service.js';
import { SHEETS } from '../config/sheets.config.js';
import { safeStr } from '../utils/format.js';
import { normKey, splitContainers } from '../utils/normalize.js';
import { buildEntryStampMap, pickEntryStamp } from './olEntryStamp.service.js';
import { OL_STAGE_INFO, _findOlColumnMulti, _offLeaseAccessGate, OL_MOVE_REASON_COL, OL_MOVE_TIMESTAMP_COL, OL_MOVE_DATE_COL, OL_MOVE_BY_COL, OL_MOVE_JUMP_TARGET_COL, OL_INSPECTION_APPROVAL_STATUS_COL, OL_INSPECTION_APPROVAL_TIMESTAMP_COL, OL_FINAL_CONFIRMATION_STATUS_COL, OL_FINAL_CONFIRMATION_TIMESTAMP_COL, OL_FINAL_CONFIRMATION_MOVE_REASONS } from './offlease.service.js';

// Jump target (OL_MOVE_JUMP_TARGET_COL) internal stage -> display stage —
// the only 3 a "Move To Stage" jump may target (offlease.service.js's own
// OL_JUMP_TARGET_INTERNALS: Gate In, Inspection, Final Billing).
const JUMP_TARGET_DISPLAY = { 7: '3', 3: '4', 5: '5' };
import { parseStamp, humanize } from './offleaseSla.service.js';
import { getGateFormForContainer, isGatedIn, isRepairNotRequired } from './stage3Form.service.js';
import { getMatchedFmsForContainer } from './stage8.service.js';
import { getRefundEntries } from './refunds.service.js';
import { STAGE_OWNERS } from './offLeaseStageDigest.service.js';
import { getMoveHistory } from './offleaseMoveHistory.service.js';

const OL_SHEET = SHEETS.OFF_LEASE_TRACKING;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/* 4A, 4.5 and 1.1 added 2026-12-11 on explicit request ("stage 4A
   3hourse / stage 4.5 1 day / stage 1.1 2 hours / tat time"). All
   three sit between Stage 4 and Stage 5, in the same order the
   Off-Lease pipeline board shows them — including 1.1, whose place
   there was confirmed the same day ("stage 4.5 and 5 ke midde pw hi
   rahega 1.1") even though the records it counts are physically back
   at Stage 1. None of the three has an internal stage number: like 1A
   and 6A/6B/6C they are gates and loop-backs, not pipeline stages, so
   they are matched by their literal key everywhere. */
export const TAT_STAGE_ORDER = ['1', '1A', '2', '3', '4', '4A', '4.5', '1.1', '5', '6', '6A', '6B', '6C', '7'];

export const TAT_STAGE_LABELS = {
  '1': 'Off-Lease Intimation',
  '1A': 'Intimation Approval',
  '2': 'Transportation',
  '3': 'Gate In',
  '4': 'Inspection Checklist',
  '4A': 'Inspection Approval',
  '4.5': 'Final Confirmation',
  '1.1': 'Billing Send Back',
  '5': 'Final Billing',
  '6': 'SD Refund Form',
  '6A': 'HOD Approval',
  '6B': 'Accounts Approval',
  '6C': 'CEO Approval',
  '7': 'Payment Status'
};

// Budgets — explicit spec 2026-11-04, with two corrections the same day
// ("stage 4 tat 3 hours stage 5 tat 3 hours"): Stage 4 raised from the
// original spec's 2 Hours to 3 Hours, and Stage 5 (originally "Track TAT"
// only, no fixed duration) given a real 3-Hour budget too.
const TAT_BUDGETS_MS = {
  '1': 1 * DAY,
  '1A': 3 * HOUR,
  '2': 7 * DAY,
  '3': 2 * HOUR,
  '4': 3 * HOUR,
  // Explicit request 2026-12-11: 4A 3 hours, 4.5 1 day, 1.1 2 hours.
  '4A': 3 * HOUR,
  '4.5': 1 * DAY,
  '1.1': 2 * HOUR,
  '5': 3 * HOUR,
  '6': 3 * DAY,
  '6A': 2 * HOUR,
  '6B': 2 * HOUR,
  '6C': 2 * HOUR,
  '7': 4 * DAY
};

function budgetLabel(ms) {
  if (!ms) return '';
  if (ms % DAY === 0) return `${ms / DAY} Day${ms / DAY === 1 ? '' : 's'}`;
  return `${Math.round(ms / HOUR)} Hour${Math.round(ms / HOUR) === 1 ? '' : 's'}`;
}

/* Every refund entry, indexed for O(1) lookup by this report's per-row loop
   below — same composite container+Lease-ID scoping (falling back to
   container-only ONLY when a container has exactly one entry) established
   this same week for the identical cross-lease data-contamination bug class
   in StageDetailModal.jsx/ContainerDetailPage.jsx/OrderBookView.jsx/
   PipelineDashboard.jsx — a container can legitimately be re-leased, so
   matching a refund entry by container number alone risks attaching one
   lease's SD Refund timeline to a different lease's TAT row. Best-effort:
   a caller with none of the refund permissions still gets the other 8
   stages rather than losing the whole report (getRefundEntries throws on
   zero matching grants — see its own _assertCanViewRefunds). */
async function _buildRefundIndex(callerEmail) {
  let entries = [];
  try {
    entries = await getRefundEntries(callerEmail);
  } catch (e) {
    return { byComposite: new Map(), byContainerSingle: new Map(), countByContainer: new Map(), allByComposite: new Map() };
  }
  /* BUG FOUND AND FIXED 2026-12-14 (explicit report on SJKU4000104/OF0044:
     "stage 6 mai Delay / Early iska stuts kyu nhi dikha raha hai and 6 a
     mai kab aaya yah bhi dikh na chhaiye hai"). A BULK bill — one SD Refund
     form filed for several containers at once, BulkRefundModal — stores ONE
     joined cell: containerNo "SJKU4000104,TITU9930006,TITU9930069",
     offLeaseId "OF0044,OF0040,\r\nOF0045". This index keyed that whole
     joined string, so normKey('SJKU4000104') matched nothing: every
     container on every bulk bill fell through _matchRefundEntry to null.

     The damage was silent and looked like a rendering fault, because the
     whole Stage 6 tail chains off that one lookup:
       · actual['6']  = null -> Stage 6 can never resolve, so the controller
                        (getContainerDetail's `s.done && !tatV2.actualAt`
                        guard) blanks its delay label -> "—" on screen
       · entry['6A']  = actual['6'] = null -> 6A/6B/6C all read Pending with
                        no entry time at all, which is the "kab aaya" the
                        report asks for
       · entry['7']   likewise -> Payment Status stuck Pending

     Fixed by splitting each bill into one index entry per container,
     position-matched to its own lease ID — exactly what
     getRefundEntriesForContainer (refunds.service.js) already does for the
     Stage 6A/6B cards, which is why those cards were right while this
     report was wrong. A single-container bill splits to itself, so nothing
     about the non-bulk path changes. */
  const perContainer = [];
  for (const e of entries) {
    const containers = splitContainers(e.containerNo).map((c) => c.trim()).filter(Boolean);
    const leaseIds = splitContainers(e.offLeaseId).map((l) => l.trim());
    containers.forEach((container, idx) => {
      perContainer.push({
        ...e,
        containerNo: container,
        offLeaseId: leaseIds[idx] || '',
        // The ORIGINAL joined cells, same contract getRefundEntriesForContainer
        // publishes — every container this one decision covers.
        allContainerNos: e.containerNo,
        allOffLeaseIds: e.offLeaseId
      });
    });
  }

  const countByContainer = new Map();
  for (const e of perContainer) {
    const k = normKey(e.containerNo);
    if (!k) continue;
    countByContainer.set(k, (countByContainer.get(k) || 0) + 1);
  }
  const byComposite = new Map();
  const byContainerSingle = new Map();
  const allByComposite = new Map(); // every bill of a container+lease, for the Stage 6 rounds
  for (const e of perContainer) {
    const ck = normKey(e.containerNo);
    if (!ck) continue;
    if (e.offLeaseId) {
      byComposite.set(`${ck}|${normKey(e.offLeaseId)}`, e);
      const ak = `${ck}|${normKey(e.offLeaseId)}`;
      if (!allByComposite.has(ak)) allByComposite.set(ak, []);
      allByComposite.get(ak).push(e);
    }
    if (!byContainerSingle.has(ck)) byContainerSingle.set(ck, e);
  }
  return { byComposite, byContainerSingle, countByContainer, allByComposite };
}

/* BUG FOUND AND FIXED 2026-11-04 (confirmed live on TRIU6617353, caught by
   this file's own verification script before this ever shipped): the
   original fallback here only checked "exactly one REFUND entry for this
   container" — but TRIU6617353 has exactly one refund entry (Zenfold's,
   OF0090) AND two Off-Lease Tracking rows for the same container (Kirloskar/
   OF0048, which has never even submitted an SD Refund, and Zenfold/OF0090,
   which has). That single refund entry's own offLeaseId didn't match
   OF0048's leaseId, so the exact-match branch correctly skipped it — but the
   old fallback then wrongly re-attached it anyway, because it only asked "is
   there exactly one refund row", not "is there exactly one LEASE this
   refund could possibly belong to". Same root-cause pattern already found
   and fixed FOUR other times this same week (StageDetailModal.jsx,
   ContainerDetailPage.jsx, OrderBookView.jsx, PipelineDashboard.jsx) — the
   fallback must count Off-Lease Tracking ROWS per container, not refund
   entries, before trusting an unscoped match. `olRowCountByContainer` is
   built once from the SAME OL_SHEET rows this report already reads. */
function _matchRefundEntry(refundIndex, olRowCountByContainer, container, leaseId) {
  const ck = normKey(container);
  if (!ck) return null;
  const lk = normKey(leaseId);
  if (lk) {
    const exact = refundIndex.byComposite.get(`${ck}|${lk}`);
    if (exact) return exact;
  }
  const onlyOneRefund = (refundIndex.countByContainer.get(ck) || 0) === 1;
  const onlyOneLease = (olRowCountByContainer.get(ck) || 0) === 1;
  if (onlyOneRefund && onlyOneLease) {
    return refundIndex.byContainerSingle.get(ck) || null;
  }
  return null;
}

/** Deployed sheet's "Update" column, where Status reads Off-Lease — Stage 1's
 *  own entry anchor. Built ONCE for the whole report (same data
 *  attachStageTat's own entryByContainer map reads, duplicated here rather
 *  than calling getOffLeaseEntryStamp per container — that function does its
 *  own full-sheet scan per call, which doesn't scale to a multi-record
 *  report; this file already needs the Deployed sheet in memory once). */
async function _buildEntryStampIndex() {
  const { headers, rows } = await getSheetDataFromMongo(SHEETS.DEPLOYED);
  const updCol = _findOlColumnMulti(headers, ['update']);
  const stsCol = _findOlColumnMulti(headers, ['status']);
  const cliCol = _findOlColumnMulti(headers, ['customer name', 'client name']);
  // Per container AND client — see olEntryStamp.service.js for the 2026-12-28 bug this fixes.
  return buildEntryStampMap(rows, { updCol, stsCol, clientCol: cliCol >= 0 ? cliCol : 1 });
}

/** One OL_SHEET row's generic "Timestamp" cell for a given internal stage —
 *  statusCol-2, per OL_STAGE_INFO's own write convention (statusCol=Status,
 *  statusCol-1=User, statusCol-2=Timestamp, statusCol-3=Remark — confirmed
 *  against saveOffLeaseStage's write block and olHeaders.generated.js, not
 *  the header TEXT, which is stale for several of these). Returns '' unless
 *  the stage's own Status cell is actually non-blank (a blank status means
 *  this stage has never been submitted, regardless of what garbage a
 *  pre-existing timestamp cell might hold from a reused row). */
function _genericStageTimestamp(row, internalStage) {
  const info = OL_STAGE_INFO[internalStage];
  if (!info) return '';
  const status = safeStr(row[info.statusCol]).trim();
  if (!status) return '';
  return safeStr(row[info.statusCol - 2]).trim();
}

/**
 * Builds the full 11-stage Entry/Planned/Actual/Delay breakdown for ONE
 * Off-Lease Tracking row. `row` is the raw OL_SHEET row (container=row[0],
 * Lease ID=row[1], client=row[5] — see getOffLeaseContainerDetail's own
 * usage, the authoritative reference for this sheet's real column layout).
 */
async function _buildRecordStages({ row, apStatusCol, apTsCol, entryStampIndex, refundIndex, olRowCountByContainer }) {
  const container = safeStr(row[0]).trim();
  const leaseId = safeStr(row[1]).trim();
  const client = safeStr(row[5]).trim();

  const actual = {}; // stage key -> Date|null
  const by = {};
  const skipped = {};

  // Stage 1 — Off-Lease Intimation.
  const s1Ts = _genericStageTimestamp(row, 1);
  actual['1'] = parseStamp(s1Ts) || null;
  by['1'] = s1Ts ? safeStr(row[OL_STAGE_INFO[1].statusCol - 1]) : '';

  // Stage 1A — Intimation Approval gate (not in OL_STAGE_INFO — header-matched).
  const apStatus = apStatusCol >= 0 ? safeStr(row[apStatusCol]).trim().toLowerCase() : '';
  actual['1A'] = (apStatus === 'approved' && apTsCol >= 0) ? parseStamp(row[apTsCol]) : null;

  // Stage 2 — Transportation. Own status column is virtually never written
  // (see _attachTransportGateInTat's doc comment) — sourced from STAGE-8
  // (movement booked) and STAGE-9 (transported), the later of the two,
  // exactly as that function already does.
  let fms = null;
  try { fms = await getMatchedFmsForContainer(container, client); } catch (e) { fms = null; }
  const movementAt = parseStamp(fms?.movement?.timestamp);
  const transportAt = parseStamp(fms?.transport?.lastUpdated);
  const stage89At = (movementAt && transportAt)
    ? (movementAt.getTime() >= transportAt.getTime() ? movementAt : transportAt)
    : (movementAt || transportAt || null);
  actual['2'] = (fms?.movement && fms?.transport) ? stage89At : null;
  // "By" shows the stage OWNER's email (same STAGE_OWNERS table the Off-Lease
  // digest emails use), not the generic "Auto — FMS Stage 8 · 9" label —
  // explicit request 2026-11-04 ("this is automaticlly emails id fetch for
  // transportion kshirod.khatua@crystalgroup.in gate in mum.depot@...
  // auto fethc"): nobody manually clicked anything for an auto-completed
  // stage, so this isn't "who did it", it's "whose stage this is" — kept
  // the "Auto —" prefix so it still reads as system-detected, not a real
  // person's own action.
  by['2'] = actual['2'] ? `Auto — ${STAGE_OWNERS[2]?.email || 'FMS Stage 8 · 9'}` : '';

  // Stage 3 — Gate In. Entry anchored at STAGE-10's own "vehicle reached at
  // site" timestamp (NOT Stage 2's actual — see this file's own header
  // comment), actual = the Stage 3 Gate-In form's own "Inward" timestamp.
  const stage10At = fms?.delivery ? parseStamp(fms.delivery.timestamp) : null;
  const gfRow = getGateFormForContainer(container, client);
  const gatedIn = isGatedIn(gfRow);
  actual['3'] = gatedIn ? parseStamp(gfRow?.timestamp) : null;
  by['3'] = actual['3'] ? `Auto — ${STAGE_OWNERS[3]?.email || 'Gate-In Form'}` : '';

  // Stage 4 — Inspection Checklist. BUG FOUND AND FIXED 2026-11-04, TWICE
  // the same day:
  //  1st (live on HNKU6063239/OF0002): a Gate-In form saying "Repair
  //     Required? = No" must never override a Stage 4 that actually WAS
  //     completed — the row's own status column is the ground truth.
  //  2nd (live on TITU9930006/OF0040, and 4 of 6 real records in the same
  //     Inspection Checklist queue): isRepairNotRequired must never mark
  //     Stage 4 Skipped AT ALL, even when the status column is blank —
  //     offlease.service.js's own getOffLeaseData explicitly stopped
  //     treating repair-not-required as a Stage 4 bypass on 2026-09-04
  //     ("CHANGED 2026-09-04, explicit request: Inspection Checklist...no
  //     longer drops a repair-not-required container from its queue —
  //     every gated-in container now waits here for Inspection to actually
  //     be completed, whether or not the Gate-In form marked Repair
  //     Required as No. isRepairNotRequired/repairSkip is no longer read in
  //     this function at all"). This file's own Skipped branch was built
  //     from that function's stale doc comment, not its actual, already-
  //     corrected behavior — confirmed live: 5 of 6 containers in the real
  //     Inspection Checklist queue have "Repair Required = No" on their
  //     Gate-In form yet are genuinely, currently sitting at Stage 4, not
  //     skipped. `skipped['4']` and `isRepairNotRequired` are no longer
  //     used by this function at all — Stage 4 now follows the exact same
  //     plain "read the real status column" pattern every other generic
  //     stage here does.
  const s4Ts = _genericStageTimestamp(row, 3);
  actual['4'] = parseStamp(s4Ts) || null;
  by['4'] = s4Ts ? safeStr(row[OL_STAGE_INFO[3].statusCol - 1]) : '';

  /* Stage 4A — Inspection Approval (Akash). Own Remark/Timestamp/User/
     Status block at 404-407, written by saveOffLeaseInspectionApprovalAction.
     Completed the moment the status is non-blank, whichever way it went:
     Approved and Sent Back are both decisions made inside the budget, and
     a 3-hour gate that only stopped the clock on "Approved" would report
     a prompt rejection as an eternal delay. Blank is the pending state by
     design (see OL_INSPECTION_APPROVAL_PENDING_LABEL_COL in
     offlease.service.js for why "Pending" is NOT written into 407).

     SKIPPED when the depot marked "Repair Required? = No": that container
     bypasses Inspection entirely, so its approval gate never opens and
     must not be counted as late or even pending. */
  /* Stage 5's own completion, needed by the skip rules just below (it is
     resolved properly further down; this is the same cheap read). */
  const billingDoneAt = parseStamp(_genericStageTimestamp(row, 5)) || null;
  const s4aStatus = safeStr(row[OL_INSPECTION_APPROVAL_STATUS_COL]).trim();
  /* A real decision in 407 always wins: a repair-skip container that
     somehow DID get an approval recorded genuinely went through this gate,
     and calling it Skipped would throw away a real measurement.
     Otherwise skipped when the gate could not have opened (repair-skip
     bypasses Inspection), or when the record had already cleared Billing
     before this gate existed at all — without that second clause every
     container finished before 2026-12 reports an eternally-pending 3-hour
     approval it was never going to have. */
  skipped['4A'] = !s4aStatus && (isRepairNotRequired(gfRow) || billingDoneAt != null);
  actual['4A'] = (!skipped['4A'] && s4aStatus) ? parseStamp(row[OL_INSPECTION_APPROVAL_TIMESTAMP_COL]) : null;
  by['4A'] = actual['4A'] ? safeStr(row[OL_INSPECTION_APPROVAL_STATUS_COL - 1]) : '';

  /* Stage 4.5 — Final Confirmation (client). Own block at 409-412.
     A row only passes through this gate when it either landed here by a
     move that always does ("Purchased" / "Location Change" —
     OL_FINAL_CONFIRMATION_MOVE_REASONS) or had its inspection approved;
     everything else goes straight from 4A to Billing and is SKIPPED here.
     Same single source of truth getOffLeaseData uses to hold a row OUT of
     Billing, so the TAT page and the Stage 5 queue can never disagree
     about whether a container was ever waiting at 4.5. */
  const needsFc = OL_FINAL_CONFIRMATION_MOVE_REASONS.has(safeStr(row[OL_MOVE_REASON_COL]).trim())
    || s4aStatus === 'Approved';
  /* Same pre-feature guard as 4A: a row that reached Billing without ever
     having a 4.5 status never passed through this gate, so it is Skipped
     rather than reported as months overdue. */
  skipped['4.5'] = !needsFc || (!safeStr(row[OL_FINAL_CONFIRMATION_STATUS_COL]).trim() && billingDoneAt != null);
  const s45Status = safeStr(row[OL_FINAL_CONFIRMATION_STATUS_COL]).trim();
  actual['4.5'] = (needsFc && s45Status) ? parseStamp(row[OL_FINAL_CONFIRMATION_TIMESTAMP_COL]) : null;
  by['4.5'] = actual['4.5'] ? safeStr(row[OL_FINAL_CONFIRMATION_STATUS_COL - 1]) : '';

  /* Stage 1.1 — Billing Send Back. Not a stage the pipeline flows
     through: it is the loop-back Final Billing uses to push a record to
     Stage 1 for a correction, and its 2-hour budget measures how quickly
     Stage 1 turns that correction around.

     The live row cannot answer "when was this sent back" — the send-back
     CLEARS Stage 1's and Stage 5's status columns and leaves only two
     undated remark cells. The moment comes from the append-only Move
     History log instead, which saveOffLeaseSendBackFromBilling writes a
     SENT_BACK event to (added the same day as this). getMoveHistory
     returns newest-first, so the first match is the most recent send-back
     — a record bounced twice is measured on the round it is in now.

     SKIPPED when no such event exists, which is the normal case and also
     covers every record sent back before that logging shipped: "this did
     not happen to this container" is the truth for both, and far better
     than reporting an eternally pending 2-hour gate against every
     container in the pipeline.

     Completed by Stage 1's own resubmission — actual['1'] is rewritten
     each time Stage 1 is submitted, so a timestamp at or after the
     send-back IS the resubmission. An earlier one belongs to the original
     submission and means the correction is still outstanding. */
  let sentBackAt = null;
  let sdSentBackAt = null; // latest SD Refund Send Back (Stage 6) — request 2026-12-23
  try {
    const hist = await getMoveHistory(container, leaseId);
    const sb = hist.find((h) => safeStr(h.event).trim() === 'SENT_BACK' && /billing/i.test(safeStr(h.reason)));
    sentBackAt = sb ? parseStamp(sb.timestamp) : null;
    const sd = hist.find((h) => safeStr(h.event).trim() === 'SENT_BACK' && /SD Refund Send Back/i.test(safeStr(h.reason)));
    sdSentBackAt = sd ? parseStamp(sd.timestamp) : null;
  } catch (e) { sentBackAt = null; sdSentBackAt = null; } // history unreadable -> 1.1 reads Skipped, never blocks the report
  skipped['1.1'] = !sentBackAt;
  actual['1.1'] = (sentBackAt && actual['1'] && actual['1'].getTime() >= sentBackAt.getTime()) ? actual['1'] : null;
  by['1.1'] = actual['1.1'] ? safeStr(row[OL_STAGE_INFO[1].statusCol - 1]) : '';

  /* "Move To Stage" fallback — explicit follow-up report 2026-11-04 ("this
     is move the stage this is erly show", then "mov to stage automatickky
     submitted date its 0m"): a container moved forward by hand (Reason
     column non-blank — same check offlease.service.js's own _isMovedOut
     uses) genuinely completes Stage 2/3/4 — the real pipeline shows them
     "Completed" via its own bypassDone/impliedDone logic (see
     _classifyOffLeaseStages) — but leaves none of the per-stage signals
     above (no FMS match, no Gate-In form row, no filled status column)
     for THOSE stages specifically to find, because the whole point of the
     move was to skip filling them in one at a time. The move itself DOES
     have a real, known moment — use it as whichever of actual/entry a
     stage is still missing, for stages 2/3/4 only (a jump never targets
     past Stage 5/Billing — OL_JUMP_TARGET_INTERNALS — so Billing itself is
     never bypassed this way and must still get its own real completion).
     BUG FOUND AND FIXED 2026-11-04 (live on HNKU6097218/OF0033): first
     built this using OL_MOVE_TIMESTAMP_COL (294) first, falling back to
     OL_MOVE_DATE_COL (296) — backwards. Confirmed live: Timestamp holds
     29-Aug-2026 15:37 (the moment the admin clicked Submit on the Move To
     Stage form), while Date holds 11-Jul-2026 (the Stage data tab's own
     "Move To Stage — Date" field — a purpose-built, often-backdated "when
     this actually happened" entry, filled in separately from whenever the
     admin got around to recording it). TAT needs the real-world date, not
     the data-entry date — Date now takes priority, Timestamp only as a
     fallback for older move records with no Date filled in. Also now shows
     which stage the jump actually targeted ("show mobe to jumd which stage
     show" — explicit same-day follow-up), from OL_MOVE_JUMP_TARGET_COL. */
  const moveActive = safeStr(row[OL_MOVE_REASON_COL]).trim() !== '';
  if (moveActive) {
    const moveAt = parseStamp(row[OL_MOVE_DATE_COL]) || parseStamp(row[OL_MOVE_TIMESTAMP_COL]);
    const moveBy = safeStr(row[OL_MOVE_BY_COL]);
    const jumpTargetInternal = parseInt(safeStr(row[OL_MOVE_JUMP_TARGET_COL]).trim(), 10);
    const jumpTargetDisplay = JUMP_TARGET_DISPLAY[jumpTargetInternal];
    const moveLabel = [
      moveBy ? `Moved by ${moveBy}` : 'Moved',
      jumpTargetDisplay ? `→ Stage ${jumpTargetDisplay}` : ''
    ].filter(Boolean).join(' ');
    if (moveAt) {
      for (const key of ['2', '3', '4']) {
        if (!actual[key]) { actual[key] = moveAt; by[key] = moveLabel; }
      }
    }
  }

  // Stage 5 — Final Billing. No budget (spec: "Track TAT" only).
  const s5Ts = _genericStageTimestamp(row, 5);
  actual['5'] = parseStamp(s5Ts) || null;
  by['5'] = s5Ts ? safeStr(row[OL_STAGE_INFO[5].statusCol - 1]) : '';

  // Stage 6 — SD Refund Form (the submission itself, not its approvals).
  // Sourced from the Refunds sheet's own entry, lease-scoped — see this
  // file's own _matchRefundEntry doc comment.
  const refund = _matchRefundEntry(refundIndex, olRowCountByContainer, container, leaseId);
  actual['6'] = refund ? parseStamp(refund.timestamp) : null;
  by['6'] = refund ? (refund.user || refund.userEmail || '') : '';

  // Stage 6A/6B/6C — HOD / Accounts / CEO approval, from that SAME refund
  // entry. 6C is SKIPPED (not Delayed/Pending) when the bill's amount didn't
  // require CEO review at all (refund.ceoRequired === false) — matches the
  // Stage 6 Approval Workflow spec already shipped this week (CEO must never
  // be treated as "late" for a bill it was never going to review).
  actual['6A'] = refund && refund.hodStatus === 'Approved' ? parseStamp(refund.hodDate) : null;
  by['6A'] = refund?.hodApprover || '';
  actual['6B'] = refund && refund.accountsStatus === 'Approved' ? parseStamp(refund.accountsDate) : null;
  by['6B'] = refund?.accountsApprover || '';
  if (refund && refund.ceoRequired === false) {
    skipped['6C'] = true;
    actual['6C'] = null;
  } else {
    actual['6C'] = refund && refund.ceoStatus === 'Approved' ? parseStamp(refund.ceoDate) : null;
    by['6C'] = refund?.ceoApprover || '';
  }

  /* SD Refund SEND BACK (request 2026-12-23: "send back stage 6 mai ... uska
     bhi TAT aayega"). A bill sent back by HOD/Accounts/CEO returns the
     container to Stage 6, so Stage 6's clock restarts at the send-back
     moment and the approvals of the dead bill no longer count. A bill filed
     AFTER the send-back is the resubmission: Stage 6 completes then, still
     measured from the send-back. */
  const refundSentBack = !!refund && [refund.hodStatus, refund.accountsStatus, refund.ceoStatus].some((x) => safeStr(x).trim() === 'Sent Back');
  const refundIsOldBill = !!(sdSentBackAt && actual['6'] && actual['6'].getTime() < sdSentBackAt.getTime());
  if (refundSentBack || refundIsOldBill) {
    actual['6'] = null; by['6'] = '';
    actual['6A'] = null; by['6A'] = '';
    actual['6B'] = null; by['6B'] = '';
    actual['6C'] = null; by['6C'] = '';
  }

  /* Stage 6 ROUNDS (request 2026-12-23: "fresh stage mai itna tha, fir send
     back hone mai itna time laga" — both numbers are kept, nothing is
     overwritten). Every refund bill of this container+lease is one round, read
     from the Refunds sheet where the bills persist: round 1 runs from Stage 5's
     completion to the first bill; each later round runs from the previous
     bill's send-back to the corrected bill. A bill that was sent back records
     when and by whom; the newest round may still be waiting (no bill yet). */
  const sdRounds = [];
  {
    const ck = normKey(container); const lk = normKey(leaseId);
    const bills = ((lk && refundIndex.allByComposite?.get(`${ck}|${lk}`)) || (refund ? [refund] : []))
      .map((b) => ({ b, at: parseStamp(b.timestamp) })).filter((x) => x.at).sort((x, y) => x.at - y.at);
    const budget = TAT_BUDGETS_MS['6'];
    const sbOf = (b) => {
      const lvl = [['HOD', b.hodStatus, b.hodDate, b.hodApprover, b.hodRemarks], ['Accounts', b.accountsStatus, b.accountsDate, b.accountsApprover, b.accountsRemarks], ['CEO', b.ceoStatus, b.ceoDate, b.ceoApprover, b.ceoRemarks]]
        .find((l) => safeStr(l[1]).trim() === 'Sent Back');
      return lvl ? { level: lvl[0], at: parseStamp(lvl[2]), by: safeStr(lvl[3]), remarks: safeStr(lvl[4]) } : null;
    };
    const mk = (round, entryAt, doneAt, sentBack) => {
      const took = entryAt && doneAt ? Math.max(0, doneAt.getTime() - entryAt.getTime()) : null;
      const endMs = doneAt ? doneAt.getTime() : Date.now();
      const spentMs = entryAt ? Math.max(0, endMs - entryAt.getTime()) : null;
      const over = budget && spentMs != null ? spentMs - budget : null;
      return {
        round, label: round === 1 ? 'Fresh' : `After Send Back ${round - 1}`,
        entryAt: entryAt ? entryAt.toISOString() : null,
        actualAt: doneAt ? doneAt.toISOString() : null,
        tookMs: took, tookLabel: took != null ? humanize(took) : (spentMs != null ? `${humanize(spentMs)} so far` : ''),
        delayLabel: over == null ? '' : (over > 0 ? `${humanize(over)} Delay${doneAt ? '' : ' (ongoing)'}` : (doneAt ? `${humanize(-over)} Early` : 'On Time')),
        outcome: sentBack ? `Sent Back (${sentBack.level})` : (doneAt ? 'Submitted' : 'Waiting for bill'),
        sentBackAt: sentBack?.at ? sentBack.at.toISOString() : null, sentBackBy: sentBack?.by || '', sentBackRemarks: sentBack?.remarks || ''
      };
    };
    let entryAt = actual['5'];
    bills.forEach(({ b, at }, i) => {
      const sb = sbOf(b);
      sdRounds.push(mk(i + 1, entryAt, at, sb));
      entryAt = sb?.at || null;
    });
    if (bills.length && entryAt) sdRounds.push(mk(bills.length + 1, entryAt, null, null)); // newest bill was sent back, corrected one awaited
  }

  // Stage 7 — Payment Status (UTR submitted).
  const s7Ts = _genericStageTimestamp(row, 8);
  actual['7'] = parseStamp(s7Ts) || null;
  by['7'] = s7Ts ? safeStr(row[OL_STAGE_INFO[8].statusCol - 1]) : '';

  // ---- Entry times: previous stage's own actual, chained in display order,
  // skipping over any SKIPPED stage so the next real stage still gets a
  // real entry time instead of inheriting a blank. Stage 1's entry is the
  // Deployed-sheet off-lease stamp; Stage 3's entry is the STAGE-10
  // exception noted in this file's header comment.
  const entry = {};
  entry['1'] = parseStamp(pickEntryStamp(entryStampIndex, container, client) || '');
  entry['1A'] = actual['1'];
  entry['2'] = actual['1A'];
  // deliberate exception — see header comment — but falls back to Stage 3's
  // OWN resolved actual (e.g. the Move To Stage timestamp above) when
  // STAGE-10 never matched at all: without this, a stage with a real,
  // known actualAt still showed Pending below (entryAt null short-circuits
  // before actualAt is ever looked at) — confirmed live 2026-11-04 ("mov to
  // stage automatickky submitted date its 0m").
  entry['3'] = stage10At || actual['3'];
  // Stage 4's entry: Gate-In form's own timestamp when available (same
  // reasoning as attachStageTat's own needsGateInFallback — Stage 3's own
  // status column is as unreliable as Transportation's), else Stage 3's
  // resolved actual.
  entry['4'] = (gatedIn && parseStamp(gfRow?.timestamp)) || actual['3'];
  // Stage 5's entry: previous REAL stage's actual — Stage 4's, unless Stage
  // 4 was skipped, in which case it's whatever fed Stage 4 (the Gate-In
  // timestamp) directly.
  entry['4A'] = actual['4'];
  // 4.5 chains from 4A, or straight from Stage 4 when 4A was skipped.
  entry['4.5'] = (!skipped['4A'] && actual['4A']) || actual['4'] || null;
  /* 1.1 is deliberately OUT of the chain — it is a loop-back, not a step,
     so it starts at its own send-back event and nothing downstream
     chains from it. */
  entry['1.1'] = sentBackAt;
  /* Stage 5's entry is now the LAST gate actually crossed: 4.5's
     confirmation where that gate applies, else 4A's decision, else Stage
     4 itself. That is a real change to Stage 5's own TAT for anything
     going through 4.5 — correct, since Billing genuinely cannot start
     until the client confirms (getOffLeaseData holds the row out of the
     Stage 5 queue until then), and measuring from Inspection was
     charging Billing for a wait that was never its own. The fallback
     chain matters for records that reached Billing before 4.5 existed:
     without it they would read Pending forever. */
  const fcChainAt = (!skipped['4.5'] && actual['4.5']) || (!skipped['4A'] && actual['4A']) || null;
  /* Only adopt the gate's timestamp when it could actually have gated this
     Billing — i.e. it does not postdate Billing's own completion. Stage 4A
     and 4.5 were added to a sheet full of history, and several older rows
     carry a December auto-approval stamp against a Billing that completed
     in September; chaining from those turned every one of them into a
     nonsensical "80d Early". Those fall back to the pre-2026-12 chain
     (Stage 4's actual), which is what they were measured against anyway. */
  entry['5'] = (fcChainAt && (!billingDoneAt || fcChainAt.getTime() <= billingDoneAt.getTime()))
    ? fcChainAt
    : (actual['4'] || null);
  entry['6'] = sdSentBackAt || actual['5'];
  entry['6A'] = actual['6'];
  entry['6B'] = actual['6A'];
  // Stage 6C's entry is Stage 6B's actual regardless of whether 6C itself
  // ends up skipped (it still needs a well-defined "would-be" entry so
  // Stage 7 below has somewhere real to chain from).
  entry['6C'] = actual['6B'];
  entry['7'] = skipped['6C'] ? actual['6B'] : actual['6C'];

  // ---- Planned/status/delay per stage.
  const now = Date.now();
  const stages = TAT_STAGE_ORDER.map((key) => {
    if (skipped[key]) {
      return { key, label: TAT_STAGE_LABELS[key], status: 'Skipped', entryAt: null, plannedAt: null, actualAt: null, budgetMs: null, budgetLabel: '', delayMs: null, delayLabel: '', backdated: false, by: '' };
    }
    const entryAt = entry[key];
    const actualAt = actual[key];
    const budgetMs = TAT_BUDGETS_MS[key];
    if (!entryAt) {
      return { key, label: TAT_STAGE_LABELS[key], status: 'Pending', entryAt: null, plannedAt: null, actualAt: null, budgetMs, budgetLabel: budgetLabel(budgetMs), delayMs: null, delayLabel: '', backdated: false, by: '' };
    }
    /* `backdated` (actualAt before entryAt) is flagged but NO LONGER hides
       the real number — REVERSED 2026-11-04 ("why this not dely show pls
       chcek trasnpotion fetch"), same day it was added: on HNKU6063239
       (OF0002), Transportation's FMS completion (18-Jul) genuinely predates
       its own Intimation Approval (20-Jul 1A gate) — not bad data, this is
       the SAME "paperwork catching up to physical reality" pattern
       offlease.service.js's getOffLeaseContainerDetail already documents as
       normal for this business (physical ops can finish before the
       approval paperwork is signed off) — see that file's own comment on
       why the FMS match is deliberately NOT bounded to start after this
       lease's own Stage 1 timestamp. Hiding the number behind "Data out of
       order" was answering a question nobody asked; the actual Early/Delay
       figure (computed against Planned exactly as any other stage) is what
       was wanted — `backdated` stays on the object for anyone who wants to
       know WHY a number looks unusually large, without blocking it. */
    const backdated = !!(actualAt && actualAt.getTime() < entryAt.getTime());
    const plannedAt = budgetMs ? new Date(entryAt.getTime() + budgetMs) : null;
    let status; let delayMs = null; let delayLabel = '';
    if (actualAt) {
      status = 'Completed';
      if (plannedAt) {
        const diff = actualAt.getTime() - plannedAt.getTime();
        if (diff > 0) { status = 'Delayed'; delayMs = diff; delayLabel = `${humanize(diff)} Delay`; }
        else if (diff < 0) { delayLabel = `${humanize(-diff)} Early`; }
        else delayLabel = 'On Time';
      }
    } else {
      status = 'In Progress';
      if (plannedAt && now > plannedAt.getTime()) {
        status = 'Delayed';
        delayMs = now - plannedAt.getTime();
        delayLabel = `${humanize(delayMs)} Delay (ongoing)`;
      } else if (plannedAt) {
        delayLabel = 'On Time';
      }
    }
    return {
      key, label: TAT_STAGE_LABELS[key], status,
      ...(key === '6' && sdRounds.length > 1 ? { rounds: sdRounds } : {}),
      entryAt: entryAt.toISOString(),
      plannedAt: plannedAt ? plannedAt.toISOString() : null,
      actualAt: actualAt ? actualAt.toISOString() : null,
      budgetMs, budgetLabel: budgetLabel(budgetMs),
      delayMs, delayLabel, backdated,
      by: by[key] || ''
    };
  });

  const plannedTotalMs = stages.reduce((sum, s) => sum + (s.budgetMs || 0), 0);
  const actualTotalMs = (() => {
    const first = stages.find((s) => s.entryAt);
    if (!first) return null;
    const lastDone = [...stages].reverse().find((s) => s.actualAt);
    const endMs = lastDone ? new Date(lastDone.actualAt).getTime() : now;
    return Math.max(0, endMs - new Date(first.entryAt).getTime());
  })();

  return {
    containerNo: container,
    leaseId,
    clientName: client,
    stages,
    plannedTotalMs,
    plannedTotalLabel: humanize(plannedTotalMs),
    actualTotalMs,
    actualTotalLabel: actualTotalMs == null ? '' : humanize(actualTotalMs),
    overdueStageCount: stages.filter((s) => s.status === 'Delayed').length
  };
}

/**
 * The new TAT Tracking page's own data — every Off-Lease Tracking row (or
 * one, when containerNo/leaseId are given), each with its full 11-stage
 * Entry/Planned/Actual/Delay breakdown. `user` is the logged-in caller (same
 * object every other Off-Lease read takes) — scoped through
 * _offLeaseAccessGate exactly like getOffLeaseEfficiencyReport, so a
 * Sale-Person-restricted login sees only its own clients' TAT data, not the
 * whole desk's. `user.email` is also passed to the Refunds-sheet permission
 * check (see _buildRefundIndex).
 */
export async function getOffLeaseTatReport({ containerNo, leaseId, user } = {}) {
  const { headers, rows } = await getSheetDataFromMongo(OL_SHEET);
  const apStatusCol = _findOlColumnMulti(headers, ['intimation approval status', 'intimation appt status', 'approval status']);
  const apTsCol = _findOlColumnMulti(headers, ['intimation approval timestamp', 'intimation appt timestamp']);

  const [entryStampIndex, refundIndex, gate] = await Promise.all([
    _buildEntryStampIndex(),
    _buildRefundIndex(user?.email),
    _offLeaseAccessGate(user)
  ]);

  // How many Off-Lease Tracking ROWS exist for each container, across the
  // WHOLE sheet (not just the filtered subset below) — see _matchRefundEntry's
  // own doc comment for why this must gate the refund-matching fallback.
  const olRowCountByContainer = new Map();
  for (const row of rows) {
    const k = normKey(row[0]);
    if (!k) continue;
    olRowCountByContainer.set(k, (olRowCountByContainer.get(k) || 0) + 1);
  }

  const wantContainer = containerNo ? normKey(containerNo) : null;
  const wantLease = leaseId ? safeStr(leaseId).trim().toLowerCase() : null;

  const targetRows = rows.filter((row) => {
    if (!safeStr(row[0]).trim()) return false;
    if (wantContainer && normKey(row[0]) !== wantContainer) return false;
    if (wantLease && safeStr(row[1]).trim().toLowerCase() !== wantLease) return false;
    if (gate && !gate(safeStr(row[5]))) return false;
    return true;
  });

  const records = [];
  for (const row of targetRows) {
    records.push(await _buildRecordStages({ row, apStatusCol, apTsCol, entryStampIndex, refundIndex, olRowCountByContainer }));
  }
  return { records, stageOrder: TAT_STAGE_ORDER, stageLabels: TAT_STAGE_LABELS };
}
