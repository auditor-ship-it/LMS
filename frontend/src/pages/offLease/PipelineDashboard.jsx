import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { StatCard, Card, Button, SearchBar, FilterBar, ErrorState, EmptyState, Modal } from '../../components/ui/index.js';
import { SkeletonTable } from '../../components/ui/Skeleton.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { usePolling } from '../../hooks/usePolling.js';
import { useAutoRefresh } from '../../hooks/useAutoRefresh.js';
import { useDebouncedValue } from '../../hooks/useDebouncedValue.js';
import { fetchOffLeaseDashboard } from '../../services/offLease.service.js';
import { fetchRefunds } from '../../services/refunds.service.js';
import { getOffLeaseTatReport, stampBillingMultiple } from '../../api/offlease.api.js';
import { usePermission } from '../../hooks/usePermission.js';
import { STAGES } from '../../constants/stages.js';
import { ROUTES } from '../../constants/routes.js';
import { toDate } from '../../utils/formatDateTime.js';
import { apiErrorMessage } from '../../shared/auth/index.js';
import { submitStage } from '../../services/stage.service.js';
import { settleSequentially, describeBulkFailures } from '../../utils/bulkRenewalSubmit.js';
import { STAGE_FIELDS } from '../stages/stageFields.js';
import { BulkStage5Modal } from '../stages/BulkStage5Modal.jsx';
import { Highlight } from './Highlight.jsx';
import { OrderBookView, matchRefundAndTat, statusOf, currentTatStage } from './OrderBookView.jsx';
import { BulkRefundModal } from './BulkRefundModal.jsx';
import { ContainerDetailModal } from './ContainerDetailModal.jsx';
import styles from './PipelineDashboard.module.css';

/** Internal stage number driving the "SD Refunds" KPI card/filter — same key
 *  STAGE_GROUPS' own group 3 uses. Bulk-select only makes sense scoped to
 *  this stage's own form (see BulkRefundModal). */
const SD_REFUNDS_STAGE_KEY = 11;
/** Same idea, for "Final Billing" — explicit request 2026-11-14 ("stage 5
 *  mai multiple slect ka option nahi hai"): the checkbox column and bulk bar
 *  also activate under this filter, driving BulkStage5Modal instead of the
 *  SD Refund one. */
const FINAL_BILLING_STAGE_KEY = 5;

const STAGE_ICONS = { 1: 'inbox', 2: 'container', 3: 'search', 4: 'edit', 5: 'list', 6: 'container', 7: 'check-circle', 8: 'lock', 11: 'inbox', 12: 'check-circle' };

/** View 2's Delay column shows whole days only ("121d 0h Delay (ongoing)" ->
 *  "121d Delay (ongoing)"; a delay under a day reads "<1d Delay"). "On Time"
 *  and blank labels are left as they are. */
function delayInDays(label) {
  const text = String(label || '').trim();
  if (!text) return text;
  const m = text.match(/^(\d+)d\b/);
  const rest = text.replace(/^[\dhdm\s]+/, '');
  if (m) return `${m[1]}d${rest ? ` ${rest}` : ''}`;
  if (/^\d+[hm]\b/.test(text)) return `<1d${rest ? ` ${rest}` : ''}`;
  return text;
}

/** Plain text from a remark's stored HTML (RichTextEditor output) — same
 *  "Main hold-up" column, one line, no markup. */
function stripHtml(html) {
  if (!html) return '';
  const div = document.createElement('div');
  div.innerHTML = html;
  return (div.textContent || '').trim();
}

/** "Main hold-up" — the record's own running remark (RemarkCell's data,
 *  already bulk-loaded on every dashboard item) when there is one; the Sent
 *  Back note when there isn't but this record has one; otherwise just the
 *  current stage's own name, so the column is never blank even for a record
 *  nobody has written anything about yet. Real data only — no invented
 *  "hold-up reason" field exists in Off-Lease, unlike the reference table's
 *  own app. */
function holdUpFor(it, status) {
  const remark = stripHtml(it.remarkHtml);
  if (remark) return remark;
  const stage1 = it.stages?.find((s) => s.stage === 1);
  if (!stage1?.done && stage1?.remark) return stage1.remark;
  return status.label;
}

/* The fixed per-stage TAT budget (target, not a computed average) — mirrors
   offLeaseTatTracking.service.js's own TAT_BUDGETS_MS exactly (1 Day / 3
   Hours / 7 Days / ... — see that file's own spec comment), shown on the
   TAT Tracking page's own Stage/TAT reference table. Explicit follow-up
   2026-11-05 ("not avg tat time... this add and dirct count", pointing at
   that exact table): the group scorecards below should sum THESE fixed
   targets, not an average computed from real completed records (which can
   be sparse/noisy, or simply absent for a group nothing has finished yet).
   A plain constant here, not fetched — these values don't change per
   request, same reasoning TAT_KEY_BY_INTERNAL is duplicated in
   OrderBookView.jsx rather than round-tripped from the backend. */
const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const TAT_BUDGETS_MS = {
  '1': 1 * DAY, '1A': 3 * HOUR, '2': 7 * DAY,
  '3': 2 * HOUR, '4': 3 * HOUR,
  // Added 2026-12-11 with the backend's own budgets — see TAT_BUDGETS_MS there.
  '4A': 3 * HOUR, '4.5': 1 * DAY, '1.1': 2 * HOUR,
  '5': 3 * HOUR,
  '6': 3 * DAY, '6A': 2 * HOUR, '6B': 2 * HOUR, '6C': 2 * HOUR,
  '7': 4 * DAY
};

/* Explicit request 2026-11-05 ("NEW SCORCRAD FOR DIFFIEND STAGE 1 INTIMATION
   TO TRANSPORT... STAGE 2 PICK UP INSEPCETION TO BILLING... STAGE THREE
   STAGE SD REFUNDS"): three rolled-up summary cards on top of the existing
   granular per-stage row below — each one groups several of those stages'
   own `stageFilter` keys (see toggleFilter/matchesStageKey) under one
   number and one click target, for a reader who wants the 3-phase shape of
   the pipeline rather than reading all 11+ individual cards. The granular
   row stays exactly as it was; this is additive, not a replacement. */
/* tatKeys: this group's own TAT_KEY_BY_INTERNAL-equivalent sequence
   (OrderBookView.jsx's own mapping — 1->'1', approval gate->'1A', 6
   (Transportation)->'2', 7 (Gate In)->'3', 3 (Inspection)->'4', 5 (Final
   Billing)->'5', 11 (SD Refunds)->'6', hod/accounts/ceo->'6A'/'6B'/'6C'),
   in pipeline order first to last — used below to compute each group's own
   average completed TAT (entry into the first stage to actual completion of
   the last one actually reached, per offLeaseTatTracking.service.js's own
   per-stage entryAt/actualAt). */
/* tint: explicit follow-up 2026-11-05 ("different color") — the 3 cards all
   read as one indistinguishable blue block otherwise; one distinct, non-
   status tint per group (StatCard.module.css's own palette — navy/amber/
   approval are the three already used elsewhere for plain categorization,
   not success/warn/error, which carry a done/bad meaning these groups don't
   have). */
const STAGE_GROUPS = {
  1: { label: 'Stage 1 · Intimation to Transportation', icon: 'inbox', keys: [1, 'approval', 6], tatKeys: ['1', '1A', '2'], tint: 'navy' },
  2: { label: 'Stage 2 · Inspection to Billing', icon: 'list', keys: [7, 3, 5], tatKeys: ['3', '4', '5'], tint: 'amber' },
  3: { label: 'Stage 3 · SD Refunds', icon: 'check-circle', keys: [11, 'hod', 'accounts', 'ceo'], tatKeys: ['6', '6A', '6B', '6C'], tint: 'approval' }
};

/**
 * Off-Lease pipeline overview — KPI counts + every active container's
 * current stage in one table, mirroring the "Pending Approval"/"Stage N"
 * tabs' data (GET /offlease/dashboard, offlease.service.js's
 * getOffLeaseDashboardData) rather than duplicating any write logic here.
 * Clicking "Open"/"Approve" jumps to the tab that actually owns the action —
 * this page is a map of where things are, not a new place to act on them.
 */
/* Two presentations of the SAME /offlease/dashboard response — View 1 reads
   like an order book (one block per record, pipeline as a chip strip), View 2
   is the compact table. Neither refetches when you switch; the choice is
   presentation only. */
const VIEWS = [
  { key: 'book', label: 'View 1' },
  { key: 'table', label: 'View 2' }
];

/** ms -> "Xd Yh", same style this app's own delayLabel strings already use
 *  (offLeaseTatTracking.service.js) — no existing frontend formatter for a
 *  plain duration, so a small one-off here rather than reusing a backend
 *  string built for a single record's delay. */
function formatDurationMs(ms) {
  const totalHours = Math.round(ms / 3600000);
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  // Drops a zero unit (a single budget value is always clean days-only or
  // hours-only — see TAT_BUDGETS_MS — so "0d 3h" would just be noise); a
  // summed total that genuinely spans both keeps both.
  if (days && hours) return `${days}d ${hours}h`;
  if (days) return `${days}d`;
  return `${hours}h`;
}

/* Record fields the dashboard search looks through. */
const SEARCH_FIELDS = [
  'container', 'leaseId', 'clientName', 'clientCode', 'location', 'size', 'type',
  'raisedBy', 'deployedDate', 'validUpto', 'intimationDate'
];

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** "YYYY-MM" — sorts correctly as a plain string, which a "Month Year" label doesn't. */
const monthKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;

export function PipelineDashboard({ onOpenTab }) {
  const navigate = useNavigate();
  const { canAct } = usePermission();
  const { data, loading, error, reload } = useAsync(fetchOffLeaseDashboard, []);
  // Same background-eligibility catch as StagePageBase — see usePolling's doc comment.
  usePolling(() => reload({ silent: true }));
  useAutoRefresh('off-lease', () => reload({ silent: true }));
  /* Stage 6A (HOD) / 6B (Accounts) / 6C (CEO) scorecards — explicit request
     2026-10-05, reworked 2026-10-07 to insert Accounts and make CEO
     conditional on amount. SD Refunds is a separate backend system entirely
     (own sheet, own currentStage field — see refunds.service.js's own header
     comment), so this is its own fetch, not part of kpis.byStage above. Only
     fetched at all if the caller can act on at least one of the three, same
     gate the cards themselves use below. */
  const canSeeRefundApprovals = canAct('refundsApprovalHod') || canAct('refundsApprovalAccounts') || canAct('refundsApprovalCeo');
  const { data: refundsData, reload: reloadRefunds } = useAsync(
    () => (canSeeRefundApprovals ? fetchRefunds() : Promise.resolve({ data: [] })),
    [canSeeRefundApprovals]
  );
  usePolling(() => reloadRefunds({ silent: true }));
  const refundRows = refundsData?.data || [];
  const hodPendingCount = refundRows.filter((r) => r.currentStage === 'hod').length;
  const accountsPendingCount = refundRows.filter((r) => r.currentStage === 'accounts').length;
  const ceoPendingCount = refundRows.filter((r) => r.currentStage === 'ceo').length;
  /* Entry/Delay per stage, shown in each chip's hover tooltip — explicit
     request 2026-11-04 ("now this is stage show stage wise entry stage and
     show dely only"): same engine the TAT Tracking page and Container
     History use (offLeaseTatTracking.service.js), fetched once here (no
     container filter = every record) rather than re-deriving the
     computation in the frontend. Not gated behind a permission, same as the
     chips themselves. */
  const { data: tatData } = useAsync(() => getOffLeaseTatReport(), []);
  const tatRecords = tatData?.records || [];
  const [search, setSearch] = useState('');
  const [view, setView] = useState('book');
  // Opens the record's full stage history on its own page (not a modal).
  // `viewMode` ('phases') is passed ONLY from View 2's row click below — View
  // 1's own cards (onOpenRecord={openRecord}, one arg) leave it undefined, so
  // they keep landing on the original Overview layout, unchanged. See
  // ContainerDetailPage.jsx's PHASES doc comment for the other half of this.
  const openRecord = (rec, viewMode) => {
    const q = new URLSearchParams({ container: rec.container });
    if (rec.leaseId) q.set('leaseId', rec.leaseId);
    if (rec._rowNum) q.set('row', String(rec._rowNum));
    if (viewMode) q.set('view', viewMode);
    navigate(`${ROUTES.OFF_LEASE_RECORD}?${q}`);
  };
  /* null = no filter; otherwise one internal stage number, 'approval' or
     'done' — single-select. Was briefly multi-select (explicit request
     2026-11-10), REVERTED 2026-11-13 (explicit request, "filter multiple
     select nahi hona chahiye hai" — back to one filter at a time). */
  const [stageFilter, setStageFilter] = useState(null);
  /* "Payment Done & Closure" popup (request 2026-12-29): the Stage 8 scorecard
     left the stage row; those records now open from one button at the top. */
  const [pdOpen, setPdOpen] = useState(false);
  const [pdSearch, setPdSearch] = useState('');
  const [pdRecord, setPdRecord] = useState(null); // { container, leaseId } | null
  /* null, or a STAGE_GROUPS key (1/2/3) — mutually exclusive with stageFilter
     (see toggleFilter/toggleGroupFilter, both clear the other). */
  const [groupFilter, setGroupFilter] = useState(null);
  /* '' = every month; otherwise a "YYYY-MM" key (monthKey) — explicit request
     2026-09-23, grouped on `intimationDate` (Off-Lease Intimation Date — when
     the request was actually raised). BUG FOUND AND FIXED the same day: this
     first shipped grouped on "OL Date" instead, which is a forward-looking
     TARGET completion date entered on Stage 1's own form (same value as that
     record's own Final Billing Date) — a record raised in September could
     show up under "October" simply because that's the date someone typed as
     its target finish, which is what a live record confirmed. Intimation
     Date only ever moves forward in step with "when did this actually
     happen", never a planned future date. */
  const [monthFilter, setMonthFilter] = useState('');
  // '' = everyone; a real salesperson name, or the literal 'Unassigned'.
  const [salePersonFilter, setSalePersonFilter] = useState('');
  const debouncedSearch = useDebouncedValue(search, 200);
  /* Rows checked for the bulk SD Refund form — keyed the same way the table
     rows are (`${leaseId||i}-${container}`). Cleared on a successful submit
     and whenever the SD Refunds filter is turned off, since the checkbox
     column itself only shows while that filter is active. */
  const [selectedKeys, setSelectedKeys] = useState(new Set());
  const [bulkRefundOpen, setBulkRefundOpen] = useState(false);
  const [bulkStage5Open, setBulkStage5Open] = useState(false);
  const [bulkStage5Busy, setBulkStage5Busy] = useState(false);
  const [bulkStage5Error, setBulkStage5Error] = useState('');
  /* Files the upload endpoint could not push to Drive straight away (quota)
     and queued server-side instead. The save still succeeds and the worker
     patches the real URL into every selected row within ~30s, but the user
     has to be TOLD — the 2026-12-09 report ("drive mai bhi file upload hua
     mango and ssheet pe kyu nahi save ho rahe hai") went unnoticed for
     exactly as long as this was silent. */
  const [bulkStage5Queued, setBulkStage5Queued] = useState('');
  const showSelectCol = stageFilter === SD_REFUNDS_STAGE_KEY || stageFilter === FINAL_BILLING_STAGE_KEY;
  /* Transportation tab only: FMS Stage 8/9/10 ticks + In Transit / DO number. */
  const showFmsCols = stageFilter === 6;
  useEffect(() => { if (!showSelectCol) setSelectedKeys(new Set()); }, [showSelectCol]);

  const kpis = data?.kpis || {};
  const items = data?.items || [];

  /* Every month that actually has a record, newest first — built from the
     live data rather than hand-listed, so a new month appears on its own the
     moment the first record lands in it, and a record with a genuinely blank
     intimationDate is simply not offered as a filter (it can still be found
     via search/other filters, just not grouped into "no date" as if that
     were a real month). */
  const monthOptions = useMemo(() => {
    const seen = new Map(); // "YYYY-MM" -> label
    for (const it of items) {
      const d = toDate(it.intimationDate);
      if (!d) continue;
      const key = monthKey(d);
      if (!seen.has(key)) seen.set(key, `${MONTH_NAMES[d.getMonth()]} ${d.getFullYear()}`);
    }
    return [...seen.entries()]
      .sort(([a], [b]) => (a < b ? 1 : a > b ? -1 : 0))
      .map(([value, label]) => ({ value, label }));
  }, [items]);

  /* Explicit request 2026-11-05 ("filter sale person") — a Sale Person
     filter on the main Dashboard toolbar itself, alongside Month, rather
     than only reachable via the separate Sale Person tab's own popup.
     `salePerson` is resolved server-side in getOffLeaseDashboardData (same
     Sales CRM lookup every other "who owns this client" read in this app
     uses) — built from whatever names are actually present in `items`, not
     a hand-maintained list, same reasoning monthOptions above uses. A blank
     salePerson groups under "Unassigned", sorted last, same convention
     SalePersonTab.jsx's own grouping already uses. */
  const UNASSIGNED = 'Unassigned';
  const salePersonOptions = useMemo(() => {
    const names = new Set();
    let hasUnassigned = false;
    for (const it of items) {
      const name = (it.salePerson || '').trim();
      if (name) names.add(name); else hasUnassigned = true;
    }
    const out = [...names].sort().map((n) => ({ value: n, label: n }));
    if (hasUnassigned) out.push({ value: UNASSIGNED, label: UNASSIGNED });
    return out;
  }, [items]);

  /* One predicate per stageFilter "key" (an internal stage number, 'approval',
     'done', 'hold', or 'hod'/'accounts'/'ceo') — extracted 2026-11-05 so the
     3 new STAGE_GROUPS cards below can OR several keys together instead of
     duplicating this matching logic. Behavior unchanged from before the
     extraction; see the per-branch comments that used to sit inline here for
     the full reasoning (pendingStages vs currentStageNum; the hod/accounts/
     ceo composite-key fix for a container with two off-lease rows). */
  /* BUG FOUND AND FIXED 2026-11-17 ("one pending par data nahi show kar raha
   * hai" — the Stage 6B card read 1, but the filtered list under it showed
   * 0 records): a bulk "Fill one SD Refund form for all" submission
   * (BulkRefundModal) writes ONE Offlease Bills row covering SEVERAL
   * containers — Container No and Off-Lease ID both land as one comma/
   * newline-joined cell (e.g. "TRIU6681671,MYRU4519115\nGESU9563904\n
   * SZLU9915829"), exactly like every other multi-container cell in this
   * app (see backend's own splitContainers, same [,;\n]+ convention). This
   * block was comparing that WHOLE joined string against one container's
   * own plain number — never equal, so a bulk-submitted row's own
   * containers could never match here, no matter how many were on it.
   * Single-container rows (the overwhelming majority) were never affected —
   * splitting a string with no separator just returns the same one string.
   */
  const splitMulti = (raw) => String(raw || '').split(/[,;\n]+/).map((s) => s.trim()).filter(Boolean);
  const refundWaitingSets = useMemo(() => {
    const sets = {};
    for (const stage of ['hod', 'accounts', 'ceo']) {
      const matching = refundRows.filter((r) => r.currentStage === stage);
      const composite = new Set();
      const containerOnly = new Set();
      for (const r of matching) {
        const containers = splitMulti(r.containerNo);
        const leaseIds = splitMulti(r.offLeaseId);
        containers.forEach((c, i) => {
          const cUpper = c.toUpperCase();
          containerOnly.add(cUpper);
          // Paired positionally — container i's own Off-Lease ID is leaseIds[i].
          // A row with fewer lease IDs than containers (data drift) still gets
          // every container into containerOnly; it just has no composite key.
          if (leaseIds[i]) composite.add(`${cUpper}|${leaseIds[i].toUpperCase()}`);
        });
      }
      sets[stage] = { composite, containerOnly };
    }
    return sets;
  }, [refundRows]);
  const itemsByContainerCount = useMemo(() => {
    const m = new Map();
    for (const it of items) {
      const c = String(it.container || '').trim().toUpperCase();
      if (c) m.set(c, (m.get(c) || 0) + 1);
    }
    return m;
  }, [items]);
  const matchesStageKey = (it, key) => {
    if (key === 'approval') return it.stageClass === 'approval';
    // Stage 4A — explicit request 2026-12-02 ("stage 1a idhar open ho raha
    // hai aise hi hona chahiye hai"): same "filter THIS list in place"
    // behavior as Stage 1A above, not a hard gate so it's its own flag
    // rather than folded into stageClass (see getOffLeaseDashboardData's
    // own pendingInspectionApproval doc comment).
    if (key === 'inspectionApproval') return !!it.pendingInspectionApproval;
    if (key === 'finalConfirmation') return !!it.pendingFinalConfirmation || !!it.finalConfirmationSentBack;
    if (key === 'done') return it.stageClass === 'done';
    // Both parked states share this tile and this filter — explicit request
    // 2026-12-08 ("woh hold wale stage mai dikhega").
    if (key === 'hold') return !!it.onHold || !!it.onDispute;
    // "Stage 1.1 · Billing Send Back" — see that StatCard's own doc comment.
    const isBillingSendBack = !!it.billingSendBackNote && it.currentStageNum === 1;
    if (key === 'billingSendBack') return isBillingSendBack;
    /* Explicit follow-up 2026-11-18 ("stage 1 mai fir stage 5 ke send back
       nahi dikhne chahiye hai"): now that Billing Send Back has its own card
       above, the plain Stage 1 card/list must not ALSO show the same
       records — they'd double-count across the two cards, and a reader
       filtering "Stage 1" would see the "⚠ Final Billing Send Back" badge
       mixed in right after being told that has its own dedicated place.
       Scoped to key === 1 specifically (not pendingStages generally) so
       nothing else that reads pendingStages elsewhere is affected. */
    if (key === 1 && isBillingSendBack) return false;
    if (key === 'hod' || key === 'accounts' || key === 'ceo') {
      const { composite, containerOnly } = refundWaitingSets[key];
      const container = String(it.container || '').trim().toUpperCase();
      const leaseId = String(it.leaseId || '').trim().toUpperCase();
      if (leaseId && composite.has(`${container}|${leaseId}`)) return true;
      return itemsByContainerCount.get(container) === 1 && containerOnly.has(container);
    }
    return !!it.pendingStages?.includes(key);
  };

  /* Clicking a KPI card filters this dashboard rather than jumping to that
     stage's tab. The cards describe THIS list, so sending the reader somewhere
     else to see what they just counted loses the context they were building. */
  const filtered = useMemo(() => {
    const term = debouncedSearch.trim().toLowerCase();
    let out = items;

    if (groupFilter != null) {
      const keys = STAGE_GROUPS[groupFilter].keys;
      out = out.filter((it) => keys.some((k) => matchesStageKey(it, k)));
    } else if (stageFilter != null) {
      out = out.filter((it) => matchesStageKey(it, stageFilter));
    }

    if (monthFilter) {
      out = out.filter((it) => {
        const d = toDate(it.intimationDate);
        return d && monthKey(d) === monthFilter;
      });
    }

    if (salePersonFilter) {
      out = out.filter((it) => (it.salePerson || '').trim() === salePersonFilter
        || (!it.salePerson?.trim() && salePersonFilter === UNASSIGNED));
    }

    if (!term) return out;
    /* Every space-separated word must match somewhere in the record, in any
       order ("draeger vasai", "hnku 6063239", "reefer dahanu"). Matches the
       fields shown on the row, not just container / client / lease. */
    /* `\s+`, NOT `s+` — BUG FOUND AND FIXED 2026-12-09 (live report:
       "dsv srech kar raha hu tho find kar raa hai d dala tho bas uni d ke
       sab dikhe"). The backslash was missing, so this split on the LETTER
       "s" instead of on whitespace: "dsv" became ["d", "v"] and the filter
       below kept every record containing a "d" AND a "v" — which is almost
       all of them ("Pvt.Ltd", "PVT LTD", "Private Limited" all match).
       Searching DSV returned 23 unrelated rows. Any term containing an "s"
       was affected, not just this one. */
    const words = term.split(/\s+/).filter(Boolean);
    return out.filter((it) => {
      const hay = SEARCH_FIELDS.map((k) => String(it[k] ?? '')).join(' ').toLowerCase();
      return words.every((w) => hay.includes(w));
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, debouncedSearch, stageFilter, groupFilter, monthFilter, salePersonFilter, refundWaitingSets, itemsByContainerCount]);

  /* View 2's own Status/Delay/Main hold-up columns need each row's matched
     refundEntry/tatRecord (statusOf/currentTatStage both take one) —
     OrderBookView.jsx's own exported matchRefundAndTat does the same
     composite container+Lease-ID matching that component's internal
     useMemos use, just standalone. (View 2 showed the full chip strip here
     too until 2026-11-18 — explicit request to drop it once the Status
     column already said the one thing that mattered, "where is it
     pending".) */
  const fmsMatch = useMemo(() => matchRefundAndTat(filtered, refundRows, tatRecords), [filtered, refundRows, tatRecords]);

  /* Group totals for the 3 STAGE_GROUPS cards — a distinct count of items
     matching ANY of the group's keys (not a naive sum of the individual
     per-stage counts, which would double-count a container pending in more
     than one of the group's own stages at once — same reasoning pendingStages
     already requires for a single stage, see matchesStageKey above). Always
     computed off the raw `items`, not `filtered`, so a card's own number never
     reacts to search/month/the OTHER filter being active — same convention
     the individual kpis.byStage cards already follow. */
  const groupTotals = useMemo(() => {
    const out = {};
    for (const [gk, group] of Object.entries(STAGE_GROUPS)) {
      out[gk] = items.filter((it) => group.keys.some((k) => matchesStageKey(it, k))).length;
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, refundWaitingSets, itemsByContainerCount]);

  /* Second follow-up, same day ("not avg tat time, this add and dirct
     count", pointing at the TAT Tracking page's own Stage/TAT budget table):
     dropped the computed-average approach entirely (both the single-span
     version and the per-stage-average version that came before this) — a
     group's TAT line is now just the fixed TAT_BUDGETS_MS target for each
     of its own tatKeys, summed directly. Always available (never "no data
     yet"), and matches the exact reference numbers already shown elsewhere
     in this app (1 Day / 3 Hours / 7 Days / ...). */
  const groupTat = useMemo(() => {
    const out = {};
    for (const [gk, group] of Object.entries(STAGE_GROUPS)) {
      const perStage = group.tatKeys.map((tatKey) => ({ tatKey, budgetMs: TAT_BUDGETS_MS[tatKey] || 0 }));
      out[gk] = { totalMs: perStage.reduce((sum, p) => sum + p.budgetMs, 0), perStage };
    }
    return out;
  }, []);

  /* Clicking the active card again clears it — the same control that applied
     the filter removes it, so there is no hunting for a reset. Group and
     single-stage filters are mutually exclusive — picking one clears the
     other, so there's only ever one active filter to reason about/clear. */
  const toggleFilter = (key) => {
    setGroupFilter(null);
    setStageFilter((cur) => (cur === key ? null : key));
  };
  const toggleGroupFilter = (key) => { setStageFilter(null); setGroupFilter((cur) => (cur === key ? null : key)); };
  /* Ticking a container that carries a "Billing multiple" batch code ticks
     its WHOLE group, and unticking it unticks the group — explicit request
     2026-12-09 ("tho woh sab automatically slect ho jayega"). Containers
     submitted together in one bulk form are a billing unit, and splitting
     one by accident is exactly the failure that lost SJKU4000104/
     TITU9930006 earlier today.

     Resolved against `items`, never `filtered`, for the same reason
     selectedEntries is (see its own comment below): a group member hidden
     by the current search must still be picked up, otherwise "select the
     group" would quietly mean "select the visible part of the group".

     A row with no code behaves exactly as before. */
  const toggleRowSelected = (key) => {
    const hit = items.find((it) => `${it.leaseId || ''}-${it.container}` === key);
    const code = (hit?.billingMultiple || '').trim();
    const groupKeys = code
      ? items.filter((it) => (it.billingMultiple || '').trim() === code)
        .map((it) => `${it.leaseId || ''}-${it.container}`)
      : [key];
    setSelectedKeys((cur) => {
      const next = new Set(cur);
      if (next.has(key)) groupKeys.forEach((k) => next.delete(k));
      else groupKeys.forEach((k) => next.add(k));
      return next;
    });
  };
  /* Same row-key shape OrderBookView.jsx's own row `key` already uses
     (`${leaseId||''}-${container}`) — shared so a container checked in View
     1 stays checked after switching to View 2 and back.

     RESOLVED AGAINST `items`, NOT `filtered` — bug found 2026-12-09 from a
     live report ("yah bhi select kiye the par yah dono form fill nahi huye
     hai"): SJKU4000104 and TITU9930006 were checked for a bulk Stage 5
     fill, the submit reported no error, and neither row was ever written —
     the backend received no request for either of them at all.

     `selectedKeys` survives a search/Month/Sale Person change (it is only
     cleared when the Final Billing / SD Refunds filter itself is left, see
     the showSelectCol effect above), but this list used to intersect it
     with `filtered`. So checking several rows and then narrowing the search
     silently dropped the now-hidden ones from the submission: no warning,
     no failure, their data simply never saved. Checking a row is a
     deliberate act and must survive a change of view — the selection is
     the instruction, not whatever happens to be on screen when Submit is
     pressed. */
  const selectedEntries = items
    .map((it) => ({ key: `${it.leaseId || ''}-${it.container}`, it }))
    .filter(({ key }) => selectedKeys.has(key))
    .map(({ it }) => ({
      container: it.container,
      clientName: it.clientName,
      leaseId: it.leaseId,
      rowNum: it._rowNum,
      // Carried through so both bulk forms can show which batch each
      // container already belongs to (request 2026-12-09).
      billingMultiple: (it.billingMultiple || '').trim()
    }));
  /* How many of those are hidden by the current search/Month/Sale Person —
     surfaced in the bulk bar so "3 selected" can never again mean "1 will
     actually be submitted" without the user being told. */
  const hiddenSelectedCount = selectedEntries.length - filtered
    .filter((it) => selectedKeys.has(`${it.leaseId || ''}-${it.container}`)).length;

  /* Fill Stage 5 (Final Billing) once, submit it to every selected
   * container's own row — explicit request 2026-11-14. Files are uploaded
   * once (shared across every submission, same convention the Stage 5 queue
   * page's own bulk-fill handler uses), then settleSequentially submits one
   * at a time so the shared Google Sheets write-burst quota isn't tripped by
   * firing them all in parallel. */
  const handleBulkStage5Submit = async ({ values, queuedFiles = [] }) => {
    setBulkStage5Busy(true);
    setBulkStage5Error('');
    setBulkStage5Queued('');
    try {
      /* `values` already carries the Drive URLs: BulkStage5Modal uploads
         each file the moment it is picked (explicit request 2026-12-09,
         "it should upload as soon as i upload there") rather than deferring
         to this handler, and passes `attach`/`field`/`rowNums` so a
         quota-delayed file still attaches itself to every selected row.
         A file still queued is OMITTED from `values` by the modal, never
         sent as '' — writing a blank here could wipe a link the retry
         worker had already filled in. */
      const payload = values;
      const results = await settleSequentially(selectedEntries, (en) => submitStage(en.container, 5, payload, en.rowNum));
      const failures = describeBulkFailures(results, selectedEntries.map((en) => ({ row: [en.container] })), 'submitted', apiErrorMessage);
      if (failures) {
        setBulkStage5Error(failures);
        return;
      }
      /* One shared "Billing multiple" code across the whole batch — explicit
         request 2026-12-09 ("stage 5 mai multiple kiya na tho b0003 unique
         id sab mai aayega haa pls yah har baar ab kar na"). Stamped AFTER
         the saves, not during: each container is its own request, so minting
         inside the save would give N different codes. Best-effort — the
         billing data is already saved and a missing group code must never
         be reported as a failed submission. */
      if (selectedEntries.length > 1) {
        try {
          await stampBillingMultiple(
            selectedEntries.map((en) => en.container),
            selectedEntries.map((en) => en.leaseId || '')
          );
        } catch (e) {
          console.error('[BULK-STAGE5] batch code not stamped:', e);
        }
      }

      setBulkStage5Queued(queuedFiles.length
        ? `${queuedFiles.join(', ')} — Drive was busy, so ${queuedFiles.length === 1 ? 'this file is' : 'these files are'} queued. `
          + `${queuedFiles.length === 1 ? 'Its link' : 'Their links'} will attach to all `
          + `${selectedEntries.length} container${selectedEntries.length === 1 ? '' : 's'} automatically within a minute — no need to re-upload.`
        : '');
      setSelectedKeys(new Set());
      setBulkStage5Open(false);
      reload();
    } catch (e) {
      setBulkStage5Error(apiErrorMessage(e));
    } finally {
      setBulkStage5Busy(false);
    }
  };
  const stageKeyLabel = (key) => (
    key === 'approval' ? 'Pending approval'
      : key === 'done' ? 'Completed'
        : key === 'hold' ? 'On hold'
          : key === 'billingSendBack' ? 'Stage 1.1 · Billing Send Back'
          : key === 'hod' ? 'Stage 6A · HOD approval pending'
            : key === 'accounts' ? 'Stage 6B · Accounts approval pending'
              : key === 'ceo' ? 'Stage 6C · CEO approval pending'
                : (STAGES.find((s) => s.number === key)?.label || `Stage ${key}`)
  );
  /* Records awaiting Payment Done (the old Stage 8 card's own count). */
  const pdAll = useMemo(() => items.filter((it) => it.stageClass === 'stage' && it.currentStageNum === 12 && !it.onHold && !it.onDispute), [items]);
  const pdRows = useMemo(() => {
    const q = pdSearch.trim().toLowerCase();
    if (!q) return pdAll;
    return pdAll.filter((it) => [it.leaseId, it.container, it.clientName, it.salePerson].some((v) => String(v || '').toLowerCase().includes(q)));
  }, [pdAll, pdSearch]);

  const filterLabel = groupFilter != null
    ? STAGE_GROUPS[groupFilter].label
    : stageFilter != null ? stageKeyLabel(stageFilter) : '';

  return (
    <>
      <div className={styles.kpiPrimary}>
        <button type="button" className={styles.pdButton} onClick={() => { setPdSearch(''); setPdOpen(true); }}>
          <span className={styles.pdTitle}>Payment Done</span>
          <span className={styles.pdCounts}><span><b>{loading ? '—' : pdAll.length}</b> records</span></span>
        </button>
        {/* Fixed order per explicit request, 2026-09-04: Lease Expiry, Hold,
            Active, then the live workflow in sequence (Intimation ->
            Approval -> Transportation -> Gate In -> Inspection -> Final
            Billing), Completed last. Outstanding Payment card removed
            2026-09-29 (explicit request). Stage 6
            (KAM) is intentionally not in this row — everything else here is
            either a cross-module count or one explicit stage, not the
            generic STAGES.flatMap sweep this row used before. A real
            internal stage 10 ("LR & Return Transportation") lived here as
            "Stage 3" between Transportation and Gate In from 2026-09-18 to
            2026-09-22 (explicit request each time) — removed from the
            workflow entirely now, its KPI card gone with it, and every
            stage from Gate In onward shifted its display number back down
            by one. */}
        {/* The three big cards that led this row (Total · Lease Expiry + Off-Lease,
            Lease Expiry, Active off-lease requests) were removed 2026-12-28 —
            explicit request ("remove this"). The stage cards below start the row. */}
      </div>

      {/* Three rolled-up phase cards — see STAGE_GROUPS' own doc comment. */}
      <div className={styles.kpiGroups}>
        {Object.entries(STAGE_GROUPS).map(([gk, group]) => {
          const gt = groupTat[gk];
          // "S1 2d3h + 1A 0d5h + S2 1d2h" — short per-stage tag (numeric
          // tatKey -> "S<n>", a gate key like '1A'/'6C' shown as-is, already
          // reads as a stage).
          const breakdown = gt.perStage
            .map((p) => `${/^\d+$/.test(p.tatKey) ? `S${p.tatKey}` : p.tatKey} ${formatDurationMs(p.budgetMs)}`)
            .join(' + ');
          return (
            <StatCard size="xs" key={gk}
              icon={group.icon} label={group.label} value={groupTotals[gk] ?? '—'} loading={loading}
              footnote={`TAT Budget ${formatDurationMs(gt.totalMs)} = ${breakdown}`}
              tint={group.tint} active={groupFilter === Number(gk)} onClick={() => toggleGroupFilter(Number(gk))}
            />
          );
        })}
      </div>

      {/* One compact row for the per-stage counts; scrolls sideways rather
          than wrapping on a narrow window. */}
      <div className={styles.kpiStages}>
        {/* Label widened 2026-12-08: this now counts Hold AND Dispute across
            Stages 1-3, not Stage 1's holds alone. The `holdStage1` key name
            is unchanged deliberately — renaming it would break every saved
            view and the backend tally with it. */}
        <StatCard size="sm"
          icon="lock" label="Hold / Dispute" value={kpis.holdStage1 ?? '—'} loading={loading} tint="hold"
          footnote={kpis.holdStage1 > 0 ? 'Paused' : undefined}
          active={stageFilter === 'hold'} onClick={() => toggleFilter('hold')}
        />
        <StatCard size="sm"
          icon={STAGE_ICONS[1]} label="Stage 1 · Off-Lease Intimation"
          value={kpis.byStage?.[1] != null ? kpis.byStage[1] - (kpis.billingSendBackPending ?? 0) : '—'}
          loading={loading} tint="info"
          footnote={STAGES.find((s) => s.number === 1)?.owner}
          active={stageFilter === 1} onClick={() => toggleFilter(1)}
        />
        <StatCard size="sm"
          icon="clock" label="Stage 1A · Approval" value={kpis.pendingApproval ?? '—'} loading={loading} tint="approval"
          footnote="Pushpalata"
          active={stageFilter === 'approval'} onClick={() => toggleFilter('approval')}
        />
        <StatCard size="sm"
          icon={STAGE_ICONS[6]} label="Stage 2 · Transportation" value={kpis.byStage?.[6] ?? '—'} loading={loading} tint="info"
          footnote={STAGES.find((s) => s.number === 6)?.owner}
          active={stageFilter === 6} onClick={() => toggleFilter(6)}
        />
        <StatCard size="sm"
          icon={STAGE_ICONS[7]} label="Stage 3 · Gate In" value={kpis.byStage?.[7] ?? '—'} loading={loading} tint="info"
          footnote={STAGES.find((s) => s.number === 7)?.owner}
          active={stageFilter === 7} onClick={() => toggleFilter(7)}
        />
        <StatCard size="sm"
          icon={STAGE_ICONS[3]} label="Stage 4 · Inspection Checklist" value={kpis.byStage?.[3] ?? '—'} loading={loading} tint="info"
          footnote={STAGES.find((s) => s.number === 3)?.owner}
          active={stageFilter === 3} onClick={() => toggleFilter(3)}
        />
        {/* Stage 4A — Inspection Approval, explicit request 2026-12-02,
            corrected same day ("stage 1a idhar open ho raha hai aise hi
            hona chahiye hai" — Stage 1A filters THIS list in place, not a
            separate screen): same toggleFilter shape as Stage 1A's own
            tile just above, not onOpenTab. The per-row Review/Approve
            action (below, in the table) is what actually navigates to the
            Stage 4A queue tab — same split Stage 1A's own "Approve" button
            already uses. */}
        <StatCard size="sm"
          icon="clock" label="Stage 4A · Inspection Approval" value={kpis.inspectionApproval ?? '—'} loading={loading} tint="approval"
          footnote="Akash Sir"
          active={stageFilter === 'inspectionApproval'} onClick={() => toggleFilter('inspectionApproval')}
        />
        {/* Stage 4.5 — Final Confirmation, explicit request 2026-12-03
            ("stage 4A approval then stage 4.5 for tab for final conformation
            for client"). Same single-tile shape as Stage 4A just above:
            counts BOTH "needs confirming" and "was sent back" rows (see
            matchesStageKey's own 'finalConfirmation' case) so one click
            surfaces everything needing attention at this stage; the queue
            page itself (opened via the per-row Review button) is what
            splits these into its own two tabs. NOT the same thing as the
            "Stage 1.1 · Billing Send Back" card below — the two shared the
            "4.5" number until 2026-12-11, when Billing Send Back was
            renamed to 1.1 on explicit request ("raname stage 1.1"), which
            suits it: those records really are sitting at Stage 1. 4.5 now
            means Final Confirmation and nothing else. Its POSITION is
            unchanged though — it stays right here, between 4.5 and Stage 5,
            confirmed the same day ("stage 4.5 and 5 ke midde pw hi rahega
            1.1"): the card is read as part of the billing hand-off, which
            is where the send-back happens, not as part of Stage 1's own
            intake. Do not "tidy" it up next to Stage 1. */}
        {/* Owner added 2026-12-16 (explicit request "own cristopgher"):
            this was the one approval card on the row with no name under it,
            so it read as unowned next to Stage 4A (Akash) and 6A/6B/6C.
            Christopher also owns Stage 1.1 (Billing Send Back), the same
            billing hand-off this stage sits in. */}
        <StatCard size="sm"
          icon="check-circle" label="Stage 4.5 · Final Confirmation" value={(kpis.finalConfirmation ?? 0) + (kpis.finalConfirmationSentBack ?? 0)} loading={loading} tint="approval"
          footnote="Christopher"
          active={stageFilter === 'finalConfirmation'} onClick={() => toggleFilter('finalConfirmation')}
        />
        {/* Explicit request 2026-11-18 ("yah dono ek bich mai ek stage add
            karo 4.5 billing send back... stage 1 ke form ka edit kar ke waps
            send kare"): NOT a real new pipeline stage — these records are
            genuinely still at Stage 1, same form, same owner, same column
            data. This is a second, overlapping way to find the subset of
            Stage 1's own queue that's sitting there specifically because
            Final Billing sent it back for a correction, rather than a fresh
            intimation — which the plain "Stage 1" card's 38 buries almost
            entirely (20 of its 38 are these, confirmed live 2026-11-18).
            Stage 1's own card/count is deliberately untouched. */}
        <StatCard size="sm"
          icon="refresh" label="Stage 1.1 · Billing Send Back" value={kpis.billingSendBackPending ?? '—'} loading={loading} tint="hold"
          footnote={STAGES.find((s) => s.number === 1)?.owner}
          active={stageFilter === 'billingSendBack'} onClick={() => toggleFilter('billingSendBack')}
        />
        <StatCard size="sm"
          icon={STAGE_ICONS[5]} label="Stage 5 · Final Billing" value={kpis.byStage?.[5] ?? '—'} loading={loading} tint="info"
          footnote={STAGES.find((s) => s.number === 5)?.owner}
          active={stageFilter === 5} onClick={() => toggleFilter(5)}
        />
        {/* ADDED 2026-10-01 (explicit request: "add the stage 6 SD refunds")
            — internal stage 11, inserted before FMS Closed (internal 8,
            card just below, relabeled from "Stage 6" to "Stage 7" the same
            day). No footnote: no `owner` is set for this stage in stages.js
            (its status is set automatically, not by a named person). */}
        <StatCard size="sm"
          icon={STAGE_ICONS[11]} label="Stage 6 · SD Refunds" value={kpis.byStage?.[11] ?? '—'} loading={loading} tint="info"
          footnote="Christopher"
          active={stageFilter === 11} onClick={() => toggleFilter(11)}
        />
        {/* Stage 6A (HOD) / 6B (Accounts) / 6C (CEO) — explicit request
            2026-10-05, reworked 2026-10-07 to insert Accounts and make CEO
            conditional on the SD Amount to be Refunded (see
            refunds.service.js's _isCeoRequired). Filters this dashboard's own
            table by cross-referencing container number against the refunds
            sheet (see the `filtered` useMemo above), same as every other KPI
            card here. Each card only renders for a caller who can act on
            that stage, same gate SdRefundApprovalTab itself falls back to a
            "no permission" message for — hiding the card entirely here is
            nicer than a dead-end click. */}
        {canAct('refundsApprovalHod') && (
          <StatCard size="sm"
            icon="clock" label="Stage 6A · HOD Approval" value={hodPendingCount} loading={loading} tint="approval"
            footnote="Pushpalata"
            active={stageFilter === 'hod'} onClick={() => toggleFilter('hod')}
          />
        )}
        {canAct('refundsApprovalAccounts') && (
          <StatCard size="sm"
            icon="clock" label="Stage 6B · Accounts Approval" value={accountsPendingCount} loading={loading} tint="approval"
            footnote="Shivani"
            active={stageFilter === 'accounts'} onClick={() => toggleFilter('accounts')}
          />
        )}
        {canAct('refundsApprovalCeo') && (
          <StatCard size="sm"
            icon="clock" label="Stage 6C · CEO Approval" value={ceoPendingCount} loading={loading} tint="approval"
            footnote="Akash Sir"
            active={stageFilter === 'ceo'} onClick={() => toggleFilter('ceo')}
          />
        )}
        {/* Explicit request 2026-09-29: replaces "Completed this month" —
            Stage 6 (FMS Closed, internal 8) was the one active stage with no
            card of its own on this dashboard at all; same pattern as every
            other Stage N card above (STAGE_ICONS[8]/byStage[8] already
            existed and were computed, just never rendered here). No footnote
            (unlike every other Stage N card): its `owner` (stages.js) was
            renamed 'Sales' -> 'FMS Closed' the same day, which would just
            repeat this card's own label.
            RELABELED 2026-10-01 "Stage 6" -> "Stage 7": SD Refunds (internal
            11, card just above) is now the display Stage 6.
            RELABELED AGAIN 2026-10-03 "FMS Closed" -> "Payment Status". */}
        <StatCard size="sm"
          icon={STAGE_ICONS[8]} label="Stage 7 · Payment Status" value={kpis.byStage?.[8] ?? '—'} loading={loading} tint="info"
          footnote="FMS Done"
          active={stageFilter === 8} onClick={() => toggleFilter(8)}
        />
        {/* ADDED 2026-11-19 (explicit request: "add the one stage add stage
            8 paymnet done", then explicit follow-up "stage 8 mai hai na
            scorcrad bhi dikhe rahe" — this card was missing on first ship,
            since the KPI row here is a hand-built list per stage, not
            generically derived from STAGES/OL_ACTIVE_STAGE_NUMS the way
            buildChips' own chip strip is). kpis.byStage?.[12] is already
            populated generically by getOffLeaseDashboardData's own
            OL_ACTIVE_STAGE_NUMS.map loop — no backend change needed here,
            only this card. */}
      </div>

      <Modal open={pdOpen} onClose={() => setPdOpen(false)} title="Payment Done" width="960px">
        <div className={styles.pdTabs}>
          <span className={styles.pdTabCount}>{pdAll.length} record{pdAll.length === 1 ? '' : 's'}</span>
          <input className={styles.pdSearch} placeholder="Search ID, container, client…" value={pdSearch} onChange={(e) => setPdSearch(e.target.value)} />
        </div>
        {pdRows.length === 0 ? (
          <p className={styles.pdEmpty}>No records.</p>
        ) : (
          <div className={styles.pdWrap}>
            <table className={styles.pdTable}>
              <thead>
                <tr><th>Off-Lease ID</th><th>Container</th><th>Client</th><th>Sale Person</th><th>Intimation Date</th><th>Status</th></tr>
              </thead>
              <tbody>
                {pdRows.map((it) => (
                  <tr key={`${it.leaseId}-${it.container}`}>
                    <td>
                      <button type="button" className={styles.pdLink} onClick={() => setPdRecord({ container: it.container, leaseId: it.leaseId })}>{it.leaseId || '—'}</button>
                    </td>
                    <td>{it.container}</td>
                    <td>{it.clientName || '—'}</td>
                    <td>{it.salePerson || '—'}</td>
                    <td>{it.intimationDate || '—'}</td>
                    <td>{it.currentStage}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Modal>
      {pdRecord && <ContainerDetailModal container={pdRecord.container} leaseId={pdRecord.leaseId} onClose={() => setPdRecord(null)} />}

      <Card
        title="Active off-lease pipeline"
        actions={
          <>
            <div className={styles.viewRow}>
              {VIEWS.map((v) => (
                <button
                  key={v.key}
                  type="button"
                  className={`${styles.viewTab} ${view === v.key ? styles.viewTabActive : ''}`}
                  onClick={() => setView(v.key)}
                >
                  {v.label}
                </button>
              ))}
            </div>
            <Button variant="secondary" size="sm" onClick={reload}>Refresh</Button>
          </>
        }
      >
        <div className={styles.toolbar}>
          {/* Month grouped with Search in their own row so they always sit
              side by side — explicit request 2026-09-23: the toolbar's own
              space-between wrap previously let Month isolate onto its own
              line above Search instead of sitting next to it. */}
          <div className={styles.searchRow}>
            <FilterBar
              filters={[{
                key: 'month',
                label: 'Month',
                value: monthFilter,
                onChange: setMonthFilter,
                options: monthOptions
              }, {
                key: 'salePerson',
                label: 'Sale Person',
                value: salePersonFilter,
                onChange: setSalePersonFilter,
                options: salePersonOptions
              }]}
            />
            <SearchBar variant="large" value={search} onChange={setSearch} placeholder="Search container, client, lease, location…" />
          </div>
          {/* An active filter has to be visible and removable here — otherwise
              a shrunken list looks like missing data. */}
          {(stageFilter != null || groupFilter != null) && (
            <button type="button" className={styles.filterChip} onClick={() => { setStageFilter(null); setGroupFilter(null); }} title="Clear filter">
              <span className={styles.filterKicker}>Filtered by</span>
              <span className={styles.filterName}>{filterLabel}</span>
              <span className={styles.filterX} aria-hidden="true">×</span>
              <span className={styles.srOnly}>Clear filter</span>
            </button>
          )}
          <span className={styles.count}>{filtered.length} record{filtered.length === 1 ? '' : 's'}</span>
        </div>

        {/* Bulk SD Refund selection bar — shown above EITHER view, explicit
            follow-up 2026-11-10 ("stage 6 mai jaise hi rk do click kiya na
            tho upar ek SD Refunds ka from dedo"): the checkbox lives beside
            each record (View 1's own Container column, View 2's own new
            column) and this bar is the one shared trigger for filling the
            form against everything currently checked, in whichever view the
            user happens to be looking at. */}
        {bulkStage5Queued && (
          <div className={styles.queuedNotice}>
            <span>{bulkStage5Queued}</span>
            <Button size="sm" variant="secondary" onClick={() => setBulkStage5Queued('')}>Dismiss</Button>
          </div>
        )}

        {!loading && !error && showSelectCol && selectedEntries.length > 0 && (
          <div className={styles.bulkBar}>
            <span>
              <span className={styles.bulkBarCount}>{selectedEntries.length}</span> selected
              {hiddenSelectedCount > 0 && ` (${hiddenSelectedCount} hidden by the current filter — all ${selectedEntries.length} will be submitted)`}
            </span>
            {stageFilter === FINAL_BILLING_STAGE_KEY ? (
              <Button size="sm" variant="primary" onClick={() => setBulkStage5Open(true)}>Fill Stage 5 Form for all</Button>
            ) : (
              <Button size="sm" variant="primary" onClick={() => setBulkRefundOpen(true)}>Fill one SD Refund form for all</Button>
            )}
            <Button size="sm" variant="secondary" onClick={() => setSelectedKeys(new Set())}>Clear selection</Button>
          </div>
        )}

        {view === 'book' && (
          <OrderBookView
            highlight={debouncedSearch}
            items={filtered}
            loading={loading}
            error={error}
            onRetry={reload}
            onOpenTab={onOpenTab}
            refundRows={refundRows}
            tatRecords={tatRecords}
            /* Refetches the dashboard after a stage form saves, so the
               chip that just went from current to done -- and the next one
               that becomes current -- update without a manual Refresh. */
            onStageSaved={reload}
            searching={!!search}
            /* No reload — the remark cell keeps itself up to date locally.
               Refetching all 35 records to reflect one comment is what made
               Save and Delete sit spinning. */
            onOpenRecord={openRecord}
            showSelectCol={showSelectCol}
            selectedKeys={selectedKeys}
            onToggleSelected={toggleRowSelected}
          />
        )}

        {view === 'table' && loading && <SkeletonTable columns={8} rows={8} />}
        {view === 'table' && !loading && error && <ErrorState message={error} onRetry={reload} />}
        {view === 'table' && !loading && !error && filtered.length === 0 && (
          <EmptyState message="No active off-lease containers" hint={search ? 'Try a different search' : undefined} />
        )}

        {view === 'table' && !loading && !error && filtered.length > 0 && (
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              {/* table-layout: fixed needs explicit widths to actually fit
                  8 columns in one view without horizontal scroll (the ask
                  this whole pass is for) — percentages of the table's own
                  width, not literal px, same proportional approach
                  LeaseExpiryPage.jsx's own colWidths already uses. */}
              <colgroup>
                {showSelectCol && <col style={{ width: '28px' }} />}
                {showFmsCols ? (
                  <>
                    <col style={{ width: '8%' }} />
                    <col style={{ width: '12%' }} />
                    <col style={{ width: '16%' }} />
                    <col style={{ width: '15%' }} />
                    <col style={{ width: '10%' }} />
                    <col style={{ width: '12%' }} />
                    <col style={{ width: '19%' }} />
                    <col style={{ width: '8%' }} />
                  </>
                ) : (
                  <>
                    <col style={{ width: '10%' }} />
                    <col style={{ width: '16%' }} />
                    <col style={{ width: '24%' }} />
                    <col style={{ width: '14%' }} />
                    <col style={{ width: '26%' }} />
                    <col style={{ width: '10%' }} />
                  </>
                )}
              </colgroup>
              <thead>
                <tr>
                  {showSelectCol && <th className={styles.selectCol} />}
                  <th>Lease ID</th>
                  <th>Container</th>
                  <th>Client</th>
                  <th>Delay</th>
                  {showFmsCols && <th>Stage 8 · 9 · 10</th>}
                  {showFmsCols && <th>In transit</th>}
                  <th>Main hold-up</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {/* Container alone is not unique — one container can be
                    off-leased under two leases (TRIU6681671), which React
                    reported as a duplicate key and could collapse into one
                    row. The lease is what distinguishes the records. */}
                {filtered.map((it, i) => {
                  const { refundEntry, tatRecord } = fmsMatch.get(it) || {};
                  const rowKey = `${it.leaseId || i}-${it.container}`;
                  const selectKey = `${it.leaseId || ''}-${it.container}`;
                  /* Explicit request 2026-11-18 (reference order-tracker
                     table — Status pill, Days-late, Main hold-up, With
                     columns): status/currentTat are the exact same
                     computations View 1's own cards already make per row
                     (OrderBookView.jsx), reused here rather than
                     reimplemented, so the two views can never disagree about
                     what's going on with a given record. */
                  const status = statusOf(it, refundEntry);
                  const currentTat = currentTatStage(tatRecord, status.tatKey);
                  return (
                  /* Row itself opens the full record page (same destination
                     View 1's cards already use, openRecord) — explicit
                     request 2026-11-05 ("click the row then open view 2"),
                     scoped to View 2 only. The Open/Approve button keeps its
                     own job (jump straight to that stage's tab) — its click
                     stops propagation so it doesn't also fire the row's
                     navigate-to-record-page. Same for the selection checkbox,
                     explicit request 2026-11-10 (bulk SD Refund form). */
                  <tr key={rowKey} className={styles.clickableRow} onClick={() => openRecord(it, 'phases')}>
                    {showSelectCol && (
                      <td className={styles.selectCol} onClick={(e) => e.stopPropagation()}>
                        <input
                          type="checkbox"
                          checked={selectedKeys.has(selectKey)}
                          onChange={() => toggleRowSelected(selectKey)}
                          aria-label={`Select ${it.container} for bulk SD Refund`}
                        />
                      </td>
                    )}
                    <td className={styles.leaseId}><Highlight text={it.leaseId || '—'} query={debouncedSearch} /></td>
                    <td className={styles.container}><Highlight text={it.container} query={debouncedSearch} /></td>
                    <td><Highlight text={it.clientName || '—'} query={debouncedSearch} /></td>
                    <td className={currentTat?.status === 'Delayed' ? styles.delayLate : styles.delayOk}>
                      {delayInDays(currentTat?.delayLabel) || '—'}
                    </td>
                    {showFmsCols && (
                      <td>
                        <span className={styles.fmsSteps}>
                          {[[8, 'Movement booked', it.transportFms?.stage8], [9, 'Transported', it.transportFms?.stage9], [10, 'Site delivery', it.transportFms?.stage10]].map(([n, label, done]) => (
                            <span key={n} className={`${styles.dot} ${done ? styles.dotDone : styles.dotFuture}`} title={`Stage ${n} — ${label}: ${done ? 'done' : 'not yet'}`}>{n}</span>
                          ))}
                        </span>
                      </td>
                    )}
                    {showFmsCols && (
                      <td>
                        {it.transportFms?.status
                          ? <span className={it.transportFms.status === 'In Transit' ? styles.inTransit : styles.delayOk}>
                              {it.transportFms.status === 'Delivered' ? 'Delivery confirmed' : it.transportFms.status}
                            </span>
                          : '—'}
                        {it.transportFms?.doNumber && <div className={styles.doNo}>DO {it.transportFms.doNumber}</div>}
                      </td>
                    )}
                    <td className={styles.holdUp} title={holdUpFor(it, status)}>{holdUpFor(it, status)}</td>
                    <td className={styles.actionCell}>
                      {it.pendingInspectionApproval ? (
                        <Button size="sm" variant="primary" onClick={(e) => { e.stopPropagation(); onOpenTab?.('inspectionApproval'); }}>Review</Button>
                      ) : (it.pendingFinalConfirmation || it.finalConfirmationSentBack) ? (
                        <Button size="sm" variant="primary" onClick={(e) => { e.stopPropagation(); onOpenTab?.('finalConfirmation'); }}>Review</Button>
                      ) : it.stageClass === 'approval' ? (
                        <Button size="sm" variant="primary" onClick={(e) => { e.stopPropagation(); onOpenTab?.('approval'); }}>Approve</Button>
                      ) : it.stageClass === 'done' ? (
                        <span className={styles.doneTag}>Released</span>
                      ) : it.stageClass === 'rejected' ? (
                        <span className={styles.rejectedTag}>Rejected</span>
                      ) : (
                        <Button size="sm" variant="secondary" onClick={(e) => { e.stopPropagation(); onOpenTab?.(`stage${it.currentStageNum}`); }}>Open</Button>
                      )}
                    </td>
                  </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {bulkRefundOpen && selectedEntries.length > 0 && (
        <BulkRefundModal
          entries={selectedEntries}
          onClose={() => setBulkRefundOpen(false)}
          onSubmitted={() => { setSelectedKeys(new Set()); setBulkRefundOpen(false); reload(); }}
        />
      )}

      <BulkStage5Modal
        open={bulkStage5Open && selectedEntries.length > 0}
        items={selectedEntries.map((en) => ({ containerNo: en.container, rowNum: en.rowNum, billingMultiple: en.billingMultiple }))}
        submitting={bulkStage5Busy}
        error={bulkStage5Error}
        onClose={() => { setBulkStage5Open(false); setBulkStage5Error(''); }}
        onSubmit={handleBulkStage5Submit}
      />

    </>
  );
}

/* MiniPipeline (the plain dot-tracker this View 2 table used to show here)
   was replaced 2026-11-05 ("this table replace same this table show for
   view 2") by ChipStrip (OrderBookView.jsx) — the real 1/1A/2/.../6A/6B/6C/7
   chips View 1's own cards show, which the dot tracker had no way to
   represent (it never showed the SD Refund sub-stages at all). Removed
   rather than left as dead code once nothing called it any more. */
