import { useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { LoadingState, ErrorState, Button, FileUpload } from '../../components/ui/index.js';
import { renderCellValue } from '../../components/ui/CellValue.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { lookupContainer, fetchRemarkThread, decideInspectionApproval, decideFinalConfirmation, saveFinalConfirmationTableData, fetchFinalConfirmationTable } from '../../services/offLease.service.js';
import { uploadStageFile } from '../../services/upload.service.js';
import { apiErrorMessage } from '../../shared/auth/index.js';
import { formatActionTimestamp } from '../../utils/formatDateTime.js';
import { exportLookupToExcel, exportLookupToPdf } from './lookupExport.js';
import {
  FilledStageCard, EstimateSummaryTable, HistoryTable, InvoicesSection, MovementsSection, GateCard
} from './LookupResult.jsx';
import { useStageSelection, StageSelector } from './StageSelector.jsx';
import {
  buildIdentityRows, buildHistoryRows, buildMovements, buildInvoices, buildEstimateTotals, APPROVAL_LABEL,
  tatEntryText
} from './lookupModel.js';
import { getSdRefundsForContainer } from '../../api/stage.api.js';
import { fetchAgreementPoPdf } from '../../services/stage.service.js';
import { ContainerMatchPicker } from './OffLeasePage.jsx';
import { ApprovalPanel } from './ApprovalPanel.jsx';
import { RefundDecisionPanel } from './RefundDecisionPanel.jsx';
import { StageDetailModal } from '../stages/StageDetailModal.jsx';
import { isReadOnlyStage, ALL_STAGES } from '../../constants/stages.js';
import { usePermission } from '../../hooks/usePermission.js';
import { InvoiceCell, AccountsInvoicePanel } from './FinalConfirmationInvoiceCells.jsx';
import { invoiceBlockers, mergeInvoiceStamps } from '../../utils/finalConfirmationInvoice.js';
import { ROUTES } from '../../constants/routes.js';
import { finalAmountOf } from '../../utils/inspectionApprovalAmount.js';
import { isInspectionApprovalDecided } from '../../utils/inspectionApprovalDecided.js';
import styles from './ContainerDetailPage.module.css';

/**
 * Full-page record view, opened from the Off-Lease dashboard at
 * /off-lease/record?container=&leaseId=. Layout follows the OMS order page:
 * identity header with progress, a summary strip, tabs, then a stage-card
 * overview beside a remarks / activity-timeline rail.
 *
 * All data still comes from lookupContainer() and the shared builders in
 * lookupModel.js, so the Excel/PDF export, Container Lookup and this page
 * cannot disagree about which fields exist.
 *
 * KeepAlivePages keeps this mounted while hidden and the query string then
 * belongs to whichever page is current — so the last params seen while active
 * are remembered rather than read live.
 */
const TABS = [
  { key: 'overview', label: 'Overview' },
  { key: 'history', label: 'History' },
  { key: 'stages', label: 'Stage data' },
  { key: 'invoices', label: 'Invoices' },
  { key: 'movements', label: 'Movements' }
];

/* Overview columns, keyed by the stage's internal number. Retired stages
   (2, 4, 10) have no entry and fall into Operations, where their completed
   data belongs historically. */
const COLUMNS = [
  { key: 'intimation', label: 'Intimation & Approval', tone: 'colBlue' },
  { key: 'ops', label: 'Operations', tone: 'colAmber' },
  { key: 'billing', label: 'Billing & Payment', tone: 'colGreen' }
];
const STAGE_COLUMN = { 1: 'intimation', 6: 'ops', 7: 'ops', 3: 'ops', 5: 'billing', 11: 'billing', 8: 'billing' };

/* Alternate Overview layout — explicit request 2026-11-05 ("change refer
   this image and only chage view2"): an OMS-style grouped/stepper Overview,
   reachable ONLY by clicking a row in the off-lease dashboard's View 2
   table (PipelineDashboard.jsx sets ?view=phases on that one navigation —
   see its own openRecord doc comment). Every other entry point to this page
   (View 1's cards, Lease Expiry, Sale Person tab, …) omits the param and
   gets the original COLUMNS layout below, unchanged. Kept as a second,
   parallel set of constants/helpers rather than replacing COLUMNS — the
   two layouts read the same `stages`/`refund`/`approvalLower` state, they
   just group and render it differently. */
const PHASES = [
  { n: 1, title: 'Intimation to Transportation', keys: [1, 'approval', 6], tatKeys: ['1', '1A', '2'] },
  { n: 2, title: 'Inspection to Billing', keys: [7, 3, 5], tatKeys: ['3', '4', '5'] },
  { n: 3, title: 'SD Refunds', keys: [11, 'hod', 'accounts', 'ceo'], tatKeys: ['6', '6A', '6B', '6C'] }
];
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const PHASE_STEP_BUDGETS_MS = {
  '1': 1 * DAY_MS, '1A': 3 * HOUR_MS, '2': 7 * DAY_MS,
  '3': 2 * HOUR_MS, '4': 3 * HOUR_MS, '5': 3 * HOUR_MS,
  '6': 3 * DAY_MS, '6A': 2 * HOUR_MS, '6B': 2 * HOUR_MS, '6C': 2 * HOUR_MS
};
function formatPhaseBudget(ms) {
  const totalHours = Math.round(ms / HOUR_MS);
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  if (days && hours) return `${days}d ${hours}h`;
  if (days) return `${days}d`;
  return `${hours}h`;
}
const STEP_SHORT = { approval: '1A', hod: '6A', accounts: '6B', ceo: '6C' };
const STEP_NAME = { approval: 'Intimation Approval', hod: 'HOD Approval', accounts: 'Accounts Approval', ceo: 'CEO Approval' };

const SD_REFUNDS_INTERNAL = 11;

/* Same shape CellValue.jsx's own (private) URL_RE tests for — a stage field
   whose value is itself a file/link, not a date or plain text. */
const ATTACHMENT_URL_RE = /^(https?:\/\/|\/api\/)/i;

export function ContainerDetailPage({ isActive }) {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const last = useRef({ container: '', leaseId: '', row: undefined, view: '' });
  if (isActive && params.get('container')) {
    last.current = { container: params.get('container'), leaseId: params.get('leaseId') || '', row: Number(params.get('row')) || undefined, view: params.get('view') || '' };
  }
  const { container, leaseId, row, view: layoutVariant } = last.current;
  const { canAct } = usePermission();
  // The stage whose form is open inline in place of the tabs, or null.
  const [stageForm, setStageForm] = useState(null);
  const [tab, setTab] = useState('overview');
  /* BUG FIXED 2026-12-19 (explicit report, MYRU4513729: Stage 4.5 amounts
     "alag hi dikh the koi dusre container ke, fir late update hote hai"):
     this page stays mounted between records, and `stageForm` (an open stage
     form, with its table copied in at click time) and `tab` were never reset
     when the record changed — so a form opened on the PREVIOUS container
     came back showing that container's amounts. Reset them the moment the
     requested record changes (adjusting state during render, so not even
     one frame of the old form is painted). */
  const recordKey = `${container}|${leaseId}|${row}`;
  const [shownKey, setShownKey] = useState(recordKey);
  if (shownKey !== recordKey) {
    setShownKey(recordKey);
    setStageForm(null);
    setTab('overview');
  }

  const { data, loading, error, reload } = useAsync(
    () => (container ? lookupContainer(container, leaseId || undefined, row || undefined) : Promise.resolve(null)),
    [container, leaseId, row]
  );
  const { data: remarks } = useAsync(
    () => (container ? fetchRemarkThread(container, leaseId || undefined) : Promise.resolve([])),
    [container, leaseId]
  );

  /* This record's SD Refund entry (newest for the lease) — its HOD / CEO
     decisions are what Stage 6A and 6B show. getSdRefundsForContainer is
     scoped by container number ONLY (by design — see its own doc comment),
     so a re-leased container with more than one Off-Lease Tracking row
     (same root cause as OrderBookView.jsx/PipelineDashboard.jsx/
     StageDetailModal.jsx's own fixes, 2026-11-04) needs its OWN lease
     scoping here too. BUG FOUND AND FIXED 2026-11-04 (explicit report, live
     on TRIU6617353): the old `!e.offLeaseId || e.offLeaseId === leaseId`
     fallback matched the first entry with a BLANK offLeaseId regardless of
     which lease it actually belonged to, so OF0048/Kirloskar showed
     OF0090/Zenfold's real pending refund as its own.
     SECOND BUG FOUND AND FIXED 2026-11-10 (explicit report, same
     TRIU6617353/OF0048): the "exactly one entry" fallback above was ALSO
     wrong — it fired whenever the container had just one refund row at
     all, even when that one row carried an explicit, non-matching
     offLeaseId (here, Zenfold's own OF0090 entry — Kirloskar's OF0048 has
     never had a refund raised). A single entry is only genuinely ambiguous
     "legacy data" when it has NO offLeaseId tag at all; one with a real,
     different lease ID can only belong to that OTHER lease, never this
     one, so this record should show no refund instead of borrowing it. */
  const { data: refundEntries, reload: reloadRefund } = useAsync(
    () => (container ? getSdRefundsForContainer(container) : Promise.resolve([])),
    [container]
  );
  const refund = (() => {
    if (!refundEntries) return null;
    const exact = leaseId ? refundEntries.filter((e) => e.offLeaseId && e.offLeaseId === leaseId) : [];
    if (exact.length) return exact[0];
    return (refundEntries.length === 1 && !refundEntries[0].offLeaseId) ? refundEntries[0] : null;
  })();

  /* Agreement/PO PDF links — explicit request 2026-11-05 ("show all
     agreement", asked from this page's Invoices tab): the same
     getOffLeaseAgreementPoPdf data ApprovalPanel/OffLeasePage/
     StageDetailModal already show elsewhere, just not previously surfaced
     on this page at all. */
  const { data: agreementDocs } = useAsync(
    () => (container ? fetchAgreementPoPdf(container) : Promise.resolve(null)),
    [container]
  );

  const ready = data?.found && !data?.multiple;
  const { filled, selected, toggle } = useStageSelection(data);

  const back = (
    <button type="button" className={styles.back} onClick={() => navigate(ROUTES.OFF_LEASE)} aria-label="Back to Off-Lease">←</button>
  );

  if (!container) return <ErrorState message="No container selected" />;
  /* `data` still holds the PREVIOUS record for the render before the new
     fetch starts (useAsync only flips loading on in an effect) — never paint
     another container's figures under this one's header. */
  const dataIsStale = !!data && !!row && !!data._rowNum && Number(data._rowNum) !== Number(row);
  if (loading || dataIsStale) return <LoadingState label="Loading stage data…" showElapsed />;
  if (error) return <ErrorState message={error} onRetry={reload} />;
  /* A container off-leased by more than one client has more than one
     record — without a leaseId to pick one, show the same disambiguation
     picker the Container Lookup page already uses instead of a misleading
     "not found" (this WAS found, just ambiguously). Re-navigating with the
     chosen leaseId re-runs the lookup scoped to that one record. */
  if (data?.multiple) {
    return (
      <div className={styles.page}>
        <div className={styles.headTop}>{back}</div>
        <ContainerMatchPicker
          container={data.container}
          matches={data.matches}
          onPick={(pickedLeaseId, pickedRowNum) => {
            const q = new URLSearchParams({ container });
            if (pickedLeaseId) q.set('leaseId', pickedLeaseId);
            if (pickedRowNum) q.set('row', String(pickedRowNum));
            navigate(`${ROUTES.OFF_LEASE_RECORD}?${q}`);
          }}
        />
      </div>
    );
  }
  if (!ready) return <ErrorState message={data?.message || 'No off-lease record found for this container'} />;

  /* Name from the app's own stage table when the API sends none (an older
     backend build had no name for SD Refunds, which left the card untitled). */
  /* Stage 8 (Payment Done, internal 12) excluded from this record page's own
     progress rail/percentage — explicit request 2026-11-19 ("yah stage 7
     tak hi rahega bas"): this page stops at Stage 7, unlike the main
     pipeline (OrderBookView's chip strip, PipelineDashboard's KPI row),
     which DOES include it. Scoped to this one `stages` array only — the
     backend's own `data.stages` still includes 12 (OL_ACTIVE_STAGE_NUMS),
     filtered out here rather than there so every other consumer of that
     same API response is unaffected. */
  const stages = (data.stages || []).filter((x) => x.stage !== 12).map((x) => (
    x.label ? x : { ...x, label: ALL_STAGES.find((a) => a.number === x.stage)?.label || '' }
  ));
  const doneCount = stages.filter((s) => s.done).length;
  const pct = stages.length ? Math.round((doneCount / stages.length) * 100) : 0;
  const approvalLower = String(data.approvalStatus || '').trim().toLowerCase();
  const filledStages = stages.filter((s) => s.done);
  const estimateTotals = buildEstimateTotals(data);
  const history = buildHistoryRows(data);
  /* Explicit request 2026-11-16 ("remaks send back stage and emails show
     for inside"): the Dashboard list shows a compact "Sent Back" chip only
     (see OrderBookView.jsx) — the full remark belongs here, inside the
     record, same col_14 invariant (Stage 1 undone + its own Remark
     non-empty = a send-back note, not a never-yet-submitted blank). */
  const stage1 = stages.find((s) => s.stage === 1);
  const sentBackNote = stage1 && !stage1.done && stage1.remark ? stage1.remark : '';
  const invoices = buildInvoices(data);
  const movements = buildMovements(data);
  /* Every off-lease stage field that is itself a file/link (Email
     Notification URL, a Move-to-Stage proof upload, …) — explicit
     follow-up 2026-11-05 ("agreement po and offlease all attachment show
     this invoice"): Agreement/PO alone wasn't "all" of them, this record's
     own stage data can carry attachments too, same URL shape renderCellValue
     already turns into a 📎 link everywhere else on this page. */
  const stageAttachments = stages.flatMap((s) => (s.fields || [])
    .filter((f) => ATTACHMENT_URL_RE.test(String(f.value ?? '').trim()))
    .map((f) => ({ key: `${s.stage}-${f.label}`, stageLabel: s.label, label: f.label, value: f.value })));
  /* Same rules as the dashboard's stage chips: only the current stage is
     editable (and only with permission); a done one is view-only; a future
     one is locked. */
  /* Stage 1 is submitted but the Intimation Approval gate (1A) hasn't passed:
     nothing after it can start — Stage 2 only opens once 1A is approved — so
     1A is the current step, not Stage 2. A rejection stops the chain the same
     way, with nothing current. */
  const stage1Done = !!stages.find((x) => x.stage === 1)?.done;
  const gateBlocking = stage1Done && approvalLower !== 'approved';
  const gatePending = gateBlocking && approvalLower !== 'rejected';
  /* BUG FIXED 2026-12-19 (explicit report: "ab tak 4.5 mai hai tho 5 mai kaise
     dikha raha hai pending mai"): Stage 4.5 (Final Confirmation) is not in the
     stage list, so with Stage 4A approved and 4.5 still open the first
     unfinished stage was Stage 5 — it showed as the current stage (header
     chip, yellow dot, "In progress" card, an "Entered … Not submitted yet"
     timeline row) while Final Confirmation had not been confirmed. Stage 5
     only becomes current once 4.5 is Confirmed. */
  const fcStage = stages.find((x) => x.finalConfirmation);
  const firstOpenStage = stages.find((x) => !x.done && !x.impliedDone);
  const fcHoldsBilling = !!firstOpenStage && firstOpenStage.stage === 5
    && (fcStage?.inspectionApproval?.status === 'Approved' || !!fcStage?.finalConfirmation?.pending)
    && fcStage?.finalConfirmation?.status !== 'Confirmed';
  const openStage = (s) => {
    const isCurrent = !gateBlocking && !fcHoldsBilling && s.stage === firstOpenStage?.stage;
    if (!s.done && !isCurrent) return;
    const readOnlyType = isReadOnlyStage(s.stage);
    const canEditNow = !readOnlyType && isCurrent && canAct(`offlease${s.stage}`);
    setStageForm({
      stageNumber: s.stage,
      readOnly: !canEditNow,
      identityOnly: readOnlyType,
      label: s.label,
      display: s.displayStage,
      status: s.done ? 'Completed' : 'In progress'
    });
  };
  /* Once SD Refunds is submitted the record waits on HOD (6A), then Accounts
     (6B), then CEO (6C) — CEO only when refund.ceoRequired (see
     refunds.service.js's _isCeoRequired) — before Payment Status (7) can
     start. A rejection stops the chain, so none of them is "current" then. */
  const sdDone = stages.find((x) => x.stage === SD_REFUNDS_INTERNAL)?.done;
  /* 'Sent Back' (explicit request 2026-11-13, RefundDecisionPanel.jsx's own
     Send Back button) is terminal for THIS refund entry, same as 'Rejected'
     — see refunds.service.js's _mapRow isTerminal for the matching backend
     logic this must stay in step with. */
  const isRefundTerminal = (s) => s === 'Rejected' || s === 'Sent Back';
  /* 'Skipped' settles HOD/Accounts too, not just CEO — explicit request
     2026-12-02 ("SD Amount to be Refunded its 0 then all stge skipped and
     direct stage 8"): a ₹0 refund has addRefundEntryFast write 'Skipped'
     into all three stages at submit time (nothing for anyone to review),
     same backend fix as refunds.service.js's _mapRow isDone — this must
     recognize it the same way or 6A/6B show "current"/awaiting-decision
     forever despite there being nothing to decide. */
  const refundStageDone = (s) => s === 'Approved' || s === 'Skipped';
  const approvalCurrent = !(sdDone && refund) ? null
    : (isRefundTerminal(refund.hodStatus) || isRefundTerminal(refund.accountsStatus) || (refund.ceoRequired && isRefundTerminal(refund.ceoStatus))) ? null
      : !refundStageDone(refund.hodStatus) ? '6a'
        : !refundStageDone(refund.accountsStatus) ? '6b'
          : (refund.ceoRequired && !refundStageDone(refund.ceoStatus)) ? '6c' : null;
  /* BUG FOUND AND FIXED 2026-11-04 (explicit spec: "Never skip CEO approval
     before Accounts approval is completed"): `ceoRequired` is known the
     moment a refund is submitted (it's just a threshold check on Amount to
     Pay), so "Skipped" used to render here the instant that was known —
     live-confirmed showing 6C as Skipped while 6A was still sitting
     Pending. The backend itself was always correct (refunds.service.js's
     decideRefundApproval only writes the literal 'Skipped' status once
     Accounts has actually approved) — this was a frontend-only display bug
     across every place that read `ceoRequired` alone. `ceoResolved` is the
     one additional condition every one of those sites now requires. */
  const ceoResolved = (r) => r && r.ceoRequired === false && r.accountsStatus === 'Approved';
  const REFUND_STAGE_META = {
    hod: { label: 'HOD approval', display: '6A', status: (r) => r?.hodStatus },
    accounts: { label: 'Accounts approval', display: '6B', status: (r) => r?.accountsStatus },
    ceo: { label: 'CEO approval', display: '6C', status: (r) => (ceoResolved(r) ? 'Skipped' : r?.ceoStatus) }
  };
  // 6A / 6B / 6C open their decision panel in the same place the stage forms do.
  const openRefund = (which) => {
    const meta = REFUND_STAGE_META[which];
    setStageForm({ refund: which, label: meta.label, display: meta.display, status: meta.status(refund) || 'Pending' });
  };
  // The gate has no stage form; it opens the approval panel in the same place.
  const openGate = () => setStageForm({ gate: true, label: 'Intimation Approval', status: approvalLower === 'approved' ? 'Approved' : approvalLower === 'rejected' ? 'Rejected' : 'Pending approval' });
  /* BUG FOUND AND FIXED 2026-11-24 (live report: Inspection Checklist shown
     Completed with real data, but Gate In right before it still showed "In
     progress" and stayed the highlighted/current card): this used to only
     check `!x.done`, ignoring `impliedDone` — the backward-pass signal the
     backend already computes (getOffLeaseContainerDetail) meaning "a LATER
     stage has real data, so this one must have been satisfied somehow even
     though its own status column was never filled (e.g. a Move To Stage
     jump bypassed it)". The backend's own `next`/currentStageNum already
     skip impliedDone stages — this local recomputation didn't, so the two
     disagreed about which stage was "current". */
  const currentNum = (approvalCurrent || gateBlocking || fcHoldsBilling) ? null : stages.find((x) => !x.done && !x.impliedDone)?.stage;
  /* Derived from the same stage list the cards and rail draw, not from the
     API's own `currentStage` string: that one is computed separately and could
     name a stage (e.g. Transportation) the cards already show as completed. */
  const currentLabel = (() => {
    if (data.stageClass && data.stageClass !== 'stage') return data.currentStage;
    if (approvalLower === 'rejected') return 'Rejected — container stays on lease';
    if (gatePending) return 'Pending Approval';
    if (fcHoldsBilling) return 'Stage 4.5 · Final Confirmation';
    if (approvalCurrent) {
      return approvalCurrent === '6a' ? 'Stage 6A · HOD approval'
        : approvalCurrent === '6b' ? 'Stage 6B · Accounts approval'
          : 'Stage 6C · CEO approval';
    }
    const next = stages.find((x) => !x.done && !x.impliedDone && x.displayStage);
    return next ? `Stage ${next.displayStage} · ${next.label}` : 'Completed — container released';
  })();
  /* The FULL stage timeline, Stage 1 first — explicit request 2026-12-14
     ("stage 1 se dikh ne chhaiye hai kab stagee 1 mai aaya kab submirtted
     hua stage 2 wese sab"). This was `.slice(-4).reverse()`: only the last
     four events, newest first. A record sitting at Stage 6 therefore showed
     Stages 6/5/4/3 and nothing else — when the container actually ENTERED
     Stage 1 and when that stage was SUBMITTED had no place on the page at
     all, even though both moments were already loaded and already rendered
     by the History tab's own table.

     Two moments per stage, which is what the request asks for by name:
       · "kab aaya"      -> tat.entryAt, via tatEntryText (the same helper
                            HISTORY_HEAD's "Entered Stage" column uses, so
                            the panel and the table can't disagree)
       · "kab submitted" -> r.on, the stage's own completion stamp, with
                            the user who filed it
     buildHistoryRows already returns rows in workflow order (Stage 1, 1A,
     2, 3, 4, 4A... then 6A/6B/6C after SD Refunds, then Stage 9 movements),
     so this needs no sort of its own — only the truncation removed.

     A stage with NEITHER moment has nothing to report and stays out, which
     is what keeps still-locked future stages off the list; that is the same
     `r.on` test as before, just widened to count an entry on its own so the
     stage the record is sitting in right now finally appears. */
  const sentBacks = Array.isArray(data.sentBacks) ? data.sentBacks : [];
  const latestSentBack = sentBacks[0] || null;
  const baseTimeline = history.filter((r) => (r.on || tatEntryText(r.tat)) && !(fcHoldsBilling && r.stage === 'Stage 5'));
  /* Every send-back sits in the timeline right under Stage 1 (where the record
     goes back to), oldest first, each with the time it was sent back. */
  const timeline = (() => {
    if (!sentBacks.length) return baseTimeline;
    const events = [...sentBacks].reverse().map((sb) => ({ sentBack: true, ...sb }));
    const at = baseTimeline.findIndex((r) => r.stage === 'Stage 1');
    const list = [...baseTimeline];
    list.splice(at < 0 ? 0 : at + 1, 0, ...events);
    return list;
  })();

  /** One PHASES step's tone/name/caption — only used when layoutVariant ===
   *  'phases' (see PHASES' own doc comment). Resolves both kinds of `keys`
   *  entry (an internal stage number, or the 'approval'/'hod'/'accounts'/
   *  'ceo' string tokens) from this page's own already-computed state, the
   *  same state driving the COLUMNS cards, so the two layouts can never
   *  disagree about where the record actually is. */
  const stepInfo = (key) => {
    if (key === 'approval') {
      const tone = approvalLower === 'approved' ? 'done' : approvalLower === 'rejected' ? 'rejected' : gatePending ? 'current' : 'future';
      const caption = tone === 'done' ? 'Approved' : tone === 'rejected' ? 'Rejected' : tone === 'current' ? 'Pending approval' : 'Pending';
      return { short: STEP_SHORT.approval, name: STEP_NAME.approval, tone, caption, date: tone === 'done' || tone === 'rejected' ? data.approvalDate : null };
    }
    if (key === 'hod' || key === 'accounts' || key === 'ceo') {
      const short = STEP_SHORT[key];
      const name = STEP_NAME[key];
      if (key === 'ceo' && ceoResolved(refund)) return { short, name, tone: 'done', caption: 'Skipped', date: null };
      const status = key === 'hod' ? refund?.hodStatus : key === 'accounts' ? refund?.accountsStatus : refund?.ceoStatus;
      const date = key === 'hod' ? refund?.hodDate : key === 'accounts' ? refund?.accountsDate : refund?.ceoDate;
      const curKey = key === 'hod' ? '6a' : key === 'accounts' ? '6b' : '6c';
      const tone = refundStageDone(status) ? 'done' : (status === 'Rejected' || status === 'Sent Back') ? 'rejected' : approvalCurrent === curKey ? 'current' : 'future';
      const caption = tone === 'done' || tone === 'rejected' ? status : tone === 'current' ? 'Awaiting decision' : 'Pending';
      return { short, name, tone, caption, date: tone === 'done' || tone === 'rejected' ? date : null };
    }
    const s = stages.find((x) => x.stage === key);
    const isCurrent = key === currentNum;
    // See OverviewCard's own effectivelyDone comment — same impliedDone fix,
    // for the progress-dot sidebar's version of this same "is it done" check.
    const effectivelyDone = s?.done || s?.impliedDone;
    const tone = effectivelyDone ? 'done' : isCurrent ? 'current' : 'future';
    return {
      short: s?.displayStage || String(key), name: s?.label || '', tone,
      // See OverviewCard's own `s.skipped` doc comment — a jump-landing
      // stage with no real data of its own is "Skipped" here too, not
      // "Completed".
      caption: s?.skipped ? 'Skipped' : tone === 'done' ? 'Completed' : tone === 'current' ? 'In progress' : 'Pending',
      date: s?.done ? s.timestamp : null
    };
  };

  /** One PHASES key -> the card node(s) it renders, or [] while it's not yet
   *  reached (not done, not current) — same "hide until reached" rule the
   *  COLUMNS cards already follow, just resolved per-key instead of
   *  per-column since SD Refunds' three sub-approvals are explicit phase
   *  members here rather than a special case folded into stage 11. */
  const renderPhaseCard = (key) => {
    if (key === 'approval') {
      if (!(gatePending || approvalLower === 'approved' || approvalLower === 'rejected')) return [];
      return [(
        <div key="gate" id="gate-card" className={styles.cardLink} role="button" tabIndex={0} onClick={openGate} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openGate(); } }}>
          <GateCard status={approvalLower} date={data.approvalDate} user={data.approvalUser} />
        </div>
      )];
    }
    if (key === 'hod' || key === 'accounts' || key === 'ceo') {
      if (!sdDone) return [];
      if (key === 'hod') return [<ApprovalCard key="6a" onOpen={() => openRefund('hod')} current={approvalCurrent === '6a'} id="stage-card-6a" label="Stage 6A" title="HOD approval" status={refund?.hodStatus} by={refund?.hodApprover} on={refund?.hodDate} remarks={refund?.hodRemarks} submitted={!!refund} />];
      if (key === 'accounts') return [<ApprovalCard key="6b" onOpen={() => openRefund('accounts')} current={approvalCurrent === '6b'} id="stage-card-6b" label="Stage 6B" title="Accounts approval" status={refund?.accountsStatus} by={refund?.accountsApprover} on={refund?.accountsDate} remarks={refund?.accountsRemarks} submitted={!!refund} waiting={refund && !refundStageDone(refund.hodStatus) ? 'Waiting for HOD approval first.' : null} />];
      const ceoDone = ceoResolved(refund);
      const ceoStatus = ceoDone ? 'Skipped' : refund?.ceoStatus;
      const ceoRemarks = ceoDone ? (refund?.ceoRemarks || 'Amount to Pay is ₹1,00,000 or below — CEO approval not required.') : refund?.ceoRemarks;
      return [<ApprovalCard key="6c" onOpen={() => openRefund('ceo')} current={approvalCurrent === '6c'} id="stage-card-6c" label="Stage 6C" title="CEO approval" status={ceoStatus} by={refund?.ceoApprover} on={refund?.ceoDate} remarks={ceoRemarks} submitted={!!refund} waiting={!ceoDone && refund && !refundStageDone(refund.accountsStatus) ? 'Waiting for Accounts approval first.' : null} />];
    }
    const s = stages.find((x) => x.stage === key);
    if (!s) return [];
    const isCurrent = key === currentNum;
    // See the COLUMNS layout's identical guard above — impliedDone stages
    // stay visible (shown Completed by OverviewCard) rather than vanishing.
    if (!s.done && !s.impliedDone && !isCurrent) return [];
    return [<OverviewCard key={key} stage={s} isCurrent={isCurrent} onOpen={openStage} />];
  };

  const phaseStageNums = new Set(PHASES.flatMap((p) => p.keys.filter((k) => typeof k === 'number')));
  const leftoverStages = stages.filter((s) => !phaseStageNums.has(s.stage));

  return (
    <div className={styles.page}>
      <section className={styles.head}>
        <div className={styles.headTop}>
          {back}
          <div>
            <div className={styles.titleRow}>
              <h1 className={styles.title}>{data.container}</h1>
              {data.leaseId && <span className={styles.lease}>{data.leaseId}</span>}
              <span className={styles.livePill}>{currentLabel}</span>
            </div>
            <div className={styles.sub}>{data.clientName}{data.clientCode ? ` · ${data.clientCode}` : ''}</div>
          </div>
          <div className={styles.chips}>
            {(data.size || data.type) && <span className={styles.chip}>{[data.size, data.type].filter(Boolean).join(' ')}</span>}
            {data.location && <span className={styles.chip}>{data.location}</span>}
          </div>
          <div className={styles.progress}>
            <span className={styles.progressLabel}>Progress</span>
            <span className={styles.progressPct}>{pct}%</span>
            <span className={styles.bar}><i style={{ width: `${pct}%` }} /></span>
          </div>
        </div>

        <div className={styles.strip}>
          <Cell label="Client" value={data.clientName} sub={data.clientCode} />
          <Cell label="Sale person" value={data.salePerson || 'Unassigned'} />
          <Cell label="Stage" value={currentLabel} tone="stage" />
          <Cell label="Deployed" value={data.deployedDate} sub={data.orderNos ? `Order ${data.orderNos}` : ''} />
          <Cell label="Valid upto" value={data.validUpto} />
          <Cell
            label="Intimation approval"
            value={APPROVAL_LABEL[approvalLower] || (data.approvalStatus || 'Pending')}
            sub={data.approvalDate ? formatActionTimestamp(data.approvalDate) : ''}
          />
        </div>
      </section>

      {!stageForm && (
      <div className={styles.tabsBar}>
        <div className={styles.tabs} role="tablist">
          {TABS.map((t) => (
            <button
              key={t.key}
              type="button"
              role="tab"
              aria-selected={tab === t.key}
              className={`${styles.tab} ${tab === t.key ? styles.tabOn : ''}`}
              onClick={() => setTab(t.key)}
            >
              {t.label}
            </button>
          ))}
        </div>
        <div className={styles.actions}>
          <StageSelector filled={filled} selected={selected} onToggle={toggle} />
          <Button variant="secondary" size="sm" onClick={() => exportLookupToExcel(data)}>Download Excel</Button>
          <Button variant="secondary" size="sm" onClick={() => exportLookupToPdf(data, selected)}>Download PDF</Button>
        </div>
      </div>
      )}

      <div className={styles.body}>
        <div className={styles.main}>
          {stageForm && (
            <>
              <button type="button" className={styles.backLink} onClick={() => setStageForm(null)}>← Back to record</button>
              <div className={styles.banner}>
                <span className={styles.bannerKicker}>
                  {stageForm.gate ? 'Stage 1A' : stageForm.display ? `Stage ${stageForm.display}` : 'Retired stage'} · {stageForm.status}
                </span>
                <span className={styles.bannerTitle}>{stageForm.label}</span>
              </div>
              {stageForm.inspectionApproval ? (
                /* Stage 4A — explicit follow-up 2026-12-02 ("yah open nahi
                   ho raha hai" then "option do deo ki mai one col rahega
                   image bhi rahega ... na ceo col bhi rahega ki yah apna
                   amount type kar sakte"): editable right here too, not
                   just a read-only summary — same Section/Item/Photo/
                   Akash's Amount/Remark shape as the dashboard's own Stage
                   4A queue (InspectionApprovalQueue.jsx), so Akash doesn't
                   have to leave the record page to review this container. */
                <InspectionApprovalRecordPanel
                  key={`${container}|${data._rowNum || row}`}
                  stageForm={stageForm}
                  container={container}
                  rowNum={data._rowNum || row}
                  estimateTotals={estimateTotals}
                  onDone={() => { setStageForm(null); reload(); }}
                />
              ) : stageForm.finalConfirmation ? (
                /* Stage 4.5 — explicit follow-up 2026-12-04 ("same open this
                   insdie the stge 4.5"): same editable table + Save Table +
                   Confirm/Send Back as the dashboard's FinalConfirmationQueue,
                   scoped to this one container, directly on the record page. */
                <FinalConfirmationRecordPanel
                  key={`${container}|${data._rowNum || row}`}
                  stageForm={stageForm}
                  container={container}
                  rowNum={data._rowNum || row}
                  onDone={() => { setStageForm(null); reload(); }}
                />
              ) : stageForm.refund ? (
                <RefundDecisionPanel
                  which={stageForm.refund}
                  entry={refund}
                  canAct={canAct(
                    stageForm.refund === 'hod' ? 'refundsApprovalHod'
                      : stageForm.refund === 'accounts' ? 'refundsApprovalAccounts'
                        : 'refundsApprovalCeo'
                  )}
                  onDone={() => { setStageForm(null); reloadRefund(); }}
                />
              ) : stageForm.gate ? (
                <ApprovalPanel
                  containerNo={container}
                  rowNum={data._rowNum || row}
                  status={approvalLower}
                  date={data.approvalDate}
                  user={data.approvalUser}
                  remark={data.approvalRemark}
                  identity={buildIdentityRows(data).filter(([label]) => !/^approv/i.test(label))}
                  stage1Fields={stages.find((x) => x.stage === 1)?.fields}
                  canAct={canAct('offleaseapproval') && approvalLower !== 'approved' && approvalLower !== 'rejected'}
                  onDone={() => { setStageForm(null); reload(); }}
                />
              ) : (
              <StageDetailModal
                inline
                key={stageForm.stageNumber}
                stageNumber={stageForm.stageNumber}
                containerNo={container}
                rowNum={data._rowNum || row}
                readOnly={stageForm.readOnly}
                identityOnly={stageForm.identityOnly}
                onClose={() => setStageForm(null)}
                onSaved={() => { setStageForm(null); reload(); }}
              />
              )}
            </>
          )}
          {!stageForm && tab === 'overview' && layoutVariant === 'phases' && (
            <section className={styles.panel}>
              <h3 className={styles.panelTitle}>Stage checklist</h3>
              <div className={styles.phases}>
                {PHASES.map((phase) => {
                  const steps = phase.keys.map((k) => ({ key: String(k), ...stepInfo(k) }));
                  const reached = steps.some((s) => s.tone !== 'future');
                  if (!reached) return null;
                  const doneCount = steps.filter((s) => s.tone === 'done').length;
                  const rejected = steps.some((s) => s.tone === 'rejected');
                  const budgetMs = phase.tatKeys.reduce((sum, tk) => sum + (PHASE_STEP_BUDGETS_MS[tk] || 0), 0);
                  return (
                    <div key={phase.n} className={styles.phase}>
                      <div className={styles.phaseHead}>
                        <span className={styles.phaseNum}>{phase.n}</span>
                        <span className={styles.phaseTitle}>{phase.title}</span>
                        <span className={styles.phaseBudget}>Budget {formatPhaseBudget(budgetMs)}</span>
                        <span className={`${styles.phaseBadge} ${rejected ? styles.badgeDanger : doneCount === steps.length ? styles.badgeDone : styles.badgeProgress}`}>
                          {rejected ? 'Rejected' : doneCount === steps.length ? 'COMPLETE' : `${doneCount} of ${steps.length}`}
                        </span>
                      </div>
                      <div className={styles.stepper}>
                        {steps.map((s, i) => (
                          <div key={s.key} className={`${styles.stepperCol} ${i > 0 && steps[i - 1].tone === 'done' ? styles.lineDone : ''}`}>
                            <span className={`${styles.stepperDot} ${styles[`dot${s.tone[0].toUpperCase()}${s.tone.slice(1)}`]}`} title={s.name}>
                              {s.tone === 'done' ? '✓' : s.tone === 'rejected' ? '✕' : s.short}
                            </span>
                            <span className={styles.stepperName}>{s.name}</span>
                            <span className={styles.stepperCaption}>{s.date ? formatActionTimestamp(s.date) : s.caption}</span>
                          </div>
                        ))}
                      </div>
                      <div className={styles.phaseCards}>
                        {phase.keys.flatMap((k) => renderPhaseCard(k))}
                      </div>
                    </div>
                  );
                })}
                {leftoverStages.some((s) => s.done || s.stage === currentNum) && (
                  <div className={styles.phase}>
                    <div className={styles.phaseHead}>
                      <span className={styles.phaseNum}>{PHASES.length + 1}</span>
                      <span className={styles.phaseTitle}>{leftoverStages[0]?.label || 'Payment Status'}</span>
                    </div>
                    <div className={styles.phaseCards}>
                      {leftoverStages.flatMap((s) => renderPhaseCard(s.stage))}
                    </div>
                  </div>
                )}
              </div>
            </section>
          )}

          {!stageForm && tab === 'overview' && layoutVariant !== 'phases' && (
            <section className={styles.panel}>
              <h3 className={styles.panelTitle}>Stage checklist</h3>
              <div className={styles.columns}>
                {COLUMNS.map((col) => {
                  const colStages = stages.filter((s) => (STAGE_COLUMN[s.stage] || 'ops') === col.key);
                  if (!colStages.length && col.key !== 'intimation') return null;
                  // impliedDone counts toward "done" here too — see
                  // OverviewCard's own effectivelyDone comment; otherwise this
                  // header count (e.g. "2/3 done") disagreed with the card
                  // right below it showing that same stage as Completed.
                  const done = colStages.filter((s) => s.done || s.impliedDone).length;
                  return (
                    <div key={col.key} className={`${styles.column} ${styles[col.tone]}`}>
                      <div className={styles.columnHead}>
                        <span>{col.label}</span>
                        <span className={styles.columnCount}>{done}/{colStages.length} done</span>
                      </div>
                      {colStages.flatMap((s) => {
                        const isCurrent = s.stage === currentNum;
                        /* Explicit request 2026-11-05 ("currentkly this its
                           stage 6 fir iske aage ke stage dikh ne bhi nhai
                           chhaiye hai" — once at Stage 6, stages AFTER it
                           shouldn't show at all), confirmed broader the same
                           day with a container still at Stage 1 showing
                           every later stage as an empty "Pending" card too
                           ("this stage in process stage 1 this is showing"):
                           a stage that hasn't been reached yet — not done,
                           not the current one — is left off the board
                           entirely now, for every stage, not shown as a
                           grayed placeholder. Only completed stages and the
                           single current one ever render. impliedDone stages
                           stay visible too (see OverviewCard's own
                           effectivelyDone comment) — hiding them would make
                           an already-satisfied stage vanish instead of
                           showing Completed. */
                        if (!s.done && !s.impliedDone && !isCurrent) return [];
                        const card = <OverviewCard key={s.stage} stage={s} isCurrent={isCurrent} onOpen={openStage} />;
                        if (s.stage !== SD_REFUNDS_INTERNAL) return [card];
                        // Same reasoning — 6A/6B/6C have nothing to approve
                        // until Stage 6 is actually done, so they stay off
                        // the board entirely until then rather than showing
                        // "No SD refund submitted yet."
                        if (!s.done) return [card];
                        // REWORKED 2026-10-07: HOD -> Accounts -> CEO. Stage
                        // 6C stays on the board even when this bill's amount
                        // doesn't call for CEO — explicit request: "stage
                        // remove mat karo, status skipped hoga" (don't remove
                        // the stage, show it Skipped instead).
                        // BUG FOUND AND FIXED 2026-11-04 (explicit spec:
                        // "Never skip CEO approval before Accounts approval
                        // is completed") — this used to show Skipped the
                        // moment ceoRequired was known false (the amount
                        // alone decides that, available immediately at
                        // submission, before Accounts has acted at all);
                        // live-confirmed showing 6C as Skipped while 6A was
                        // still Pending. ceoResolved (above) additionally
                        // requires accountsStatus === 'Approved' — until
                        // then this card falls through to its normal
                        // waiting/Pending state, same as 6B's own "Waiting
                        // for HOD approval first".
                        const ceoDone = ceoResolved(refund);
                        const ceoStatus = ceoDone ? 'Skipped' : refund?.ceoStatus;
                        const ceoRemarks = ceoDone ? (refund?.ceoRemarks || 'Amount to Pay is ₹1,00,000 or below — CEO approval not required.') : refund?.ceoRemarks;
                        return [
                          card,
                          <ApprovalCard key="6a" onOpen={() => openRefund('hod')} current={approvalCurrent === '6a'} id="stage-card-6a" label="Stage 6A" title="HOD approval" status={refund?.hodStatus} by={refund?.hodApprover} on={refund?.hodDate} remarks={refund?.hodRemarks} submitted={!!refund} />,
                          <ApprovalCard key="6b" onOpen={() => openRefund('accounts')} current={approvalCurrent === '6b'} id="stage-card-6b" label="Stage 6B" title="Accounts approval" status={refund?.accountsStatus} by={refund?.accountsApprover} on={refund?.accountsDate} remarks={refund?.accountsRemarks} submitted={!!refund} waiting={refund && !refundStageDone(refund.hodStatus) ? 'Waiting for HOD approval first.' : null} />,
                          <ApprovalCard key="6c" onOpen={() => openRefund('ceo')} current={approvalCurrent === '6c'} id="stage-card-6c" label="Stage 6C" title="CEO approval" status={ceoStatus} by={refund?.ceoApprover} on={refund?.ceoDate} remarks={ceoRemarks} submitted={!!refund} waiting={!ceoDone && refund && !refundStageDone(refund.accountsStatus) ? 'Waiting for Accounts approval first.' : null} />
                        ];
                      })}
                      {/* Same "hide until reached" rule as every other stage
                          card above — explicit follow-up 2026-11-05 ("this
                          is not show pls", pointing at the Gate card showing
                          while Stage 1 itself was still open): the gate only
                          becomes relevant once Stage 1 is actually done
                          (gatePending), or stays visible once it's been
                          decided either way (approvalLower). Hidden the rest
                          of the time instead of sitting there as a premature
                          "Pending" placeholder. */}
                      {col.key === 'intimation' && (gatePending || approvalLower === 'approved' || approvalLower === 'rejected') && (
                        <div id="gate-card" className={styles.cardLink} role="button" tabIndex={0} onClick={openGate} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openGate(); } }}><GateCard status={approvalLower} date={data.approvalDate} user={data.approvalUser} /></div>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {!stageForm && tab === 'history' && (
            <section className={styles.panel}>
              <h3 className={styles.panelTitle}>Container history</h3>
              <HistoryTable rows={history} />
            </section>
          )}

          {!stageForm && tab === 'stages' && (
            <section className={styles.panel}>
              <h3 className={styles.panelTitle}>Filled stage data</h3>
              {filledStages.length === 0 && <p className={styles.empty}>No stage has been completed yet.</p>}
              <div className={styles.stack}>
                {filledStages.flatMap((s) => {
                  const nodes = [];
                  if (estimateTotals && s.stage === 3) nodes.push(<EstimateSummaryTable key="est" totals={estimateTotals} />);
                  nodes.push(<FilledStageCard key={s.stage} stage={s} />);
                  return nodes;
                })}
              </div>
            </section>
          )}

          {!stageForm && tab === 'invoices' && (
            <section className={styles.panel}>
              <h3 className={styles.panelTitle}>Agreement &amp; PO documents</h3>
              <div className={styles.agreementRow}>
                <Cell label="Agreement PDF" value={agreementDocs ? renderCellValue(agreementDocs.agreementUrl) : '…'} />
                <Cell label="PO PDF" value={agreementDocs ? renderCellValue(agreementDocs.poPdfUrl) : '…'} />
              </div>
              {stageAttachments.length > 0 && (
                <>
                  <h3 className={styles.panelTitle}>Off-lease attachments</h3>
                  <div className={styles.tableWrap}>
                    <table className={styles.attachTable}>
                      <thead>
                        <tr><th>Stage</th><th>Document</th><th>File</th></tr>
                      </thead>
                      <tbody>
                        {stageAttachments.map((a) => (
                          <tr key={a.key}>
                            <td>{a.stageLabel}</td>
                            <td>{a.label}</td>
                            <td>{renderCellValue(a.value)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              )}
              {invoices ? <InvoicesSection invoices={invoices} /> : <p className={styles.empty}>No invoices for this record.</p>}
            </section>
          )}

          {!stageForm && tab === 'movements' && (
            <section className={styles.panel}>
              {movements || data.movementsError
                ? <MovementsSection movements={movements} error={data.movementsError} />
                : <p className={styles.empty}>This container has not been moved.</p>}
            </section>
          )}
        </div>

        <nav className={styles.stageRail} aria-label="Jump to stage">
          {stages.flatMap((s, i) => {
            const dot = (
              <button
                key={s.stage}
                type="button"
                title={s.label}
                className={`${styles.railDot} ${s.done ? styles.railDone : s.stage === currentNum ? styles.railCurrent : ''}`}
                onClick={() => openStage(s)}
              >
                {s.displayStage || 'R'}
              </button>
            );
            /* Stage 6A (HOD) / 6B (Accounts) / 6C (CEO) approve the SD Refund
               that Stage 6 (internal 11) raises. They are queue approvals on
               the Off-Lease page, not per-record forms, so their dots just
               bring up the SD Refunds card. Shown only to those who can act
               on them, same as the Off-Lease tabs. 6C's dot always stays on
               the rail — explicit request 2026-10-07 ("stage remove mat
               karo"): a bill whose amount doesn't call for CEO shows 'Skipped'
               there instead of disappearing. */
            /* Stage 4A (Inspection Approval) — explicit request 2026-12-02
               ("add the stage 4A yah bhi samjhe"), same "dot right after its
               own stage, reads that stage's own attached sub-object" shape
               as 6A/6B/6C below. s.inspectionApproval is attached directly
               to Stage 4's own entry by getOffLeaseContainerDetail (not a
               separate fetch) — {status, remark, user, timestamp}, status
               blank until Akash decides. Not a hard gate, so "current" here
               just means "Stage 4 itself is done and this is still
               unreviewed", not "nothing after this can proceed". */
            if (s.stage === 3) {
              const inspStatus = s.inspectionApproval?.status || '';
              const inspTone = inspStatus === 'Approved' ? styles.railDone
                : inspStatus === 'Sent Back' ? styles.railRejected
                  : (s.done && !inspStatus && !s.finalConfirmation?.viaMove) ? styles.railCurrent : '';
              const inspDot = (
                <button
                  key="inspApproval"
                  type="button"
                  title={`Stage 4A (Inspection Approval, Akash) — ${inspStatus || 'Pending'}`}
                  className={`${styles.railDot} ${inspTone}`}
                  onClick={() => setStageForm({
                    inspectionApproval: true,
                    label: 'Inspection Approval',
                    display: '4A',
                    status: inspStatus || 'Pending',
                    remark: s.inspectionApproval?.remark || '',
                    user: s.inspectionApproval?.user || '',
                    timestamp: s.inspectionApproval?.timestamp || '',
                    items: s.inspectionApproval?.items || []
                  })}
                >
                  4A
                </button>
              );
              /* Stage 4.5 (Final Confirmation) — explicit request 2026-12-04
                 ("stage 4.5 bhi yah satge add kardo ... mai ne craete table
                 bola tha woh dikh na chhaiye hai na"): a dot right after 4A,
                 read-only here (table itself is only editable from the
                 dashboard's FinalConfirmationQueue, per the earlier "Manual
                 tracking" decision), reading s.finalConfirmation attached by
                 getOffLeaseContainerDetail the same way s.inspectionApproval
                 is. */
              const fc = s.finalConfirmation || {};
              // Explicit follow-up 2026-12-04 ("jo autoapproed hua hai yah
              // jiska estimate nahi hai woh stsus autoapproval dikhao"):
              // Stage 4A's own "Auto — No Estimate/Technician Cost" outcome
              // has nothing for a human to have reviewed, so label it
              // "Auto Approval" here instead of a literal "Pending".
              const fcDisplayStatus = fc.status || (fc.autoApproved ? 'Auto Approval' : 'Pending');
              const fcTone = fc.status === 'Confirmed' ? styles.railDone
                : fc.status === 'Sent Back' ? styles.railRejected
                  : (inspStatus === 'Approved' || fc.pending) ? styles.railCurrent : '';
              const fcDot = (
                <button
                  key="finalConfirmation"
                  type="button"
                  title={`Stage 4.5 (Final Confirmation, Christopher) — ${fcDisplayStatus}`}
                  className={`${styles.railDot} ${fcTone}`}
                  onClick={() => setStageForm({
                    finalConfirmation: true,
                    label: 'Final Confirmation',
                    display: '4.5',
                    status: fcDisplayStatus,
                    remark: fc.remark || '',
                    user: fc.user || '',
                    timestamp: fc.timestamp || '',
                    table: fc.table || []
                  })}
                >
                  4.5
                </button>
              );
              return [dot, inspDot, fcDot];
            }
            if (s.stage === SD_REFUNDS_INTERNAL) {
              const dotDefs = [
                ['6A', 'hod', 'HOD', refund?.hodStatus],
                ['6B', 'accounts', 'Accounts', refund?.accountsStatus],
                ['6C', 'ceo', 'CEO', ceoResolved(refund) ? 'Skipped' : refund?.ceoStatus]
              ];
              const extra = dotDefs.map(([label, which, who, status]) => (
                  <button
                    key={label}
                    type="button"
                    title={`Stage ${label} (${who}) — ${status || 'Pending'}`}
                    className={`${styles.railDot} ${status === 'Approved' || status === 'Skipped' ? styles.railDone : status === 'Rejected' || status === 'Sent Back' ? styles.railRejected : approvalCurrent === label.toLowerCase() ? styles.railCurrent : ''}`}
                    onClick={() => openRefund(which)}
                  >
                    {label}
                  </button>
                ));
              return [dot, ...extra];
            }
            if (i !== 0) return [dot];
            /* The approval gate sits between the first and second stage, same
               as on the cards. It has no form, so its dot shows the Overview
               and scrolls to the gate card. */
            const gateTone = approvalLower === 'approved' ? styles.railDone : approvalLower === 'rejected' ? styles.railRejected : gatePending ? styles.railCurrent : '';
            return [dot, (
              <button
                key="gate"
                type="button"
                title="Intimation Approval"
                className={`${styles.railDot} ${gateTone}`}
                onClick={openGate}
              >
                1A
              </button>
            )];
          })}
        </nav>

        <aside className={styles.rail}>
          {sentBackNote && (
            <section className={`${styles.panel} ${styles.sentBackPanel}`}>
              <h3 className={styles.panelTitle}>Sent Back to Stage 1</h3>
              <p className={styles.sentBackText}>{sentBackNote}</p>
              <span className={styles.meta}>
                {latestSentBack?.at
                  ? ['Sent back ' + formatActionTimestamp(latestSentBack.at), latestSentBack.by].filter(Boolean).join(' · ')
                  : 'Sent-back time was not recorded (older send-back)'}
              </span>
            </section>
          )}

          <section className={styles.panel}>
            <h3 className={styles.panelTitle}>Remarks · {remarks?.length ?? 0}</h3>
            {(remarks || []).slice(0, 5).map((r) => (
              <div key={r.id} className={styles.remark}>
                <span dangerouslySetInnerHTML={{ __html: r.html }} />
                <span className={styles.meta}>{[formatActionTimestamp(r.timestamp), r.enteredBy].filter(Boolean).join(' · ')}</span>
              </div>
            ))}
            {remarks?.length === 0 && <p className={styles.empty}>No remarks yet.</p>}
          </section>

          <section className={styles.panel}>
            <h3 className={styles.panelTitle}>Activity timeline</h3>
            {timeline.length === 0 && <p className={styles.empty}>Nothing recorded yet.</p>}
            {timeline.map((r, i) => {
              if (r.sentBack) {
                return (
                  <div key={`sb-${i}`} className={styles.activity}>
                    <span className={`${styles.dot} ${styles.dotSentBack}`} />
                    <div>
                      <div className={styles.actTitle}>Sent back · {r.reason || 'Send back'}</div>
                      {(r.fromStage || r.toStage) && (
                        <div className={styles.meta}>{[r.fromStage, r.toStage].filter(Boolean).join(' → ')}</div>
                      )}
                      <div className={styles.meta}>
                        {['Sent back ' + formatActionTimestamp(r.at), r.by].filter(Boolean).join(' · ')}
                      </div>
                    </div>
                  </div>
                );
              }
              const entered = tatEntryText(r.tat);
              /* The dot was hard-coded green. Now that a stage appears as
                 soon as it is ENTERED, a green dot on the stage still being
                 worked on would claim it was finished — it stays amber until
                 that stage has its own submission stamp. */
              return (
                <div key={i} className={styles.activity}>
                  <span className={`${styles.dot} ${r.on ? '' : styles.dotOpen}`} />
                  <div>
                    <div className={styles.actTitle}>{r.stage} · {r.name}</div>
                    {entered && <div className={styles.meta}>Entered {entered}</div>}
                    <div className={styles.meta}>
                      {r.on
                        ? ['Submitted ' + r.on, r.by].filter(Boolean).join(' · ')
                        : (r.status && r.status !== 'Pending' ? r.status : 'Not submitted yet')}
                    </div>
                  </div>
                </div>
              );
            })}
          </section>
        </aside>
      </div>
    </div>
  );
}

function Cell({ label, value, sub, tone }) {
  return (
    <div className={`${styles.cell} ${tone === 'stage' ? styles.cellStage : ''}`}>
      <span className={styles.cellLabel}>{label}</span>
      <span className={styles.cellValue}>{value || '—'}</span>
      {sub ? <span className={styles.cellSub}>{sub}</span> : null}
    </div>
  );
}

/** One checklist-style card per stage: status, who/when, and a short field preview. */
function OverviewCard({ stage: s, isCurrent, onOpen }) {
  /* impliedDone (backend's getOffLeaseContainerDetail) — a LATER stage
     already has real data, so this one must have happened too even though
     its own status column was never filled (e.g. a Move To Stage jump
     bypassed it). Shown as Completed, same as a genuinely `done` stage —
     see currentNum's own doc comment above for the matching "current stage"
     fix this pairs with. Not made clickable/editable: there's no real
     per-stage data to show or edit here, only the inference that it must
     be done. */
  const effectivelyDone = s.done || s.impliedDone;
  const clickable = s.done || isCurrent;
  const tone = effectivelyDone ? styles.cDone : isCurrent ? styles.cCurrent : styles.cLocked;
  const preview = (s.fields || []).slice(0, 4);
  return (
    <div
      id={`stage-card-${s.stage}`}
      className={`${styles.card} ${tone} ${clickable ? styles.cardLink : ''}`}
      role={clickable ? 'button' : undefined}
      tabIndex={clickable ? 0 : undefined}
      onClick={clickable ? () => onOpen(s) : undefined}
      onKeyDown={clickable ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(s); } } : undefined}
    >
      <div className={styles.cardHead}>
        <span className={styles.cardNum}>{s.displayStage ? `Stage ${s.displayStage}` : 'Retired'}</span>
        <span className={styles.cardTitle}>{s.label}</span>
        <span className={styles.cardStatus}>{s.skipped ? 'Skipped' : effectivelyDone ? 'Completed' : isCurrent ? 'In progress' : 'Pending'}</span>
      </div>
      {s.done && (
        <div className={styles.meta}>{formatActionTimestamp(s.timestamp)}{s.user ? ` · ${s.user}` : ''}</div>
      )}
      {preview.map((f) => (
        <div key={f.label} className={styles.row}>
          <span className={styles.rowLabel}>{f.label}</span>
          <span className={styles.rowValue}>{renderCellValue(f.value)}</span>
        </div>
      ))}
    </div>
  );
}

/** Stage 6A (HOD) / 6B (CEO): the approval decisions on this record's SD Refund.
 *  Read-only here — the deciding happens on the Off-Lease 6A / 6B tabs. */
function ApprovalCard({ id, label, title, status, by, on, remarks, submitted, waiting, current, onOpen }) {
  const state = status === 'Approved' ? 'Approved' : status === 'Rejected' ? 'Rejected' : status === 'Sent Back' ? 'Sent Back' : status === 'Skipped' ? 'Skipped' : 'Pending';
  const tone = state === 'Approved' || state === 'Skipped' ? styles.cDone : state === 'Rejected' || state === 'Sent Back' ? styles.cRejected : current ? styles.cCurrent : styles.cLocked;
  return (
    <div
      id={id}
      className={`${styles.card} ${tone} ${styles.cardLink}`}
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(); } }}
    >
      <div className={styles.cardHead}>
        <span className={styles.cardNum}>{label}</span>
        <span className={styles.cardTitle}>{title}</span>
        <span className={styles.cardStatus}>{state}</span>
      </div>
      {!submitted && <div className={styles.meta}>No SD refund submitted yet.</div>}
      {submitted && state === 'Pending' && (
        // BUG FOUND AND FIXED 2026-11-04: this text used to be hardcoded to
        // "Waiting for HOD approval first." regardless of which card it was
        // on — harmless while only 6B ever passed `waiting`, but wrong the
        // moment 6C started passing it too (it's waiting on Accounts, not
        // HOD). `waiting` is now the actual message string (or falsy), not
        // a plain boolean — see 6B/6C's own call sites.
        <div className={styles.meta}>{waiting || 'Awaiting decision.'}</div>
      )}
      {(by || on) && <div className={styles.meta}>{[on, by].filter(Boolean).join(' · ')}</div>}
      {remarks && (
        <div className={styles.row}>
          <span className={styles.rowLabel}>Remarks</span>
          <span className={styles.rowValue}>{remarks}</span>
        </div>
      )}
    </div>
  );
}

/**
 * Stage 4.5 (Final Confirmation), editable directly on the record page —
 * explicit follow-up 2026-12-04 ("same open this insdie the stge 4.5"):
 * mirrors FinalConfirmationQueue.jsx's own FinalConfirmationRow body
 * (same table shape, Save Table action, Confirm/Send Back), just scoped to
 * this one container and fed by the stage-rail dot instead of a queue list.
 * `status !== ''` (already decided) renders read-only, same as that queue's
 * "Send Back Pending" tab.
 */
function FinalConfirmationRecordPanel({ stageForm, container, rowNum, onDone }) {
  // 'Pending' and 'Auto Approval' (the no-estimate Stage 4A outcome, which
  // still needs a human Confirm/Send Back decision here) are both actionable;
  // only a real decided outcome ('Confirmed'/'Sent Back') is read-only.
  const readOnly = stageForm.status === 'Confirmed' || stageForm.status === 'Sent Back';
  const { canAct } = usePermission();
  const canTick = canAct('offleasefinalconfirmation');
  const canAccounts = canTick || canAct('offlease12');
  const [table, setTable] = useState(() => (stageForm.table || []).map((row) => ({ ...row })));
  const [remarks, setRemarks] = useState('');
  const [busy, setBusy] = useState(false);
  const [tableBusy, setTableBusy] = useState(false);
  const [tableSaved, setTableSaved] = useState(false);
  const [error, setError] = useState('');

  const setTableField = (i, field, value) => {
    setTableSaved(false);
    setTable((prev) => prev.map((row, idx) => (idx === i ? { ...row, [field]: value } : row)));
  };

  const uploadFileFor = async (i, field, file) => {
    try {
      const url = await uploadStageFile(file);
      setTableField(i, field, url);
    } catch (e) {
      setError(apiErrorMessage(e));
    }
  };

  /* Tick / invoice upload / Payment Received save at once: the tick is what
     mails Accounts, and Accounts should not have to find Save Table. */
  const commit = (i, patch) => {
    const next = table.map((row, idx) => (idx === i ? { ...row, ...patch } : row));
    setTable(next);
    return saveTable(next);
  };
  const uploadInvoiceFor = async (i, file) => {
    try {
      const url = await uploadStageFile(file);
      await commit(i, { invoiceFileUrl: url });
    } catch (e) {
      setError(apiErrorMessage(e));
    }
  };
  const blockers = invoiceBlockers(table);

  const saveTable = async (tableToSave = table) => {
    setTableBusy(true);
    setError('');
    try {
      const saved = await saveFinalConfirmationTableData(container, tableToSave, rowNum);
      // The server stamps who/when a box was ticked and, a moment later, whether the mail went out.
      if (saved?.table) setTable((prev) => mergeInvoiceStamps(prev, saved.table));
      if ((saved?.table || []).some((x) => x.invoiceMailStatus === 'Sending…')) {
        for (const ms of [4000, 12000]) {
          setTimeout(() => {
            fetchFinalConfirmationTable(container, rowNum).then((t) => setTable((prev) => mergeInvoiceStamps(prev, t))).catch(() => {});
          }, ms);
        }
      }
      setTableSaved(true);
    } catch (e) {
      setError(apiErrorMessage(e));
    } finally {
      setTableBusy(false);
    }
  };

  const decide = async (status) => {
    setBusy(true);
    setError('');
    try {
      const result = await decideFinalConfirmation(container, status, remarks, rowNum);
      if (result === 'ALREADY_PROCESSED') { setError('This one was already decided.'); setBusy(false); return; }
      onDone();
    } catch (e) {
      setError(apiErrorMessage(e));
      setBusy(false);
    }
  };

  return (
    <div className={styles.panel}>
      <p>
        <strong>Status:</strong> {stageForm.status}
        {stageForm.user ? ` · ${stageForm.user}` : ''}
        {stageForm.timestamp ? ` · ${stageForm.timestamp}` : ''}
      </p>
      {stageForm.remark && <p><strong>Remark:</strong> {stageForm.remark}</p>}

      {table.length === 0 ? (
        <p className={styles.hintText}>Nothing here yet — reached once Stage 4A (Akash Sir) approves.</p>
      ) : (
        <>
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>All</th>
                  <th>Amount</th>
                  <th>Client Emails Send</th>
                  <th>Client Approval</th>
                  <th>File Upload</th>
                  <th>Invoice</th>
                </tr>
              </thead>
              <tbody>
                {table.map((row, i) => (
                  <tr key={row.key}>
                    <td>{row.label}</td>
                    <td>
                      {readOnly
                        ? (row.amount || '—')
                        : <input type="number" step="0.01" value={row.amount} onChange={(e) => setTableField(i, 'amount', e.target.value)} onWheel={(e) => e.target.blur()} />}
                    </td>
                    <td>{row.key !== 'repairEstimate' ? '—' : (<>
                      {readOnly
                        ? (row.clientEmailSent || '—')
                        : (
                          <select value={row.clientEmailSent} onChange={(e) => setTableField(i, 'clientEmailSent', e.target.value)}>
                            <option value="">—</option>
                            <option value="Yes">Yes</option>
                            <option value="No">No</option>
                          </select>
                        )}
                    </>)}</td>
                    <td>{row.key !== 'repairEstimate' ? '—' : (<>
                      {readOnly
                        ? (row.clientApproval || '—')
                        : (
                          <select value={row.clientApproval} onChange={(e) => { setTableField(i, 'clientApproval', e.target.value); setTableField(i, 'invoiceRaised', false); }}>
                            <option value="">—</option>
                            <option value="Yes">Yes</option>
                            <option value="No">No</option>
                          </select>
                        )}
                    </>)}</td>
                    <td>{row.key !== 'repairEstimate' ? '—' : (<>
                      {row.fileUrl && <div>{renderCellValue(row.fileUrl)}</div>}
                      {!readOnly && (
                        <FileUpload
                          label={row.fileUrl ? 'Replace file' : 'Upload file'}
                          onSelected={(file) => uploadFileFor(i, 'fileUrl', file)}
                        />
                      )}
                    </>)}</td>
                    <td>
                      <InvoiceCell row={row} i={i} readOnly={readOnly} canTick={canTick} commit={commit} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <AccountsInvoicePanel table={table} readOnly={readOnly} canAccounts={canAccounts} commit={commit} onUpload={uploadInvoiceFor} />

          {!readOnly && (
            <div className={styles.actions} style={{ justifyContent: 'flex-start' }}>
              <Button size="sm" variant="secondary" loading={tableBusy} onClick={saveTable}>
                {tableSaved ? 'Saved' : 'Save Table'}
              </Button>
            </div>
          )}

          {!readOnly && (
            <>
              <label className={styles.field}>
                <span className={styles.label}>Remarks (optional)</span>
                <textarea rows={2} value={remarks} onChange={(e) => setRemarks(e.target.value)} />
              </label>

              {error && <p className={styles.error}>{error}</p>}

              {blockers.length > 0 && <p className={styles.hintText}>Waiting for Accounts — {blockers.join("; ")}</p>}
              <div className={styles.actions}>
                <Button variant="secondary" disabled={busy} onClick={() => decide('Rejected')}>Send Back</Button>
                <Button variant="primary" loading={busy} disabled={blockers.length > 0} onClick={() => decide('Approved')}>Confirm</Button>
              </div>
            </>
          )}
          {readOnly && error && <p className={styles.error}>{error}</p>}
        </>
      )}
    </div>
  );
}

/**
 * Stage 4A, editable directly on the record page — explicit follow-up
 * 2026-12-02 ("option do deo ki mai one col rahega image bhi rahega woh
 * image and na ceo col bhi rahega ki yah apna amount type kar sakte"):
 * Akash needs the Photo column AND a typeable amount column here too, not
 * just a read-only view pointing him at the dashboard's own Stage 4A queue
 * (InspectionApprovalQueue.jsx). Same editable table + Approve/Reject
 * shape as that queue, just scoped to this one container; `key={container}`
 * on the caller's side isn't needed since this component owns its own
 * local `items` state seeded once from `stageForm.items` via useState's
 * lazy initializer (stageForm is a fresh object every time the 4A dot is
 * clicked, so remounting isn't required — React only reuses this instance
 * across stageForm reference changes if the parent doesn't change `key`,
 * which it doesn't here, but a fresh stageForm comes from a NEW dot click
 * while the previous instance closes first, so this is safe).
 */
function InspectionApprovalRecordPanel({ stageForm, container, rowNum, estimateTotals, onDone }) {
  const [items, setItems] = useState(() => (stageForm.items || []).map((it) => ({ ...it })));
  const [remarks, setRemarks] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const seededCount = (stageForm.items || []).length;
  /* A decided record is history, not a form — see
     isInspectionApprovalDecided for why the buttons could not work
     anyway. The table stays on screen, read-only, because what was
     approved is exactly what someone opening this panel came to see. */
  const decided = isInspectionApprovalDecided(stageForm.status);
  const setItemField = (i, field, value) => setItems((prev) => prev.map((it, idx) => (idx === i ? { ...it, [field]: value } : it)));
  const addItem = () => setItems((prev) => [...prev, { section: 'Additional', item: '', status: '', originalEstimate: '', photo: '', akashAmount: '', remark: '' }]);
  const removeItem = (i) => setItems((prev) => prev.filter((_, idx) => idx !== i));

  const decide = async (status) => {
    setBusy(true);
    setError('');
    try {
      const result = await decideInspectionApproval(container, status, remarks, items, rowNum);
      if (result === 'ALREADY_PROCESSED') { setError('This one was already decided.'); setBusy(false); return; }
      onDone();
    } catch (e) {
      setError(apiErrorMessage(e));
      setBusy(false);
    }
  };

  if (items.length === 0) {
    return (
      <div className={styles.panel}>
        <p>
          <strong>Status:</strong> {stageForm.status}
          {stageForm.user ? ` · ${stageForm.user}` : ''}
          {stageForm.timestamp ? ` · ${stageForm.timestamp}` : ''}
        </p>
        {stageForm.remark && <p><strong>Remark:</strong> {stageForm.remark}</p>}
        {estimateTotals && <EstimateSummaryTable totals={estimateTotals} />}
        <p className={styles.hintText}>Nothing to review yet — Stage 4's checklist has no priced items.</p>
      </div>
    );
  }

  return (
    <div className={styles.panel}>
      <p>
        <strong>Status:</strong> {stageForm.status}
        {stageForm.user ? ` · ${stageForm.user}` : ''}
        {stageForm.timestamp ? ` · ${stageForm.timestamp}` : ''}
      </p>
      {stageForm.remark && <p><strong>Remark:</strong> {stageForm.remark}</p>}

      <div className={styles.tableWrap}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th>Section</th>
              <th>Item</th>
              <th>Status</th>
              <th>Original Estimate</th>
              <th>Photo</th>
              <th>CEO Approval</th>
              {/* Final Amount — explicit request 2026-12-07. Leaving the
                  Akash cell blank does NOT zero the line: the inspector's
                  original estimate is what carries forward (same rule
                  _olApprovedInspectionTotal uses on the server). Showing it
                  live here is what makes that visible while reviewing,
                  instead of only after submit. */}
              <th>Final Amount</th>
              <th>Remark</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {items.map((it, i) => (
              <tr key={i}>
                <td>{it.section || '—'}</td>
                <td>
                  {decided || i < seededCount
                    ? (it.item || '—')
                    : <input type="text" value={it.item} onChange={(e) => setItemField(i, 'item', e.target.value)} placeholder="New item name" />}
                </td>
                <td>
                  {i < seededCount
                    ? (() => {
                        const st = String(it.status).toLowerCase();
                        const tone = st === 'damage' ? styles.statusDamage : st === 'good' ? styles.statusGood : null;
                        return tone ? <span className={`${styles.statusPill} ${tone}`}>{it.status}</span> : (it.status || '—');
                      })()
                    : '—'}
                </td>
                <td>{it.originalEstimate || '—'}</td>
                <td>{it.photo ? renderCellValue(it.photo) : '—'}</td>
                <td>
                  {/* onWheel blur — see the same fix on StageDetailModal's own
                      number field (explicit request 2026-10-29, "not scolling
                      amout increse and descre"). Missed on this grid at the
                      time and re-reported 2026-12-07 with a live case: a row
                      Sitaram had costed at 3000 came back as -0.1 because the
                      wheel scrolled over the focused cell during review. */}
                  {decided
                    ? (it.akashAmount === '' || it.akashAmount == null ? '—' : it.akashAmount)
                    : <input type="number" step="0.01" value={it.akashAmount} onChange={(e) => setItemField(i, 'akashAmount', e.target.value)} onWheel={(e) => e.target.blur()} />}
                </td>
                <td>{finalAmountOf(it)}</td>
                <td>
                  {decided
                    ? (it.remark || '—')
                    : <input type="text" value={it.remark} onChange={(e) => setItemField(i, 'remark', e.target.value)} />}
                </td>
                <td>
                  {!decided && i >= seededCount && (
                    <button type="button" className={styles.removeBtn} onClick={() => removeItem(i)} aria-label="Remove item">✕</button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!decided && (
        <>
          <Button size="sm" variant="secondary" onClick={addItem}>+ Add item</Button>

          <label className={styles.field}>
            <span className={styles.label}>Remarks (optional)</span>
            <textarea rows={2} value={remarks} onChange={(e) => setRemarks(e.target.value)} />
          </label>

          {error && <p className={styles.error}>{error}</p>}

          <div className={styles.actions}>
            <Button variant="secondary" disabled={busy} onClick={() => decide('Rejected')}>Send Back</Button>
            <Button variant="primary" loading={busy} onClick={() => decide('Approved')}>Approve</Button>
          </div>
        </>
      )}
    </div>
  );
}
