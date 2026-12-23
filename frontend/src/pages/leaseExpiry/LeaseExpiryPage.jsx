import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  PageHeader, Card, Button, StatusBadge, SearchBar, FilterBar, Pagination, DataGrid, StatCard, renderCellValue, ConfirmDialog, Icon
} from '../../components/ui/index.js';
import { useAsync } from '../../hooks/useAsync.js';
import { usePagination } from '../../hooks/usePagination.js';
import { useDebouncedValue } from '../../hooks/useDebouncedValue.js';
import { usePermission } from '../../hooks/usePermission.js';
import { useAutoRefresh } from '../../hooks/useAutoRefresh.js';
import { invalidate } from '../../shared/dataBus.js';
import { apiErrorMessage, useAuth } from '../../shared/auth/index.js';
import { fetchExpiryList, actionExpiryRow, syncSalePersons, saveExpiryRowRemark } from '../../services/expiry.service.js';
import { trackContainer } from '../../services/offLease.service.js';
import { submitDocumentCompletion, saveDocumentDraft } from '../../services/renewDocument.service.js';
import { uploadStageFile } from '../../services/upload.service.js';
import { OffLeaseModal } from './OffLeaseModal.jsx';
import { NewLeasePage } from './NewLeasePage.jsx';
import { RenewalHandoffModal } from './RenewalHandoffModal.jsx';
import { CompleteDocumentModal } from '../renewDocument/CompleteDocumentModal.jsx';
import { isRateOrAmountHeader } from '../../utils/isRateOrAmountHeader.js';
import { distinctOptionsForColumn } from '../../utils/tableFilters.js';
import { settleSequentially, describeBulkFailures } from '../../utils/bulkRenewalSubmit.js';
import styles from './LeaseExpiryPage.module.css';

// The KPI row shows one card per bucket. Critical/Warning/Safe are combined
// into a single "Upcoming" card (breakdown shown in its footnote) — Overdue
// stays separate since it's the actionable/urgent one, with its own 30/60d
// footnote breakdown.
const BAND_OPTIONS = [
  { value: 'overdue', label: 'Overdue', icon: 'alert', tint: 'error' },
  { value: 'upcoming', label: 'Upcoming', icon: 'clock', tint: 'warn' }
];

// The Ageing filter dropdown — explicit request 2026-10-08 ("add the warning
// filter", then "add the critical"): adds Warning and Critical options
// alongside Overdue/Upcoming, same bands the Upcoming scorecard's own
// footnote buttons already filter to (band === 'warning'/'critical', already
// supported by the filtering logic below) — just reachable straight from the
// dropdown too now. Scorecards above still render from BAND_OPTIONS only,
// unchanged — this doesn't add extra cards.
const BAND_FILTER_OPTIONS = [...BAND_OPTIONS, { value: 'critical', label: 'Critical' }, { value: 'warning', label: 'Warning' }];

const BAND_LABEL = { overdue: 'Overdue', critical: 'Critical', warning: 'Warning', safe: 'Safe' };

/** Backend only classifies "overdue" as one band (days < 0) — the 30d/60d
 *  split shown inside that one card's footnote is computed here from the
 *  same daysLeft value it already sends, no backend change and no extra
 *  cards (one Overdue scorecard total, not three). */
function overdueMagnitudeBucket(item) {
  const magnitude = -item.daysLeft;
  if (magnitude <= 30) return 'le30';
  if (magnitude <= 60) return 'le60';
  return 'over60';
}

/* Kept out of the compact table view and shown only in the row detail panel.
   Location is deliberately NOT in this list (explicit request 2026-11-17,
   "add location table") — it's needed at a glance in the table itself, not
   just on the detail panel. It still shows in the detail panel too, which
   renders every visible column, not just the table's own subset. */
const DETAIL_ONLY_HEADERS = /^(size|type|city|billing cycle|po)$/i;

/* The detail panel's fields, grouped by what they're about rather than shown
   as one flat grid — explicit request 2026-10-08. Matched by header text
   (case-insensitive), same column-agnostic approach DETAIL_ONLY_HEADERS
   above already uses, since the sheet's own header set/order isn't fixed
   here. A header that matches nothing lands in "Other" rather than being
   dropped, so a newly added column is never silently hidden. */
const FIELD_GROUPS = [
  { key: 'identity', label: 'Identity', tone: 'blue', test: /^(container no|order no|customer name|size|type|location|city)$/i },
  { key: 'dates', label: 'Dates & Validity', tone: 'amber', test: /^(deployed date|agreement valid upto|po validity|billing cycle|days left)$/i },
  { key: 'documents', label: 'Documents', tone: 'violet', test: /(pdf|^po$)/i },
  { key: 'sales', label: 'Sales', tone: 'green', test: /^sale person$/i }
];
function fieldGroupFor(header) {
  const h = String(header || '').trim();
  return FIELD_GROUPS.find((g) => g.test.test(h))?.key || 'other';
}
/** Group key ('identity'/'dates'/...) -> its tone ('blue'/'amber'/...). */
function toneForHeader(header) {
  const h = String(header || '').trim();
  return FIELD_GROUPS.find((g) => g.test.test(h))?.tone || 'neutral';
}

/* A table header cell tinted by its field group — same tones as the detail
   panel's cards (blue/amber/violet/green/neutral), so the list and the
   record view read as one colour language rather than two different ones. */
/* Container No, when a row carries more than one (comma-joined, no space —
   the same container recurring across orders) — "TITU9230980,TITU9231099"
   reads as one run-together token with nowhere sane to wrap. Explicit
   request 2026-10-08: this column is never truncated (unlike the rest of the
   row — see .truncateCell / tableColWidths), so this just adds a space after
   the comma for readability; the full value is always on screen, not only
   via the cell's `title`. */
function ContainerCell({ value }) {
  const s = value == null ? '' : String(value).trim();
  return s ? s.replace(/,(?=\S)/g, ', ') : '—';
}

/** The detail footer's status line — an icon in a soft circle + text, instead
 *  of plain grey text sitting next to the action buttons with no visual
 *  weight of its own. */
function FooterNote({ icon, text }) {
  return (
    <span className={styles.footerNoteInner}>
      <span className={styles.footerNoteIcon}><Icon name={icon} size="sm" /></span>
      {text}
    </span>
  );
}

function ColHeader({ label, tone }) {
  const cap = tone.charAt(0).toUpperCase() + tone.slice(1);
  return <span className={`${styles.colHeader} ${styles[`hdr${cap}`]}`}>{label}</span>;
}

/**
 * Lease Expiry — deployed containers approaching/past their lease expiry
 * date. Backed by GET /expiry?filter=pending — `band`/`daysLeft` are
 * pre-computed server-side. Row actions post to /expiry/action with the
 * container number (row[0]) as the identifier, matching the main app.
 */
/** Renew is offered (and the reminder mail goes out) this many days before expiry. Was 15; 30 from 2026-12-22. */
const RENEW_WINDOW_DAYS = 30;

export function LeaseExpiryPage() {
  const { data, loading, error, reload, setData } = useAsync(() => fetchExpiryList(), []);
  // Renew & Document reads the same Deployed-sheet columns this page's
  // Renew/Off-Lease actions write — without this, switching to that page
  // after an action here would still show whatever it last had cached
  // (KeepAlivePages keeps every visited page mounted and only fetches once).
  useAutoRefresh('deployed-sheet', reload);
  const { canAct } = usePermission();
  const canActExpiry = canAct('expiry');
  const { user } = useAuth();

  // "New Lease" moved here from its own sidebar page — explicit request
  // 2026-11-24 ("yah mujhe hai na lease expiry ke yaha tab de do"). Same
  // tab-bar pattern OffLeasePage.jsx already uses.
  const [tab, setTab] = useState('expiry');

  const [search, setSearch] = useState('');
  const debouncedSearch = useDebouncedValue(search, 250);
  const [band, setBand] = useState('');
  const [salePerson, setSalePerson] = useState('');
  const [actionError, setActionError] = useState('');
  const [selectedIdx, setSelectedIdx] = useState(null);
  const [syncing, setSyncing] = useState(false);
  const [syncNote, setSyncNote] = useState('');

  /* Bulk selection, keyed by _idx — see the comment on `rows` above for why
     container number can't be the key here (the same container can
     legitimately appear more than once). Cleared whenever the underlying
     list reloads for ANY reason (manual refresh, the cross-page
     'deployed-sheet' auto-refresh, or a bulk action's own post-write
     reload) — _idx is only stable within one load, so carrying a selection
     across a reload risks it silently pointing at different rows once
     positions shift. */
  const [selectedKeys, setSelectedKeys] = useState(() => new Set());
  useEffect(() => { setSelectedKeys(new Set()); }, [data]);

  /* Off-Lease confirmation — OffLeaseModal.jsx, mirroring RejectModal's
     item/items mutually-exclusive convention (Approval queue) and Stage 1's
     own HoldModal. offLeaseItem/offLeaseItems null = closed. */
  const [offLeaseItem, setOffLeaseItem] = useState(null);
  const [offLeaseItems, setOffLeaseItems] = useState(null);
  const [offLeaseBusy, setOffLeaseBusy] = useState(false);
  const [offLeaseError, setOffLeaseError] = useState('');
  const closeOffLease = () => { setOffLeaseItem(null); setOffLeaseItems(null); setOffLeaseError(''); };

  /* Explicit request 2026-09-29: "Renew" must open the actual Renew form
     immediately, not silently flip a status with no form at all (the old
     runAction(selected, 'Documents Pending') below) — Save/Submit reuse the
     SAME CompleteDocumentModal + backend calls Renew & Document's own
     "Update Agreement" action already uses (see RenewDocumentPage.jsx),
     rather than duplicating that form. renewItem null = closed. */
  const [renewItem, setRenewItem] = useState(null);
  const [renewBusy, setRenewBusy] = useState(false);
  const [renewError, setRenewError] = useState('');
  /* Bulk Renew — REWORKED 2026-11-04. Briefly (2026-10-27 to 2026-11-04) this
     opened the containers one at a time in a queue ("open them one at a
     time", that day's own explicit request) — but the follow-up report that
     same week ("mujhe hai na aesa chhaiye... ek hi form fill karu... sab ek
     saath hona chhaiue... 7 container selct kar raha hu tho 7 hona chhaiye
     hai sab mai update hona chhaiye hai") made clear that wasn't actually
     wanted: ONE form, filled ONCE, applying to every selected container at
     once — the same true-bulk mode (`items`, not `item`) CompleteDocumentModal
     already supports and Renew & Document's own Bulk Save/Submit already
     uses. renewBulkItems null = closed. */
  const [renewBulkItems, setRenewBulkItems] = useState(null);
  const [renewBulkBusy, setRenewBulkBusy] = useState(false);
  const [renewBulkError, setRenewBulkError] = useState('');

  // "Renew via Sales CRM" — separate from the Renew button above, which
  // still drives THIS app's own internal renewal-status workflow
  // unchanged. This one opens the Sales CRM's own form for the salesperson
  // to log the deal itself; see RenewalHandoffModal.jsx.
  const [renewalHandoffItem, setRenewalHandoffItem] = useState(null);

  const headers = data?.headers || [];
  // Container No. alone isn't a unique row identifier — the same container
  // legitimately recurs across multiple orders/billing cycles (see
  // mongoSheetMapping.js's fullRefresh note on the Deployed sheet), so
  // selecting a row by container number could open a DIFFERENT row with the
  // same container. _idx (position in this load) is always unique per row.
  const rows = useMemo(() => (data?.data || []).map((r, i) => ({ ...r, _idx: i })), [data]);

  /* Renewal reminder email links (RenewalReminderLinkPage.jsx) carry
     ?container=&row= so the SSO'd-in KAM lands straight on that one
     container's detail panel instead of the bare list — row is
     getExpiryDataByFilter's own `_rowNum`, container needs a trim since the
     comma-joined multi-order display value (see ContainerCell above) is
     never what a single row's own container cell holds. Only fires once
     per load: an explicit click (setSelectedIdx elsewhere) must always win
     over this, never get silently overridden by a stale query param still
     sitting in the URL. */
  const [searchParams] = useSearchParams();
  const autoSelectedRef = useRef(false);
  useEffect(() => {
    if (autoSelectedRef.current) return;
    if (!rows.length) return;
    const wantContainer = searchParams.get('container');
    const wantRowRaw = searchParams.get('row');
    if (!wantContainer || !wantRowRaw) return;
    const wantRow = Number(wantRowRaw);
    const match = rows.find((r) => r._rowNum === wantRow && String(r.row?.[0] || '').trim() === wantContainer.trim());
    if (match) {
      autoSelectedRef.current = true;
      setSelectedIdx(match._idx);
      /* The reminder mail has two buttons (Renew / Off-Lease): open the form
         that was clicked, with the same rules the detail panel applies —
         Renew only when due within RENEW_WINDOW_DAYS and not already in progress. */
      const action = searchParams.get('action');
      if (action === 'offlease') { setOffLeaseError(''); setOffLeaseItem(match); }
      else if (action === 'renew' && !match.actionStatus && (match.daysLeft == null || match.daysLeft <= RENEW_WINDOW_DAYS)) openRenew(match);
    }
  }, [rows, searchParams]);

  // System-wide: rate/amount/pricing columns are hidden from every data grid.
  const visibleColIdx = useMemo(
    () => headers.map((_, i) => i).filter((i) => !isRateOrAmountHeader(headers[i])),
    [headers]
  );
  // The compact table view drops Size/Type/City — those only show in the detail panel.
  const tableColIdx = useMemo(
    () => visibleColIdx.filter((i) => !DETAIL_ONLY_HEADERS.test(String(headers[i] || '').trim())),
    [visibleColIdx, headers]
  );
  const tableHeaders = tableColIdx.map((i) => headers[i]);
  /* Proportions (table-layout: fixed treats these as ratios of the table's
     own width, not literal minimums — see DataGrid's own colWidths doc
     comment), not literal pixel budgets: Container No and Customer Name get
     real room instead of the same 1/13th share as "PO PDF". Explicit
     request 2026-10-08 — Container No was ellipsis-truncating even at 11
     characters once there were enough other columns. */
  const tableColWidths = useMemo(() => [
    ...tableColIdx.map((ci) => {
      const h = String(headers[ci] || '').trim().toLowerCase();
      if (h === 'container no') return '170px';
      if (h === 'customer name') return '200px';
      // Location holds real place names ("Pune - Chakan", "Navi Mumbai"),
      // so it needs more than the generic share or it ellipsis-truncates.
      if (h === 'location') return '150px';
      return '110px';
    }),
    '90px', // Ageing
    '110px', // Days Left
    '130px', // Renewal Status
    '140px' // Remarks
  ], [tableColIdx, headers]);

  /* Located by header text, not a fixed index -- "Sale Person" is a
     CRM-resolved column expiry.service.js adds to the displayed headers,
     not a fixed position in the underlying sheet. */
  const salePersonColIdx = useMemo(
    () => headers.findIndex((h) => /^sale person$/i.test(String(h || '').trim())),
    [headers]
  );
  const salePersonOptions = useMemo(
    () => distinctOptionsForColumn(rows, salePersonColIdx),
    [rows, salePersonColIdx]
  );

  // For "Renew via Sales CRM" — the exact Customer Name string the picker
  // scopes its container list by (see RenewalHandoffModal.jsx's doc comment
  // on why this must be exact, not fuzzy).
  const customerColIdx = useMemo(
    () => headers.findIndex((h) => /^(customer name|client name)$/i.test(String(h || '').trim())),
    [headers]
  );

  /* Explicit request 2026-09-28: the scorecards (Overdue/Upcoming and their
     ≤30d/Critical/etc. sub-counts) must reflect the selected Sale Person,
     the same way the table below already does — previously they always
     summed EVERY row regardless of this filter. Deliberately its own memo,
     independent of `band`/search (unlike `filtered` below): the band
     sub-buttons read these same counts to render their own labels, so
     computing them off `filtered` (which the band buttons also narrow)
     would make a button's own count shrink to 0 the moment it's clicked. */
  const salePersonFilteredRows = useMemo(() => {
    if (!salePerson || salePersonColIdx < 0) return rows;
    return rows.filter((r) => String((r.row || [])[salePersonColIdx] ?? '').trim() === salePerson);
  }, [rows, salePerson, salePersonColIdx]);

  const bandCounts = useMemo(() => {
    const c = { overdue: 0, critical: 0, warning: 0, safe: 0 };
    for (const r of salePersonFilteredRows) if (r.band && c[r.band] !== undefined) c[r.band] += 1;
    return c;
  }, [salePersonFilteredRows]);

  const overdueBuckets = useMemo(() => {
    const b = { le30: 0, le60: 0, over60: 0 };
    for (const r of salePersonFilteredRows) if (r.band === 'overdue') b[overdueMagnitudeBucket(r)] += 1;
    return b;
  }, [salePersonFilteredRows]);

  const upcomingCount = bandCounts.critical + bandCounts.warning + bandCounts.safe;
  const bandValue = { overdue: bandCounts.overdue, upcoming: upcomingCount };

  const OVERDUE_BUCKET_LABEL = { le30: '≤30d', le60: '31-60d', over60: '60d+' };
  const bandSegments = {
    overdue: Object.entries(OVERDUE_BUCKET_LABEL).map(([bucket, label]) => ({
      key: bucket,
      label: `${label}: ${overdueBuckets[bucket]}`,
      active: band === `overdue-${bucket}`,
      onClick: () => handleBandChange(band === `overdue-${bucket}` ? '' : `overdue-${bucket}`)
    })),
    upcoming: [
      { key: 'critical', label: `Critical (≤7d): ${bandCounts.critical}`, active: band === 'critical', onClick: () => handleBandChange(band === 'critical' ? '' : 'critical') },
      { key: 'warning', label: `Warning (≤30d): ${bandCounts.warning}`, active: band === 'warning', onClick: () => handleBandChange(band === 'warning' ? '' : 'warning') },
      { key: 'safe', label: `Safe: ${bandCounts.safe}`, active: band === 'safe', onClick: () => handleBandChange(band === 'safe' ? '' : 'safe') }
    ]
  };

  const filtered = useMemo(() => {
    let list = rows;
    if (salePerson && salePersonColIdx >= 0) {
      list = list.filter((r) => String((r.row || [])[salePersonColIdx] ?? '').trim() === salePerson);
    }
    if (band === 'upcoming') list = list.filter((r) => r.band !== 'overdue');
    else if (band.startsWith('overdue-')) {
      const bucket = band.slice('overdue-'.length);
      list = list.filter((r) => r.band === 'overdue' && overdueMagnitudeBucket(r) === bucket);
    } else if (band) list = list.filter((r) => r.band === band);
    const term = debouncedSearch.trim().toLowerCase();
    if (term) list = list.filter((r) => (r.row || []).some((v) => String(v ?? '').toLowerCase().includes(term)));
    return list;
  }, [rows, band, salePerson, salePersonColIdx, debouncedSearch]);

  const { page, totalPages, pageRows, setPage, nextPage, prevPage, resetPage } = usePagination(filtered, 10);

  const selected = selectedIdx != null ? filtered.find((it) => it._idx === selectedIdx) : null;

  // Derived from `filtered`, not just the current page, so a selection made
  // on page 1 survives navigating to page 2.
  const selectedItems = useMemo(
    () => filtered.filter((r) => selectedKeys.has(r._idx)),
    [filtered, selectedKeys]
  );
  const toggleRow = (key) => setSelectedKeys((prev) => {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });
  const toggleAllOnPage = () => setSelectedKeys((prev) => {
    const pageKeys = pageRows.map((r) => r._idx);
    const allSelected = pageKeys.length > 0 && pageKeys.every((k) => prev.has(k));
    const next = new Set(prev);
    pageKeys.forEach((k) => (allSelected ? next.delete(k) : next.add(k)));
    return next;
  });

  const handleSearchChange = (v) => { setSearch(v); resetPage(); };
  const handleBandChange = (v) => { setBand(v); resetPage(); };
  const handleSalePersonChange = (v) => { setSalePerson(v); resetPage(); };

  /* "Sale Person" is not this sheet's own column any more — it is resolved
     live from the Sales CRM, which the server caches for 30 minutes. This
     button skips that wait: it makes the server re-read the CRM collection
     now and re-fetches the list, so a company reassigned moments ago shows
     its new owner immediately. It only ever READS the CRM — reassignment
     happens in the Sales CRM and nowhere else. */
  const handleSyncSalePersons = async () => {
    setSyncing(true);
    setSyncNote('');
    setActionError('');
    try {
      const res = await syncSalePersons();
      await reload();
      const at = new Date(res?.syncedAt || Date.now()).toLocaleTimeString();
      setSyncNote(`Sale Person updated from the Sales CRM — ${res?.companies ?? 0} companies, synced ${at}.`);
    } catch (e) {
      setActionError(apiErrorMessage(e));
    } finally {
      setSyncing(false);
    }
  };

  const openRenew = (item) => {
    setRenewError('');
    // No prior draft possible — this container's status isn't even
    // 'Documents Pending' yet (that only happens once Save/Submit below
    // actually runs), so the form starts blank, same as the very first time
    // Renew & Document's own "Update Agreement" ever opens for a container.
    setRenewItem({ containerNo: item.row?.[0], rowNum: item._rowNum, draft: null });
  };

  /** Bulk "Renew" button — opens CompleteDocumentModal in its true-bulk
   *  (`items`) mode: one form, filled once, applied to every selected
   *  container (handleRenewBulkSave/handleRenewBulkSubmit below) — never
   *  marks anything or writes anywhere upfront, same as a single Renew
   *  click until Save/Submit is actually pressed. */
  const startBulkRenew = () => {
    if (!selectedItems.length) return;
    setRenewBulkError('');
    setRenewBulkItems(selectedItems);
  };

  /* Shared by Save and Submit below. Save/Submit on Renew & Document's own
     page can assume the container is ALREADY 'Documents Pending' (that's
     how it got into that page's list) — but this is the FIRST click ever
     for this container, before that status exists, and saveRenewalDraft/
     completeDocStage both refuse to write until it does (see their own
     guards). So this does what the old one-click Renew button used to do
     by itself, THEN builds the same payload shape RenewDocumentPage.jsx's
     buildDocPayload does. ALREADY_PROCESSED (a second Save on the same
     draft, once the status is already set) is expected and harmless here,
     not an error — only a genuine failure result should stop the save.
     actionExpiryRow (plain, Mongo-first), NOT actionExpiryRowSync —
     REVERTED 2026-11-18 (explicit report, "this issue I am facing again
     and again... whatever sheets whenever sheets API is hit... it should
     add the data afterwards", live on this exact Update Agreement form
     hitting "Google Sheets API rate limit was hit"). The _sync call was the
     one remaining LIVE Sheets write in this whole flow — everything else
     (saveRenewalDraftFast/completeDocStageFast) was already Mongo-first.
     ORIGINAL BUG FOUND 2026-10-01: back then, the plain (Fast) action wrote
     Mongo immediately while the real Sheets write landed ~7s later via the
     outbox, but saveRenewalDraft/completeDocStage right below did their own
     LIVE Sheets read to confirm this status — called back-to-back with no
     delay (confirmed live via Sales OS's embed), that read still saw the
     OLD status and failed with "Could not save — try again." The _sync
     variant waited for the real Sheets write before returning so the read
     after it was guaranteed to see it.
     WHY THE FIX ABOVE IS SAFE NOW: saveRenewalDraft/completeDocStage were
     THEMSELVES switched to Mongo-first (saveRenewalDraftFast/
     completeDocStageFast, 2026-10-23) after this comment was first written
     — they now read the SAME Mongo mirror (getMongoRowsWithKeys) this call
     just wrote to (same collection, same row key, same process), not a live
     Sheets read. The race this _sync call existed to dodge no longer
     exists; keeping it synchronous bought nothing but a live Sheets call
     this whole flow didn't need. Sales OS's own equivalent wizard
     (salesOsRenewal.service.js) had the identical "fix" applied for the
     identical, now-stale reason — check whether it needs the same revert. */
  /* BUG FOUND AND FIXED 2026-11-04 ("data save nahi ho raha hai... Draft
     Agreement Value, Draft PO Renew Date, Draft PO Value pls chcek" — live
     on HNKU6097218): this function builds the same payload shape
     RenewDocumentPage.jsx's buildDocPayload does for the SAME shared
     CompleteDocumentModal form (see this function's call sites below) —
     but when Agreement Value/PO Renew Date/Other File were added to that
     form, only buildDocPayload (and PO Value before it) got updated; this
     separate, duplicated copy never did, so anything typed into those 3
     fields via the Lease Expiry page's own "Renew" button was silently
     dropped before it ever reached the backend — not a save failure, a
     field that was never sent in the first place. */
  const buildRenewPayload = async (containerNo, rowNum, payload) => {
    const statusResult = await actionExpiryRow(containerNo, new Date().toISOString(), 'Documents Pending', rowNum);
    if (statusResult !== 'OK' && statusResult !== 'ALREADY_PROCESSED') {
      throw new Error('Could not mark this container for renewal — try again.');
    }
    /* attach/field/rowNum — explicit request 2026-12-03: if Drive's quota
       is exhausted right now, the upload already degrades to "submit
       without this file" (no thrown error) rather than failing the whole
       Save/Submit — this just also means the file isn't lost: it's
       retried in the background and the real URL lands on this exact row
       once Drive accepts it (see upload.controller.js's ATTACH_TARGETS). */
    const [signedCopyUrl, poFileUrl, otherFileUrl] = await Promise.all([
      payload.signedCopy?.url || '',
      payload.poFile?.url || '',
      payload.otherFile?.url || ''
    ]);
    return {
      containerNo,
      renewedDate: payload.renewedDate,
      validTill: payload.validTill,
      signedCopyUrl,
      remarks: payload.remarks,
      userEmail: user?.email || '',
      poNo: payload.poNo,
      poFileUrl,
      billingCycle: payload.billingCycle,
      poValidity: payload.poValidity,
      poValue: payload.poValue,
      agreementValue: payload.agreementValue,
      poRenewDate: payload.poRenewDate,
      otherFileUrl,
      rowNum
    };
  };

  const handleRenewSave = async (payload) => {
    if (!renewItem) return;
    setRenewBusy(true);
    setRenewError('');
    try {
      const body = await buildRenewPayload(renewItem.containerNo, renewItem.rowNum, payload);
      const result = await saveDocumentDraft(body);
      if (result === 'INVALID_STATE') setRenewError('Could not save — try again.');
      else if (result === 'ALREADY_PENDING_APPROVAL') setRenewError('This container already has a submission awaiting Pushpa\'s approval — decide that one first before saving a new draft.');
      else {
        await reload();
        invalidate('deployed-sheet');
        setRenewItem(null);
      }
    } catch (e) {
      setRenewError(apiErrorMessage(e));
    } finally {
      setRenewBusy(false);
    }
  };

  /* Submitting directly from THIS first-ever form (without ever clicking
     Save) is allowed too — the "Expected Flow" only requires Save before
     Submit when the details aren't all ready on the first sitting. */
  const handleRenewSubmit = async (payload) => {
    if (!renewItem) return;
    setRenewBusy(true);
    setRenewError('');
    try {
      const body = await buildRenewPayload(renewItem.containerNo, renewItem.rowNum, payload);
      const result = await submitDocumentCompletion(body);
      if (result === 'INVALID_STATE') setRenewError('Could not submit — try again.');
      else if (result === 'MISSING_PO') setRenewError('A PO number/file URL is required first.');
      else if (result === 'MISSING_AGR') setRenewError('A signed agreement copy URL is required first.');
      else if (result === 'ALREADY_PENDING_APPROVAL') setRenewError('This container already has a submission awaiting Pushpa\'s approval — decide that one first before submitting again.');
      else {
        await reload();
        invalidate('deployed-sheet');
        setRenewItem(null);
      }
    } catch (e) {
      setRenewError(apiErrorMessage(e));
    } finally {
      setRenewBusy(false);
    }
  };

  /* Bulk Renew — explicit report 2026-11-04 (see renewBulkItems' own doc
     comment above): one form, filled once, applied to EVERY selected
     container — mirrors RenewDocumentPage.jsx's own handleBulkDocSubmit/
     handleBulkDocSave exactly (uploads once, settleSequentially so this
     doesn't burst the shared Sheets quota — see that helper's own doc
     comment), with ONE addition: each of these containers, unlike
     RenewDocumentPage.jsx's own bulk flow, is NOT already 'Documents
     Pending' — this is the first-ever click for it (see buildRenewPayload's
     own doc comment above) — so every container gets marked first. */
  const handleRenewBulkSubmit = async (payload) => {
    if (!selectedItems.length) return;
    setRenewBulkBusy(true);
    setRenewBulkError('');
    try {
      // rowNums — explicit request 2026-12-03: ONE shared file applies to
      // every selected container here, so a background-retried upload
      // needs to patch ALL of their rows, not just one (see
      // upload.controller.js's resolveAttachTo for the rowNum-vs-rowNums
      // shape this feeds into).
      const bulkRowNums = selectedItems.map((it) => it._rowNum);
      const [signedCopyUrl, poFileUrl, otherFileUrl] = await Promise.all([
        payload.signedCopy?.url || '',
        payload.poFile?.url || '',
        payload.otherFile?.url || ''
      ]);
      const results = await settleSequentially(selectedItems, async (it) => {
        const containerNo = it.row?.[0];
        const statusResult = await actionExpiryRow(containerNo, new Date().toISOString(), 'Documents Pending', it._rowNum);
        if (statusResult !== 'OK' && statusResult !== 'ALREADY_PROCESSED') {
          throw new Error('Could not mark this container for renewal — try again.');
        }
        const result = await submitDocumentCompletion({
          containerNo,
          renewedDate: payload.renewedDate,
          validTill: payload.validTill,
          signedCopyUrl,
          remarks: payload.remarks,
          userEmail: user?.email || '',
          poNo: payload.poNo,
          poFileUrl,
          billingCycle: payload.billingCycle,
          poValidity: payload.poValidity,
          poValue: payload.poValue,
          agreementValue: payload.agreementValue,
          poRenewDate: payload.poRenewDate,
          otherFileUrl,
          rowNum: it._rowNum
        });
        if (result === 'INVALID_STATE' || result === 'MISSING_PO' || result === 'MISSING_AGR' || result === 'ALREADY_PENDING_APPROVAL') {
          throw new Error(result);
        }
      });
      const failureText = describeBulkFailures(results, selectedItems, 'submitted', apiErrorMessage);
      if (failureText) {
        setRenewBulkError(failureText);
      } else {
        setRenewBulkItems(null);
        setSelectedIdx(null);
        setSelectedKeys(new Set());
      }
      await reload();
      invalidate('deployed-sheet');
    } catch (e) {
      setRenewBulkError(apiErrorMessage(e));
    } finally {
      setRenewBulkBusy(false);
    }
  };

  /* Bulk "Save" — same shape as handleRenewBulkSubmit, but nothing required
     (a draft can be partial) so there's no MISSING_PO/MISSING_AGR case to
     check, and every selected container stays in Documents Pending. */
  const handleRenewBulkSave = async (payload) => {
    if (!selectedItems.length) return;
    setRenewBulkBusy(true);
    setRenewBulkError('');
    try {
      // rowNums — explicit request 2026-12-03: ONE shared file applies to
      // every selected container here, so a background-retried upload
      // needs to patch ALL of their rows, not just one (see
      // upload.controller.js's resolveAttachTo for the rowNum-vs-rowNums
      // shape this feeds into).
      const bulkRowNums = selectedItems.map((it) => it._rowNum);
      const [signedCopyUrl, poFileUrl, otherFileUrl] = await Promise.all([
        payload.signedCopy?.url || '',
        payload.poFile?.url || '',
        payload.otherFile?.url || ''
      ]);
      const results = await settleSequentially(selectedItems, async (it) => {
        const containerNo = it.row?.[0];
        const statusResult = await actionExpiryRow(containerNo, new Date().toISOString(), 'Documents Pending', it._rowNum);
        if (statusResult !== 'OK' && statusResult !== 'ALREADY_PROCESSED') {
          throw new Error('Could not mark this container for renewal — try again.');
        }
        const result = await saveDocumentDraft({
          containerNo,
          renewedDate: payload.renewedDate,
          validTill: payload.validTill,
          signedCopyUrl,
          remarks: payload.remarks,
          poNo: payload.poNo,
          poFileUrl,
          billingCycle: payload.billingCycle,
          poValidity: payload.poValidity,
          poValue: payload.poValue,
          agreementValue: payload.agreementValue,
          poRenewDate: payload.poRenewDate,
          otherFileUrl,
          rowNum: it._rowNum
        });
        if (result === 'INVALID_STATE' || result === 'ALREADY_PENDING_APPROVAL') throw new Error(result);
      });
      const failureText = describeBulkFailures(results, selectedItems, 'saved', apiErrorMessage);
      if (failureText) {
        setRenewBulkError(failureText);
      } else {
        setRenewBulkItems(null);
        setSelectedIdx(null);
        setSelectedKeys(new Set());
      }
      await reload();
      invalidate('deployed-sheet');
    } catch (e) {
      setRenewBulkError(apiErrorMessage(e));
    } finally {
      setRenewBulkBusy(false);
    }
  };

  // Off-Lease is its own workflow (Off-Lease Tracking sheet, 8 stages) — not
  // a plain status flag on this sheet. This must call the same function the
  // Off-Lease page itself uses to add a container, which both creates the
  // tracking row AND marks Deployed sheet Off-Lease in one step; calling the
  // generic runAction here only did the second half, so the container never
  // actually entered the tracking workflow (confirmed 2026-08-08, GESU6329868).
  //
  // Goes through OffLeaseModal (Person Name + optional Remarks) rather than
  // acting instantly on click — same "confirm with a couple of fields
  // first" shape as Stage 1's Hold and Stage 1A's Reject, both built this
  // session. handleOffLeaseSubmit below does the actual write, for both the
  // single-row (offLeaseItem) and bulk (offLeaseItems) case.
  const handleOffLeaseSubmit = async ({ personName, remarks, emailConfirmationUrl, locationChange, intimationDate, finalBillingDate, clientEmailId }) => {
    setOffLeaseBusy(true);
    setOffLeaseError('');
    try {
      if (offLeaseItems) {
        const containers = offLeaseItems.map((it) => it.row?.[0]);
        const results = await Promise.allSettled(
          offLeaseItems.map((it) => trackContainer(it.row?.[0], it._rowNum, remarks, personName, emailConfirmationUrl, false, intimationDate, finalBillingDate, clientEmailId))
        );
        const alreadyExists = results
          .map((r, i) => (r.status === 'fulfilled' && r.value === 'ALREADY_EXISTS' ? containers[i] : null))
          .filter(Boolean);
        const failed = results
          .map((r, i) => (r.status === 'rejected' ? containers[i] : null))
          .filter(Boolean);
        const notes = [];
        if (alreadyExists.length) notes.push(`Already in Off-Lease tracking: ${alreadyExists.join(', ')}.`);
        if (failed.length) notes.push(`Failed: ${failed.join(', ')}.`);
        if (notes.length) setActionError(notes.join(' '));
      } else if (offLeaseItem) {
        const containerNo = offLeaseItem.row?.[0];
        // offLeaseItem._rowNum: this exact Deployed row, not just the
        // container number — see trackContainer's doc comment for why that
        // distinction matters.
        const result = await trackContainer(containerNo, offLeaseItem._rowNum, remarks, personName, emailConfirmationUrl, locationChange, intimationDate, finalBillingDate, clientEmailId);
        if (result === 'ALREADY_EXISTS') setActionError(`${containerNo} is already in Off-Lease tracking.`);
        setSelectedIdx(null);
      }
      closeOffLease();
      // Write, then read — see runAction's identical note above.
      await reload();
      invalidate('deployed-sheet');
    } catch (e) {
      setOffLeaseError(apiErrorMessage(e));
    } finally {
      setOffLeaseBusy(false);
    }
  };

  /* Bulk Off-Lease still works the old way (see handleBulkOffLease below —
     it opens its own modal). Bulk RENEW has been through three shapes:
     (1) originally, a Promise.allSettled write-every-row-then-navigate-away
     to Renew & Document's own bulk form — explicit follow-up 2026-10-27
     ("phel renew kar raha tho direct yah open ho raha tha... aesa nahi hona
     chahiye", "it shouldn't navigate away like that") rejected the
     navigation specifically, not the shared-form idea itself; (2) so it
     became the SAME in-place "Update Agreement" form the single-row flow
     uses (openRenew below), opened ONE CONTAINER AT A TIME in a queue; (3)
     the follow-up report THAT SAME WEEK ("ek hi form fill karu... sab ek
     saath hona chhaiue... 7 container selct kar raha hu tho 7 hona chhaiye
     hai sab mai update hona chhaiye hai", 2026-11-04) made clear the queue
     wasn't what was wanted either — ONE form, filled once, applied to every
     selected container. This final shape keeps what (1)'s rejection asked
     for (no navigation, stays on this page) while finally giving (3)'s
     actual ask (one shared submission, not one-at-a-time) — see
     startBulkRenew/handleRenewBulkSubmit/handleRenewBulkSave below. */

  const handleBulkOffLease = () => {
    if (!selectedItems.length) return;
    setOffLeaseError('');
    setOffLeaseItems(selectedItems);
  };

  /* Patch one row's remark in place (Off-Lease RemarkCell pattern) — avoids
     refetching the whole Deployed list just to reflect a comment save/delete. */
  const patchRemark = (item, remark) => {
    setData((prev) => {
      if (!prev?.data) return prev;
      const next = prev.data.map((r, i) => (i === item._idx ? { ...r, remark } : r));
      return { ...prev, data: next };
    });
  };

  return (
    <>
      <div className={styles.tabRow}>
        <button type="button" className={`${styles.tab} ${tab === 'expiry' ? styles.tabActive : ''}`} onClick={() => setTab('expiry')}>
          Lease Expiry
        </button>
        <button type="button" className={`${styles.tab} ${tab === 'newLease' ? styles.tabActive : ''}`} onClick={() => setTab('newLease')}>
          New Lease
        </button>
      </div>

      {tab === 'newLease' && <NewLeasePage embedded />}

      {tab === 'expiry' && (
        <>
      <PageHeader
        title="Lease Expiry"
        subtitle="Deployed containers approaching or past their lease expiry date"
        actions={
          <>
            <Button variant="secondary" size="sm" loading={syncing} onClick={handleSyncSalePersons}>
              Sync Sale Person
            </Button>
            <Button variant="secondary" size="sm" onClick={reload}>Refresh</Button>
          </>
        }
      />

      <div className={styles.kpiRow}>
        {BAND_OPTIONS.map((b) => (
          <StatCard
            key={b.value}
            icon={b.icon}
            tint={b.tint}
            label={b.label}
            value={bandValue[b.value]}
            footnoteSegments={bandSegments[b.value]}
            active={band === b.value || band.startsWith(`${b.value}-`) || (b.value === 'upcoming' && ['critical', 'warning', 'safe'].includes(band))}
            onClick={() => handleBandChange(band === b.value ? '' : b.value)}
          />
        ))}
      </div>

      <Card>
        {actionError && <p className={styles.actionError}>{actionError}</p>}
        {syncNote && <p className={styles.syncNote}>{syncNote}</p>}

        {!selected ? (
          <>
            <div className={styles.toolbar}>
              <SearchBar value={search} onChange={handleSearchChange} placeholder="Search container, client…" />
              <FilterBar
                filters={[
                  { key: 'band', label: 'Ageing', options: BAND_FILTER_OPTIONS, value: band, onChange: handleBandChange },
                  ...(salePersonColIdx >= 0 && salePersonOptions.length
                    ? [{ key: 'salePerson', label: 'Sale Person', options: salePersonOptions, value: salePerson, onChange: handleSalePersonChange }]
                    : [])
                ]}
              />
            </div>

            {/* WORKFLOW CHANGE 2026-09-03, explicit request: "Renew" used to
                write status 'Renewed' — landing the container in Renew &
                Document's "Renewed" tab, which required a separate "Update
                Period" step before it could move into "Documents Pending".
                That intermediate stop is now skipped entirely: Renew writes
                'Documents Pending' directly, since the Documents tab's own
                form already collects Renewed Date / Valid Till (it doesn't
                need the Renewed tab to have run first — completeDocStage
                only checks the CURRENT status is 'documents pending', not
                how it got there). Renew & Document's own "Renewed" tab/KPI
                stays in the UI but will now always read 0 for new activity;
                My Task's "Renew Pending" tile already sources from the
                'documents' filter (tasks.service.js), so it is unaffected
                and, if anything, now reflects a freshly-renewed container
                sooner. */}
            {canActExpiry && selectedItems.length > 0 && (
              <div className={styles.bulkBar}>
                <span className={styles.bulkCount}>{selectedItems.length} selected</span>
                <Button size="sm" variant="secondary" onClick={() => setSelectedKeys(new Set())}>Clear</Button>
                <Button size="sm" variant="primary" onClick={startBulkRenew}>
                  Renew ({selectedItems.length})
                </Button>
                <Button size="sm" variant="secondary" onClick={handleBulkOffLease}>
                  Off-Lease ({selectedItems.length})
                </Button>
              </div>
            )}

            <DataGrid
              className={styles.wrapTable}
              colWidths={tableColWidths}
              bodyMaxHeight="min(62vh, calc(100vh - 340px))"
              headers={[
                ...tableColIdx.map((ci) => <ColHeader key={ci} label={headers[ci]} tone={toneForHeader(headers[ci])} />),
                <ColHeader key="ageing" label="Ageing" tone="amber" />,
                <ColHeader key="days" label="Days Left" tone="amber" />,
                <ColHeader key="renewal" label="Renewal Status" tone="blue" />,
                <ColHeader key="remarks" label="Remarks" tone="neutral" />
              ]}
              rows={pageRows}
              rowKey={(r) => r._idx}
              loading={loading}
              error={error}
              onRetry={reload}
              selectable={canActExpiry}
              selectedKeys={selectedKeys}
              onToggleRow={toggleRow}
              onToggleAll={toggleAllOnPage}
              emptyMessage="No pending lease expiries"
              renderRow={(values, item) => [
                ...tableColIdx.map((ci) => (
                  <td
                    key={ci}
                    className={`${styles.clickCell}${ci === 0 ? ` ${styles.containerCell}` : ` ${styles.truncateCell}`}`}
                    title={String(values[ci] ?? '').trim() || undefined}
                    onClick={() => setSelectedIdx(item._idx)}
                  >
                    {ci === 0 ? <ContainerCell value={values[ci]} /> : renderCellValue(values[ci])}
                  </td>
                )),
                <td key="band" className={styles.clickCell} onClick={() => setSelectedIdx(item._idx)}>
                  <StatusBadge dot status={BAND_LABEL[item.band] || '—'} />
                </td>,
                <td key="days" className={styles.clickCell} onClick={() => setSelectedIdx(item._idx)}>
                  {formatDays(item.daysLeft)}
                  {validSourceNote(item.validSource) && (
                    <div className={styles.validSourceNote}>{validSourceNote(item.validSource)}</div>
                  )}
                </td>,
                <td key="renewalStatus" className={styles.clickCell} onClick={() => setSelectedIdx(item._idx)}>
                  {item.actionStatus ? <StatusBadge dot status={item.actionStatus} /> : '—'}
                </td>,
                <td key="remark" className={`${styles.clickCell} ${styles.remarkTd}`} onClick={() => setSelectedIdx(item._idx)}>
                  {item.remark
                    ? <span className={styles.remarkPreview} title={item.remark}>{item.remark}</span>
                    : <span className={styles.remarkEmpty}>—</span>}
                </td>
              ]}
            />

            <Pagination page={page} totalPages={totalPages} onPrev={prevPage} onNext={nextPage} onPage={setPage} />
          </>
        ) : (
          <LeaseExpiryDetail
            item={selected}
            headers={headers}
            visibleColIdx={visibleColIdx}
            total={filtered.length}
            canAct={canActExpiry}
            onBack={() => setSelectedIdx(null)}
            onRenew={() => openRenew(selected)}
            onOffLease={() => { setOffLeaseError(''); setOffLeaseItem(selected); }}
            onRenewViaSalesCrm={customerColIdx >= 0 ? () => setRenewalHandoffItem(selected) : null}
            onRemarkSaved={patchRemark}
          />
        )}
      </Card>

      <OffLeaseModal
        open={!!(offLeaseItem || offLeaseItems)}
        item={offLeaseItem}
        items={offLeaseItems}
        submitting={offLeaseBusy}
        error={offLeaseError}
        onClose={closeOffLease}
        onSubmit={handleOffLeaseSubmit}
        onUploadFile={uploadStageFile}
      />

      <RenewalHandoffModal
        open={!!renewalHandoffItem}
        company={renewalHandoffItem ? String(renewalHandoffItem.row?.[customerColIdx] || '').trim() : ''}
        defaultContainer={renewalHandoffItem?.row?.[0]}
        onClose={() => setRenewalHandoffItem(null)}
      />

      {/* BUG FOUND AND FIXED 2026-09-28: openRenew/handleRenewSave/
          handleRenewSubmit were all wired up (state, handlers) but this
          element itself was never actually added to the render tree — every
          click correctly set renewItem, but nothing was reading it, so
          "Renew" visibly did nothing. */}
      <CompleteDocumentModal
        open={!!renewItem}
        item={renewItem}
        submitting={renewBusy}
        error={renewError}
        onClose={() => setRenewItem(null)}
        onSubmit={handleRenewSubmit}
        onSave={handleRenewSave}
      />

      {/* Bulk Renew — true-bulk (`items`) mode, same shared-form-for-all
          behaviour as Renew & Document's own Bulk Save/Submit; see
          renewBulkItems' own doc comment above for why this replaced the
          one-at-a-time queue. */}
      <CompleteDocumentModal
        open={!!renewBulkItems}
        items={renewBulkItems ? renewBulkItems.map((it) => ({ containerNo: it.row?.[0], rowNum: it._rowNum })) : null}
        submitting={renewBulkBusy}
        error={renewBulkError}
        onClose={() => setRenewBulkItems(null)}
        onSubmit={handleRenewBulkSubmit}
        onSave={handleRenewBulkSave}
      />
        </>
      )}
    </>
  );
}

function LeaseExpiryDetail({ item, headers, visibleColIdx, total, canAct, onBack, onRenew, onOffLease, onRenewViaSalesCrm, onRemarkSaved }) {
  const containerNo = item.row?.[0];
  // Once Renew has been clicked, this container stays here (it can be
  // renewed again in future) but is already in progress on Renew & Document
  // — re-clicking Renew would just bounce off the backend's ALREADY_PROCESSED
  // guard, so swap the button for a status note instead of leaving a
  // confusing dead-end action visible.
  const inProgress = !!item.actionStatus;
  // Renew only needs to be offered once the lease is actually approaching —
  // a container freshly renewed for another year+ has nothing to act on
  // yet. Reappears on its own once daysLeft (the sooner of Agreement Valid
  // Upto / PO Validity — see getExpiryDataByFilter's Math.min) drops to 15
  // or below, same threshold whether this is its first renewal or its
  // fifth. `daysLeft == null` (neither date on record) still shows it —
  // nothing to compute a window from, so the old "always available" default
  // applies rather than hiding it with no way back.
  const dueSoon = item.daysLeft == null || item.daysLeft <= RENEW_WINDOW_DAYS;

  return (
    <div>
      <Button variant="secondary" size="sm" onClick={onBack} className={styles.backBtn}>← Back to List ({total})</Button>

      <div className={styles.detailCard}>
        <div className={styles.detailHeader}>
          <div>
            <h4 className={styles.detailTitle}>{containerNo}</h4>
          </div>
          <div className={styles.actionsCell}>
            {inProgress && <StatusBadge status={item.actionStatus} />}
            <StatusBadge status={BAND_LABEL[item.band] || '—'} />
          </div>
        </div>

        <div className={styles.groupRow}>
          {FIELD_GROUPS.concat([{ key: 'other', label: 'Other', tone: 'neutral' }]).map((g) => {
            const entries = visibleColIdx
              .filter((ci) => fieldGroupFor(headers[ci]) === g.key)
              .map((ci) => ({ key: ci, label: headers[ci] || `Column ${ci + 1}`, value: renderCellValue(item.row[ci]) }));
            // "Days Left" isn't a sheet column — it's computed — so it joins
            // the Dates group here rather than via fieldGroupFor's text match.
            if (g.key === 'dates') {
              entries.push({
                key: 'daysLeft',
                label: 'Days Left',
                value: (
                  <>
                    {formatDays(item.daysLeft)}
                    {validSourceNote(item.validSource) && (
                      <span className={styles.validSourceNote}> &middot; {validSourceNote(item.validSource)}</span>
                    )}
                  </>
                )
              });
            }
            if (!entries.length) return null;
            // Two fields per row, with a divider line under each full row —
            // half the height of one column, and the divider always spans
            // the row's full width (a per-field divider alone reads oddly
            // once two sit side by side).
            const fieldRows = [];
            for (let i = 0; i < entries.length; i += 2) fieldRows.push(entries.slice(i, i + 2));
            return (
              <div key={g.key} className={`${styles.group} ${styles[`tone${g.tone[0].toUpperCase()}${g.tone.slice(1)}`]}`}>
                <div className={styles.groupLabel}>{g.label}</div>
                <div className={styles.detailGrid}>
                  {fieldRows.map((row, i) => (
                    <div key={i} className={styles.fieldRow}>
                      {row.map((f) => (
                        <div key={f.key} className={styles.detailField}>
                          <div className={styles.detailLabel}>{f.label}</div>
                          <div className={styles.detailValue}>{f.value}</div>
                        </div>
                      ))}
                    </div>
                  ))}
                </div>
              </div>
            );
          })}
        </div>

        <div className={styles.remarkBlock}>
          <ExpiryRemarkCell item={item} canAct={canAct} onSaved={onRemarkSaved} detail />
        </div>

        <div className={styles.detailFooter}>
          {canAct ? (
            <>
              <div className={styles.footerNote}>
                {inProgress && <FooterNote icon="check-circle" text="Sent for renewal — continue from Renew & Document" />}
                {!inProgress && !dueSoon && (
                  <FooterNote icon="clock" text={`Not due yet — Renew reappears within ${RENEW_WINDOW_DAYS} days of expiry (${formatDays(item.daysLeft)} left)`} />
                )}
              </div>
              <div className={styles.actionsCell}>
                {!inProgress && dueSoon && <Button size="lg" variant="primary" onClick={onRenew}>Renew</Button>}
                <Button size="lg" variant="secondary" onClick={onOffLease}>Off-Lease</Button>
                {/* Separate from the internal Renew above — this opens the
                    Sales CRM's OWN renewal-entry form (Grade/Rate/Type/
                    Product/Addendum) for the salesperson to log the deal
                    there. Available regardless of the 15-day/in-progress
                    gating above: a company can legitimately be re-negotiated
                    well ahead of the container's own expiry window. */}
                {onRenewViaSalesCrm && (
                  <Button size="lg" variant="secondary" onClick={onRenewViaSalesCrm}>Renew via Sales CRM</Button>
                )}
              </div>
            </>
          ) : (
            <span className={styles.viewOnlyIcon}>View Only</span>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * Inline remark cell — same interaction shape as Off-Lease OrderBookView's
 * RemarkCell (New / Edit / Delete in place), but plain text against one
 * Deployed-sheet cell rather than a rich-text thread.
 */
function ExpiryRemarkCell({ item, canAct, onSaved, detail = false }) {
  const containerNo = item.row?.[0];
  const [local, setLocal] = useState(null);
  const saved = local != null ? local : String(item.remark || '').trim();

  useEffect(() => { setLocal(null); }, [item._idx, item.remark]);

  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);

  const beginNew = () => {
    setDraft('');
    setError('');
    setOpen(true);
  };
  const beginEdit = () => {
    setDraft(saved);
    setError('');
    setOpen(true);
  };
  const cancel = () => {
    setOpen(false);
    setDraft('');
    setError('');
  };

  const persist = async (text) => {
    setBusy(true);
    setError('');
    try {
      const res = await saveExpiryRowRemark(containerNo, text, item._rowNum);
      const next = String(res?.remark ?? text).trim();
      setLocal(next);
      setOpen(false);
      setConfirmDelete(false);
      setDraft('');
      onSaved?.(item, next);
    } catch (e) {
      setError(apiErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className={`${styles.remarkCol}${detail ? ` ${styles.remarkColDetail}` : ''}`}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <div className={styles.remarkSideLabel}>Remark</div>

      {!open && (
        <div className={styles.remarkShow}>
          {saved
            ? <div className={styles.remarkText}>{saved}</div>
            : <p className={styles.remarkEmpty}>—</p>}

          {canAct && (
            <div className={styles.remarkShowActions}>
              {saved ? (
                <>
                  <button type="button" className={styles.remarkAdd} onClick={beginEdit} disabled={busy}>
                    <Icon name="edit" className={styles.remarkAddIcon} />
                    Edit
                  </button>
                  <button
                    type="button"
                    className={`${styles.remarkAdd} ${styles.remarkDelete}`}
                    onClick={() => setConfirmDelete(true)}
                    disabled={busy}
                  >
                    Delete
                  </button>
                </>
              ) : (
                <button type="button" className={styles.remarkAdd} onClick={beginNew} disabled={busy}>
                  <Icon name="edit" className={styles.remarkAddIcon} />
                  New
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {open && (
        <div className={styles.remarkEditor}>
          <textarea
            className={styles.remarkInput}
            rows={detail ? 3 : 2}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="Add a remark…"
            disabled={busy}
            autoFocus
          />
          {error && <p className={styles.remarkError}>{error}</p>}
          <div className={styles.remarkEditorActions}>
            <Button size="sm" variant="secondary" disabled={busy} onClick={cancel}>Cancel</Button>
            <Button
              size="sm"
              variant="primary"
              loading={busy}
              disabled={busy || !draft.trim() || draft.trim() === saved}
              onClick={() => persist(draft)}
            >
              {saved ? 'Update' : 'Save'}
            </Button>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={confirmDelete}
        title="Delete remark?"
        message="This removes the remark from this lease record. You can add a new one later."
        confirmLabel="Delete"
        danger
        loading={busy}
        onClose={() => !busy && setConfirmDelete(false)}
        onConfirm={() => persist('')}
      />
    </div>
  );
}

function formatDays(daysLeft) {
  if (typeof daysLeft !== 'number') return '—';
  if (daysLeft < 0) return `${Math.abs(daysLeft)}d overdue`;
  if (daysLeft === 0) return 'Today';
  return `${daysLeft}d left`;
}

/** Only shown for the "exactly one of the two is valid" case (validSource
 *  'agreement'/'po') — 'both'/'none' are already self-evident from the band
 *  (Safe / Overdue) without needing to name which date, per the explicit
 *  "clearly identify which date is valid" requirement for the partial case. */
function validSourceNote(validSource) {
  if (validSource === 'agreement') return 'Agreement valid';
  if (validSource === 'po') return 'PO valid';
  return null;
}
