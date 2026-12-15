import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { PageHeader, Card, Button, SearchBar, ErrorState, EmptyState } from '../../components/ui/index.js';
import { SkeletonTable } from '../../components/ui/Skeleton.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { useDebouncedValue } from '../../hooks/useDebouncedValue.js';
import { fetchPoAgreementTracker } from '../../services/poAgreementTracker.service.js';
import { ROUTES } from '../../constants/routes.js';
import { AddPeriodModal } from './AddPeriodModal.jsx';
import styles from './PoAgreementTrackerPage.module.css';

const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/* Explicit request 2026-10-16 ("only one col green and red only"): dropped
   to two bands at the time. Explicit request 2026-10-23 ("vaild date 30
   daye before this row is grey remondi gaye its one month for vaild
   expeiry noti fire"): brought back a middle "due soon" tier — a date
   within 30 days (inclusive) of today, not yet overdue — so a row can be
   flagged as a reminder BEFORE it actually lapses, not just after. Same
   day, immediate follow-up ("due date yah bhi grey ho jaye not red...
   due date gery ho jaye not red col"): overdue now gets the SAME grey/amber
   treatment as due-soon, not red — red is dropped from this page entirely,
   only Safe stays green. `overdue` and `dueSoon` are kept as distinct band
   values (still useful internally — e.g. a future tooltip/sort), just
   styled identically now. Local, page-only — does not touch
   expiry.service.js's own 4-band logic used elsewhere. */
function bandForDate(dateStr, today) {
  if (!dateStr) return null;
  const d = new Date(`${dateStr}T00:00:00`);
  if (Number.isNaN(d.getTime())) return null;
  if (d < today) return 'overdue';
  const daysLeft = Math.round((d - today) / 86400000);
  return daysLeft <= 30 ? 'dueSoon' : 'safe';
}

// As TEXT color for the Agreement/PO Date columns only. No red on this page
// anymore (explicit request 2026-10-23) — overdue and due-soon both show
// the same amber/warn tone, only Safe is green. The month checkboxes
// themselves don't use this (see BAND_COLOR_VAR's own comment below).
const BAND_TEXT_TONE = { overdue: 'textWarn', dueSoon: 'textWarn', safe: 'textOk' };
// Explicit, repeated request 2026-10-19 ("red chcek box nahi chahiye...
// bas red kuch nahi"): the month checkboxes were green (covered) or blank
// (not) for a long stretch — no red for an overdue/lapsed month. REVERSED
// 2026-11-05 ("pending for red not dark red light red show"): a pending
// (past/current, not-yet-covered) month now gets a soft red fill instead of
// a plain gray outline, using this app's own --error-bg/--error tokens
// (already a light red in both themes — see tokens.css) rather than a new
// harsh/dark red. Colored inline (border + fill) rather than via CSS class,
// since a checkbox needs both colors set together.
const BAND_COLOR_VAR = {
  safe: 'var(--success)',
  none: 'var(--text-3)',
  pending: 'var(--error)',
  pendingBg: 'var(--error-bg)'
};

/** "YYYY-MM-DD" -> "DD-MM-YYYY", matching this app's own date display convention elsewhere. */
function formatDisplayDate(dateStr) {
  if (!dateStr) return '—';
  const [y, m, d] = dateStr.split('-');
  return `${d}-${m}-${y}`;
}

/** "YYYY-MM-DD" -> "DD-MM", for the timeline chart's own compact segment labels
 *  (the year is already carried by the axis ticks beneath). */
function formatShortDate(dateStr) {
  const [, m, d] = dateStr.split('-');
  return `${d}-${m}`;
}

/** Month index (0-11) if `dateStr` ("YYYY-MM-DD") falls in the given year, else null. */
function monthOfYear(dateStr, year) {
  if (!dateStr) return null;
  const [y, m] = dateStr.split('-').map(Number);
  return y === year ? m - 1 : null;
}

/**
 * The portion of [startStr, endStr] (inclusive) that falls within the given
 * year, as {from, to} month-index numbers (0-11) — or null if there's no
 * start date, no overlap with this year, or the dates are the wrong way
 * round (seen in real data — a stray reversed Agreement Date entry; treated
 * as untrustworthy rather than drawn as a backwards range). A span that
 * starts before or ends after the displayed year is clipped to Jan / Dec,
 * so it visually continues off either edge.
 */
function coverageMonthsForYear(startStr, endStr, year) {
  if (!startStr || !endStr) return null;
  const start = new Date(`${startStr}T00:00:00`);
  const end = new Date(`${endStr}T00:00:00`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start > end) return null;
  const yearStart = new Date(year, 0, 1);
  const yearEnd = new Date(year, 11, 31);
  if (end < yearStart || start > yearEnd) return null;
  return {
    from: start < yearStart ? 0 : start.getMonth(),
    to: end > yearEnd ? 11 : end.getMonth()
  };
}

/**
 * Resolves the final checkbox coverage range for ONE date (Agreement or PO)
 * on one container, as a single {from, to} month-index range (or null for
 * no coverage at all). Lacking a real Agreement Start Date on file (most
 * containers), this went through several reversals on 2026-10-23 before
 * landing on a rule confirmed against two concrete, contradictory-looking
 * examples in the same sitting:
 *
 *   - TRIU6680016 (deployed 13-12-2021, valid till 31-03-2026, ALREADY
 *     OVERDUE as of today): confirmed answer "deploy date through March" —
 *     a RANGE, Jan (or deploy month, if later) through the valid-till
 *     month.
 *   - CICU8118167 (deployed 01-04-2018, valid till 31-12-2026, NOT YET
 *     DUE): confirmed answer "only December" — a single month, no range at
 *     all, Jan-Nov all blank.
 *
 * The difference is `band` (overdue vs. not): once a date is overdue, a
 * Jan-start range is read as "this has been sitting unrenewed all year" —
 * informative. For a date not yet due, there's no real evidence of
 * coverage before the end date (no start date on file, remember), so
 * inventing one is just wrong — a single dot at the real date is all
 * that's actually known.
 *
 * Still clamped so it never starts before the container's own Deployed
 * Date — explicit request 2026-10-23 ("deployed date alag hai, april mein
 * hai tho jan to mar checkbox nahi aana chahiye"): a month before the
 * container was even deployed must never show as covered, regardless of
 * what an Agreement Start Date on file says, or whether overdue.
 *
 * An "extend ticks through the current month once overdue" (i.e. past the
 * real valid-till date) was ALSO tried and reverted the same day — verified
 * against APRU5091041 and TRIU6618581: a date's own real range/end is
 * correct and should never be padded PAST it just because the container
 * hasn't been off-leased yet. Do not re-add that.
 */
function resolveCoverageRange({ startStr, endStr, band, deployedDate, year }) {
  const raw = coverageMonthsForYear(startStr, endStr, year);
  let range = raw;
  if (!range) {
    const singleMonth = monthOfYear(endStr, year);
    if (singleMonth !== null) {
      range = band === 'overdue' ? { from: 0, to: singleMonth } : { from: singleMonth, to: singleMonth };
    }
  }

  if (range && deployedDate) {
    const [dy, dm] = deployedDate.split('-').map(Number);
    if (dy > year) range = null; // not deployed yet as of this year at all
    else if (dy === year) {
      const deployMonth = dm - 1;
      range = deployMonth > range.to ? null : { from: Math.max(range.from, deployMonth), to: range.to };
    }
  }

  return range;
}

/** True when month `m` (0-11) of `year` is covered by EITHER the current
 *  period's own {from,to} range OR any backfilled historical period of the
 *  matching type — explicit request 2026-11-04 (see AddPeriodModal.jsx /
 *  poAgreementHistory.service.js). Each history entry always carries a
 *  real start AND end date (the backfill form requires both), so it uses
 *  the plain coverageMonthsForYear directly — none of resolveCoverageRange's
 *  single-month/deploy-date/overdue heuristics apply, those exist only for
 *  the CURRENT period's own often-incomplete data. */
/* BUG FOUND AND FIXED 2026-12-15 (live crash on /po-agreement-tracker:
   "Cannot read properties of null (reading 'from')" — the whole page
   went to the error boundary). This used to return a plain boolean, and
   the caller then read `range.from` to build the cell tooltip. But the
   two halves of the OR are not the same object: a month can be covered
   by a BACKFILLED history entry while the CURRENT period's own `range`
   is null (resolveCoverageRange returns null whenever the container has
   no usable current start/valid-till, or was deployed after the covered
   month) — so `covered === true` never implied `range !== null`.
   Triggered live by the AAK India agreement period backfilled onto
   CICU8118070/CICU8118167 at 09:03 today: history covered Nov-Dec, the
   current range was null, and every render of those two cells threw.
   Returning the period that actually did the covering removes the
   mismatch by construction — the caller can no longer reach for a range
   that was not the one consulted. */
function coveringPeriodFor(m, range, history, year) {
  if (range && m >= range.from && m <= range.to) return { range, source: 'current' };
  for (const h of history || []) {
    const r = coverageMonthsForYear(h.startDate, h.endDate, year);
    if (r && m >= r.from && m <= r.to) return { range: r, source: 'history', entry: h };
  }
  return null;
}

/**
 * PO & Agreement Tracker — explicit request 2026-10-16: a year-wide view
 * (Jan..Dec as columns) of every deployed container's Agreement Valid Upto
 * / PO Validity dates, colored by urgency. Backed by
 * GET /dashboard/po-agreement-tracker (dashboard.service.js's
 * getPoAgreementTrackerData, itself reusing getExpiryDataByFilter('pending',
 * null) — the same unscoped "every deployed container" list Lease Expiry's
 * own digest email already uses).
 *
 * Agreement shows a checked box for every month covered by its start date
 * (joined from the "New lease reff" sheet's own Agreement Date column —
 * see _agreementStartDateMap, backend/src/services/expiry.service.js) to
 * its valid-upto date. That start date only exists for containers entered
 * through that sheet (~15% of today's deployed fleet) — a container
 * without one shows no checked months (an empty outline only), same as PO
 * always shows (a single end-date dot): no PO start date is tracked
 * anywhere in this system.
 *
 * Originally shipped with a Day view (one month, by day) alongside this;
 * dropped per explicit follow-up request ("ONLY YEAR VIEW") — Year view is
 * now the only mode.
 */
export function PoAgreementTrackerPage() {
  const { data, loading, error, reload } = useAsync(fetchPoAgreementTracker, []);
  const navigate = useNavigate();
  const [yearOffset, setYearOffset] = useState(0);
  const [search, setSearch] = useState('');
  const debouncedSearch = useDebouncedValue(search, 200);
  const [onlyThisYear, setOnlyThisYear] = useState(false);
  // "one PO wise view and one agreement wise view" — explicit request
  // 2026-10-16: the combined grid (Agreement checkbox + PO dot in the same
  // cell) got cluttered/confusing once both started actually showing ticks.
  // Splitting into two toggleable views instead of showing both at once.
  const [dataView, setDataView] = useState('agreement'); // 'agreement' | 'po'
  // Explicit request 2026-10-16 ("click the ticket open PO"): clicking a
  // row opens a read-only detail panel in place of the table, same swap-
  // in-place pattern Lease Expiry/Renew & Document already use for their
  // own row detail. No edit form here — this page lists EVERY deployed
  // container, not just ones in the 'Documents Pending' stage that can
  // actually be saved; Edit instead hands off to Renew & Document, which
  // already gates correctly.
  const [selected, setSelected] = useState(null);
  // "Add Period" — explicit request 2026-11-04 ("create the one form and
  // gap data file backdata filed"): see AddPeriodModal.jsx's own header
  // comment. addPeriodFor: null when opened from the toolbar (unscoped,
  // search any container) or {container, clientName} when opened from one
  // row's own detail panel (explicit follow-up: "add period sperate add
  // the indivual spetare from" — pre-filled, no search needed).
  const [addPeriodOpen, setAddPeriodOpen] = useState(false);
  const [addPeriodFor, setAddPeriodFor] = useState(null);
  const openAddPeriod = (forContainer) => { setAddPeriodFor(forContainer || null); setAddPeriodOpen(true); };

  /* Row multi-select — explicit request 2026-12-01 ("multiple select option
     open one form only and update multiple select"): a checkbox per row
     lets several containers be picked at once, then ONE "Add Period" form
     (opened via openBulkAddPeriod below) saves the same period against all
     of them — AddPeriodModal's own bulk mode (see its header comment).
     Keyed by container number -> {container, clientName}, not just a Set of
     numbers, so the modal still has clientName once it opens without a
     second lookup. */
  const [bulkSelection, setBulkSelection] = useState(() => new Map());
  const toggleBulkRow = (c) => {
    setBulkSelection((prev) => {
      const next = new Map(prev);
      if (next.has(c.container)) next.delete(c.container);
      else next.set(c.container, { container: c.container, clientName: c.clientName });
      return next;
    });
  };
  const clearBulkSelection = () => setBulkSelection(new Map());
  const openBulkAddPeriod = () => { setAddPeriodFor({ bulk: [...bulkSelection.values()] }); setAddPeriodOpen(true); };
  // Surfaced after a bulk save — AddPeriodModal is already closed by the
  // time a partial failure is known, so this banner (not the modal's own
  // error text) is what the user actually sees, same reasoning
  // LeaseExpiryPage.jsx's handleOffLeaseSubmit uses for its own bulk
  // Off-Lease action.
  const [bulkSaveError, setBulkSaveError] = useState('');
  const handleAddPeriodSaved = (info) => {
    setBulkSaveError(info?.failedContainers?.length
      ? `Failed to save for: ${info.failedContainers.join(', ')}. Everything else was saved.`
      : '');
    clearBulkSelection();
    reload();
  };

  const today = useMemo(() => { const d = new Date(); d.setHours(0, 0, 0, 0); return d; }, []);
  const displayedYear = today.getFullYear() + yearOffset;
  const monthList = useMemo(() => Array.from({ length: 12 }, (_, i) => i), []);

  const containers = data?.containers || [];
  const filtered = useMemo(() => {
    const term = debouncedSearch.trim().toLowerCase();
    let out = containers;
    if (term) out = out.filter((c) => c.container.toLowerCase().includes(term) || c.clientName.toLowerCase().includes(term));
    // Explicit request 2026-10-19 ("do not show this", pointing at rows
    // with no PO Date at all) — a container with no date on record for
    // the view you're actually looking at (Agreement wise needs an
    // Agreement Date, PO wise needs a PO Date) is just noise there, not a
    // real "nothing due" case. Hidden instead of shown as an empty/blank
    // row. Still reachable from the OTHER view if it has data there.
    out = out.filter((c) => (dataView === 'po' ? c.poDate : c.agreementDate));
    if (onlyThisYear) {
      out = out.filter((c) => monthOfYear(c.agreementDate, displayedYear) !== null || monthOfYear(c.poDate, displayedYear) !== null);
    }
    return out;
  }, [containers, debouncedSearch, onlyThisYear, displayedYear, dataView]);

  // "AGRMENT WISE AND PO WISE" totals — explicit request 2026-10-16: how
  // many of the currently-shown containers have an Agreement date vs a PO
  // date due in the displayed year, counted separately (a container can
  // count toward both, or neither).
  const agreementDueCount = useMemo(
    () => filtered.filter((c) => monthOfYear(c.agreementDate, displayedYear) !== null).length,
    [filtered, displayedYear]
  );
  const poDueCount = useMemo(
    () => filtered.filter((c) => monthOfYear(c.poDate, displayedYear) !== null).length,
    [filtered, displayedYear]
  );

  return (
    <>
      <PageHeader
        title="PO & Agreement Tracker"
        subtitle="Agreement and PO validity dates across every deployed container"
        actions={(
          <>
            <Button variant="primary" size="sm" onClick={() => openAddPeriod(null)}>Add Period</Button>
            <Button variant="secondary" size="sm" onClick={reload}>Refresh</Button>
          </>
        )}
      />
      <Card>
        <div className={styles.toolbar}>
          <SearchBar value={search} onChange={setSearch} placeholder="Search container, client…" />
          <div className={styles.viewToggle}>
            <button type="button" className={dataView === 'agreement' ? styles.viewBtnActive : styles.viewBtn} onClick={() => setDataView('agreement')}>Agreement wise</button>
            <button type="button" className={dataView === 'po' ? styles.viewBtnActive : styles.viewBtn} onClick={() => setDataView('po')}>PO wise</button>
          </div>
          <label className={styles.checkboxLabel}>
            <input type="checkbox" checked={onlyThisYear} onChange={(e) => setOnlyThisYear(e.target.checked)} />
            Only show containers due this year
          </label>
          <div className={styles.monthNav}>
            <button type="button" className={styles.navBtn} onClick={() => setYearOffset((y) => y - 1)} aria-label="Previous year">‹</button>
            <span className={styles.monthLabel}>{displayedYear}</span>
            <button type="button" className={styles.navBtn} onClick={() => setYearOffset((y) => y + 1)} aria-label="Next year">›</button>
            {yearOffset !== 0 && <button type="button" className={styles.todayBtn} onClick={() => setYearOffset(0)}>This year</button>}
          </div>
        </div>

        {bulkSaveError && <p className={styles.bulkError}>{bulkSaveError}</p>}

        {!selected && bulkSelection.size > 0 && (
          <div className={styles.bulkBar}>
            <span><strong>{bulkSelection.size}</strong> container{bulkSelection.size === 1 ? '' : 's'} selected</span>
            <Button variant="primary" size="sm" onClick={openBulkAddPeriod}>Add Period for selected</Button>
            <Button variant="secondary" size="sm" onClick={clearBulkSelection}>Clear selection</Button>
          </div>
        )}

        {!selected && <div className={styles.legend}>
          <span className={styles.legendItem}><span className={`${styles.dot} ${styles.warn}`} />Overdue or due within 30 days (row highlighted)</span>
          <span className={styles.legendItem}><span className={`${styles.dot} ${styles.ok}`} />Safe</span>
          <span className={styles.legendDivider} />
          {/* Updated 2026-10-23 to match resolveCoverageRange's own doc
              comment — keep these in sync. Reversed 2026-11-05 ("pending for
              red not dark red light red show"): a pending (not-yet-covered)
              month is now a soft red fill, not a plain gray outline — see
              BAND_COLOR_VAR's own comment above. */}
          {dataView === 'po' ? (
            <span className={styles.legendItem}><span className={styles.checkbox} style={{ borderColor: 'var(--text-3)' }} />PO (checked = covered month, Agreement's own start date to PO valid-upto when on file — otherwise just the valid-upto month, or Jan through valid-upto if already overdue)</span>
          ) : (
            <span className={styles.legendItem}><span className={styles.checkbox} style={{ borderColor: 'var(--text-3)' }} />Agreement (checked = covered month, start date to valid-upto when on file — otherwise just the valid-upto month, or Jan through valid-upto if already overdue)</span>
          )}
          <span className={styles.legendItem}><span className={styles.checkbox} style={{ borderColor: BAND_COLOR_VAR.pending, background: BAND_COLOR_VAR.pendingBg }} />Pending — not yet covered</span>
        </div>}

        {!error && !loading && !!filtered.length && !selected && (
          <div className={styles.totals}>
            <span><strong>{agreementDueCount}</strong> agreement{agreementDueCount === 1 ? '' : 's'} due in {displayedYear}</span>
            <span><strong>{poDueCount}</strong> PO{poDueCount === 1 ? '' : 's'} due in {displayedYear}</span>
          </div>
        )}

        {error && <ErrorState message={error} onRetry={reload} />}
        {!error && loading && <SkeletonTable columns={7} rows={10} />}
        {!error && !loading && !filtered.length && <EmptyState message="No containers found" />}
        {!error && !loading && filtered.length > 0 && selected && (
          <PoAgreementDetail
            container={selected}
            onBack={() => setSelected(null)}
            onEdit={() => navigate(ROUTES.RENEW_DOCUMENT, { state: { focusContainer: selected.container } })}
            onAddPeriod={() => openAddPeriod({ container: selected.container, clientName: selected.clientName })}
          />
        )}
        {!error && !loading && filtered.length > 0 && !selected && (
          <div className={styles.scrollWrap}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th className={styles.colCheck} />
                  <th className={styles.colContainer}>Container</th>
                  <th className={styles.colClient}>Client</th>
                  <th className={styles.colCompact}>Size / Type</th>
                  <th className={styles.colCompact}>Location</th>
                  <th className={styles.colDate}>Deployed Date</th>
                  <th className={styles.colDate}>Agreement Date</th>
                  <th className={styles.colDate}>PO Date</th>
                  {monthList.map((m) => (
                    <th key={m} className={displayedYear === today.getFullYear() && m === today.getMonth() ? styles.todayCol : undefined}>{MONTH_SHORT[m]}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {filtered.map((c) => {
                  const agrBand = bandForDate(c.agreementDate, today);
                  const poBand = bandForDate(c.poDate, today);
                  // PO has no start date of its own anywhere in this system —
                  // explicit request 2026-10-19 ("po vaild date start dat...
                  // yah bhi all month green hona chahiye", container
                  // KKFU6994964: Agreement Jan->Dec, PO also valid till Dec —
                  // expected Jan-Dec green for PO too, same as Agreement):
                  // reusing the Agreement's own START date, not its END date,
                  // as the PO's implicit start — "PO ends where Agreement
                  // ends" (same date) must mean "PO runs the same full span
                  // as the Agreement", not collapse to a single month. Only
                  // when PO ends AFTER the Agreement (a real continuation,
                  // e.g. CXRU1249797: Agreement Aug->Sep, PO->Oct) does this
                  // naturally extend the ticked range past the Agreement's
                  // own end, which is still correct either way.
                  const agrRange = resolveCoverageRange({ startStr: c.agreementStartDate, endStr: c.agreementDate, band: agrBand, deployedDate: c.deployedDate, year: displayedYear });
                  const poRange = resolveCoverageRange({ startStr: c.agreementStartDate, endStr: c.poDate, band: poBand, deployedDate: c.deployedDate, year: displayedYear });
                  const range = dataView === 'po' ? poRange : agrRange;
                  // Backfilled historical periods (Add Period) — merged in
                  // ADDITIONALLY to the current period's own range, see
                  // coveringPeriodFor's own doc comment.
                  const history = dataView === 'po' ? c.poHistory : c.agreementHistory;
                  // Explicit request 2026-10-23: highlight the whole row once
                  // either date is due soon OR already overdue (both grey now,
                  // not red — see bandForDate's own comment) — whichever view
                  // is showing (Agreement-wise/PO-wise), both dates are still
                  // checked so a row doesn't lose its highlight just because
                  // the OTHER date happens to still be safely far out.
                  const rowDueSoon = agrBand === 'dueSoon' || agrBand === 'overdue' || poBand === 'dueSoon' || poBand === 'overdue';
                  return (
                    <tr
                      key={c.container}
                      className={`${styles.clickRow} ${rowDueSoon ? styles.rowDueSoon : ''}`}
                      onClick={() => setSelected(c)}
                    >
                      <td className={styles.colCheck} onClick={(e) => e.stopPropagation()}>
                        <input
                          type="checkbox"
                          checked={bulkSelection.has(c.container)}
                          onChange={() => toggleBulkRow(c)}
                          aria-label={`Select ${c.container} for bulk Add Period`}
                        />
                      </td>
                      <td className={styles.colContainer} title={c.container}>{c.container}</td>
                      <td className={styles.colClient} title={c.clientName}>{c.clientName}</td>
                      <td className={styles.colCompact} title={[c.size, c.type].filter(Boolean).join(' · ')}>{[c.size, c.type].filter(Boolean).join(' · ') || '—'}</td>
                      <td className={styles.colCompact} title={c.location}>{c.location || '—'}</td>
                      <td className={styles.colDate}>{formatDisplayDate(c.deployedDate)}</td>
                      <td className={`${styles.colDate} ${agrBand ? styles[BAND_TEXT_TONE[agrBand]] : ''}`}>{formatDisplayDate(c.agreementDate)}</td>
                      <td className={`${styles.colDate} ${poBand ? styles[BAND_TEXT_TONE[poBand]] : ''}`}>{formatDisplayDate(c.poDate)}</td>
                      {monthList.map((m) => {
                        // Explicit, repeated request 2026-10-19 ("red chcek
                        // box nahi chahiye... bas red kuch nahi, jiska nahi
                        // hai woh blank ho jaye"): just two states now, green
                        // (covered) or blank (not) — no more solid-red
                        // "lapsed/overdue" fill. Agreement view: checked for
                        // every month the start-to-valid-till range covers —
                        // but MOST containers have no start date on file, so
                        // agrRange is null for most rows; those tick just
                        // their valid-till month instead. PO view: same
                        // idea, using the Agreement's own start date (see
                        // poRange above).
                        // resolveCoverageRange always returns either a real
                        // {from, to} range or null — a single valid-till
                        // month comes back as {from: m, to: m}, so there's
                        // no separate single-month case to handle here.
                        const cover = coveringPeriodFor(m, range, history, displayedYear);
                        const inRange = Boolean(cover);
                        const label = dataView === 'po' ? 'PO' : 'Agreement';
                        // A month ticked by a backfilled period is described by THAT
                        // period's own dates — the current period's dates would name a
                        // span that does not contain this month at all.
                        const title = cover?.source === 'history'
                          ? `${label} covers ${cover.entry.startDate} to ${cover.entry.endDate} (backfilled)`
                          : cover
                            ? (cover.range.from !== cover.range.to ? `${label} covers ${c.agreementStartDate} to ${dataView === 'po' ? c.poDate : c.agreementDate}` : `${label} valid upto ${dataView === 'po' ? c.poDate : c.agreementDate}`)
                            : undefined;
                        // Explicit request 2026-10-23 ("oct tak pending dikhe,
                        // nov dec na dikhe, jab woh month aayega tab aaye"): a
                        // "pending" empty box only makes sense for a month
                        // that's already happened — a FUTURE month (later in
                        // the displayed year than today, or any month in a
                        // future year) hasn't arrived yet, so it shows nothing
                        // at all until it actually does.
                        const isFutureMonth = displayedYear > today.getFullYear()
                          || (displayedYear === today.getFullYear() && m > today.getMonth());
                        // Same-day follow-up (SZLU9656796: deployed
                        // 09-09-2026, pending boxes were showing Jan-Aug too
                        // — "deployed date 9 mahine pe hai tho uske phele
                        // chcek box pending nahi aane chahiye"): a month
                        // before the container was even deployed can't be
                        // "pending" either — nothing existed yet to be
                        // pending ON.
                        const isBeforeDeployMonth = (() => {
                          if (!c.deployedDate) return false;
                          const [dy, dm] = c.deployedDate.split('-').map(Number);
                          if (dy > displayedYear) return true;
                          if (dy < displayedYear) return false;
                          return m < dm - 1;
                        })();
                        return (
                          <td
                            key={m}
                            className={`${styles.dayCell} ${displayedYear === today.getFullYear() && m === today.getMonth() ? styles.todayCol : ''}`}
                            title={title}
                          >
                            {/* Covered months always get a filled green
                                checkbox; past/current (not-yet-covered)
                                months get a light-red "pending" fill; future
                                months get nothing (see isFutureMonth above).
                                Rows with no date at all for the current view
                                are already excluded from the list entirely —
                                see `filtered`'s own filter above. */}
                            {(inRange || (!isFutureMonth && !isBeforeDeployMonth)) && (
                              <span
                                className={`${styles.checkbox} ${inRange ? styles.checkboxChecked : ''}`}
                                style={{
                                  borderColor: inRange ? BAND_COLOR_VAR.safe : BAND_COLOR_VAR.pending,
                                  background: inRange ? BAND_COLOR_VAR.safe : BAND_COLOR_VAR.pendingBg
                                }}
                              >
                                {inRange && '✓'}
                              </span>
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <AddPeriodModal
        key={addPeriodFor?.container || (addPeriodFor?.bulk ? `bulk-${addPeriodFor.bulk.length}` : 'global')}
        open={addPeriodOpen}
        containers={containers}
        initialContainer={addPeriodFor}
        onClose={() => setAddPeriodOpen(false)}
        onSaved={handleAddPeriodSaved}
      />
    </>
  );
}

// Categorical slots 1 (blue) and 2 (orange) of the dataviz skill's validated
// default palette, as CSS custom properties defined in tokens.css — fixed
// order, PO always blue / Agreement always orange, never cycled.
const LANE_COLOR = { PO: 'var(--series-po)', Agreement: 'var(--series-agreement)' };
const LANE_ORDER = ['PO', 'Agreement'];

const parseDay = (s) => new Date(`${s}T00:00:00`).getTime();

/**
 * One-line timeline chart of a container's backfilled periods — explicit
 * request 2026-11-05 ("one line chart for example", with a hand sketch of a
 * horizontal bracket per date range). One lane per type present (PO/
 * Agreement), each a thin horizontal baseline with a rounded, colored segment
 * per period positioned at its real calendar position — not proportional
 * placeholders. Only rendered for backfilled history (always has a real,
 * complete start+end date); the CURRENT live period is deliberately left out
 * here — PO has no start date anywhere in this system and Agreement's is a
 * heuristic (see resolveCoverageRange's own doc comment above), so plotting
 * either on this same precise axis would overstate how exact they are.
 */
function HistoryTimeline({ history }) {
  const { lanes, domainStart, domainEnd, ticks } = useMemo(() => {
    const starts = history.map((h) => parseDay(h.startDate));
    const ends = history.map((h) => parseDay(h.endDate));
    let dStart = Math.min(...starts);
    let dEnd = Math.max(...ends);
    const pad = Math.max((dEnd - dStart) * 0.06, 7 * 86400000);
    dStart -= pad;
    dEnd += pad;
    if (dEnd <= dStart) dEnd = dStart + 86400000;

    const laneTypes = LANE_ORDER.filter((t) => history.some((h) => h.type === t));
    const lanesOut = laneTypes.map((type) => ({
      type,
      entries: [...history].filter((h) => h.type === type).sort((a, b) => (a.startDate < b.startDate ? -1 : 1))
    }));

    // Explicit request 2026-11-05 ("MONTH JAN26 FEB26 MAR26 APR26 ---DEC26"):
    // every month boundary across the padded domain gets its own tick/label
    // now — no thinning. W below grows with the tick count so labels stay
    // legible instead of crowding together.
    const first = new Date(dStart);
    const ticksOut = [];
    const cursor = new Date(first.getFullYear(), first.getMonth(), 1);
    while (cursor.getTime() <= dEnd) {
      if (cursor.getTime() >= dStart) ticksOut.push(cursor.getTime());
      cursor.setMonth(cursor.getMonth() + 1);
    }

    return { lanes: lanesOut, domainStart: dStart, domainEnd: dEnd, ticks: ticksOut };
  }, [history]);

  const W = 760, MARGIN = 10, LANE_H = 36, BAR_H = 14, AXIS_H = 22;
  const innerW = W - MARGIN * 2;
  const x = (t) => MARGIN + ((t - domainStart) / (domainEnd - domainStart)) * innerW;
  const axisY = lanes.length * LANE_H;
  const H = axisY + AXIS_H;

  return (
    <div className={styles.historyChart}>
      {lanes.length > 1 && (
        <div className={styles.historyChartLegend}>
          {lanes.map((l) => (
            <span key={l.type} className={styles.historyChartLegendItem}>
              <span className={styles.historyChartSwatch} style={{ background: LANE_COLOR[l.type] }} />
              {l.type}
            </span>
          ))}
        </div>
      )}
      <svg
        viewBox={`0 0 ${W} ${H}`}
        width={W}
        height={H}
        className={styles.historyChartSvg}
        style={{ aspectRatio: `${W} / ${H}` }}
        role="img"
        aria-label="Timeline of backfilled PO and Agreement periods"
      >
        {lanes.map((lane, li) => {
          const laneY = li * LANE_H + LANE_H / 2;
          return (
            <g key={lane.type}>
              <line x1={MARGIN} x2={W - MARGIN} y1={laneY} y2={laneY} className={styles.historyChartBaseline} />
              {lane.entries.map((h, i) => {
                const segX1 = x(parseDay(h.startDate));
                const segX2 = x(parseDay(h.endDate));
                const segW = Math.max(segX2 - segX1, 4);
                // Surface-color gap (dataviz skill's "surface gap" spacer):
                // without it, two periods that run back-to-back (e.g.
                // Jan-Mar then Apr-Jun) touch at the boundary and — same
                // color, same baseline — fuse into one shape with no visible
                // seam. Insetting each rendered bar 1.5px per side opens a
                // consistent 3px gap at every touching edge while leaving an
                // isolated segment's width essentially unchanged. The date
                // label still centers on the full logical span, not the
                // inset bar.
                const gapInset = Math.min(1.5, segW / 2 - 1);
                const barX = segX1 + gapInset;
                const barW = Math.max(segW - gapInset * 2, 2);
                const label = `${formatShortDate(h.startDate)} → ${formatShortDate(h.endDate)}`;
                // Measure-first (no clipped labels): an SVG <text> can't be
                // measured before layout, so this estimates width from
                // character count at the label's own font-size (9px, ~5.2px
                // average advance) — skip the inline label once it plainly
                // wouldn't fit; the row list above/below still carries it.
                const fits = segW >= label.length * 5.2 + 6;
                return (
                  <g key={i}>
                    <rect x={barX} y={laneY - BAR_H / 2} width={barW} height={BAR_H} fill={LANE_COLOR[lane.type]}>
                      <title>{`${lane.type} · ${formatDisplayDate(h.startDate)} → ${formatDisplayDate(h.endDate)}${h.poNo ? ` · PO ${h.poNo}` : ''} · Added by ${h.enteredBy || '—'}`}</title>
                    </rect>
                    {fits && (
                      <text x={(segX1 + segX2) / 2} y={laneY - BAR_H / 2 - 5} textAnchor="middle" className={styles.historyChartSegLabel}>
                        {label}
                      </text>
                    )}
                  </g>
                );
              })}
            </g>
          );
        })}
        <line x1={MARGIN} x2={W - MARGIN} y1={axisY} y2={axisY} className={styles.historyChartAxisLine} />
        {ticks.map((t, i) => (
          <g key={i}>
            <line x1={x(t)} x2={x(t)} y1={axisY} y2={axisY + 4} className={styles.historyChartAxisLine} />
            <text x={x(t)} y={axisY + 15} textAnchor="middle" className={styles.historyChartAxisLabel}>
              {new Date(t).toLocaleDateString('en-GB', { month: 'short', year: '2-digit' })}
            </text>
          </g>
        ))}
      </svg>
    </div>
  );
}

/**
 * Read-only detail panel for one container, shown when a tracker row is
 * clicked ("click the ticket open PO" — explicit request 2026-10-16). Pure
 * display — this page covers every deployed container, most of which
 * aren't in the 'Documents Pending' stage its Update Agreement form can
 * actually save to, so editing happens by handing off to Renew & Document
 * (onEdit) instead of reimplementing that form here.
 */
function PoAgreementDetail({ container: c, onBack, onEdit, onAddPeriod }) {
  const today = useMemo(() => { const d = new Date(); d.setHours(0, 0, 0, 0); return d; }, []);
  const agrBand = bandForDate(c.agreementDate, today);
  const poBand = bandForDate(c.poDate, today);
  const editable = String(c.status || '').trim().toLowerCase() === 'documents pending';
  // Backfilled periods (Add Period) — shown here too, not just folded into
  // the calendar grid's coverage ticks, so a backfilled entry is actually
  // visible somewhere on this page, not just inferred from green boxes.
  // Explicit follow-up 2026-11-05 ("data store but not show... pls show
  // the data"): this panel only ever rendered the CURRENT live PO/Agreement
  // fields — it never listed history entries at all, so a backfilled period
  // was invisible here even once the coverage grid itself was fixed.
  const history = useMemo(
    () => [...(c.poHistory || []), ...(c.agreementHistory || [])].sort((a, b) => (a.startDate < b.startDate ? 1 : -1)),
    [c.poHistory, c.agreementHistory]
  );

  return (
    <div className={styles.detailPanel}>
      <div className={styles.detailHeader}>
        <h3>{c.container}</h3>
        <span>{c.clientName}</span>
      </div>

      {c.provisional && (
        <p className={styles.hintText}>
          Based on a renewal already submitted but not yet approved by Pushpa — dates may still change.
        </p>
      )}

      <div className={styles.detailGrid}>
        <div className={styles.detailField}>
          <span className={styles.label}>Deployed Date</span>
          <span>{formatDisplayDate(c.deployedDate)}</span>
        </div>
        <div className={styles.detailField}>
          <span className={styles.label}>Agreement Valid Till</span>
          <span className={agrBand ? styles[BAND_TEXT_TONE[agrBand]] : ''}>{formatDisplayDate(c.agreementDate)}</span>
        </div>
        <div className={styles.detailField}>
          <span className={styles.label}>Agreement Start Date</span>
          <span>{c.agreementStartDate ? formatDisplayDate(c.agreementStartDate) : '— (not on file)'}</span>
        </div>
        <div className={styles.detailField}>
          <span className={styles.label}>Agreement File</span>
          {c.agreementUrl
            ? <a href={c.agreementUrl} target="_blank" rel="noreferrer">Open Agreement ↗</a>
            : <span className={styles.hintText}>No agreement file on record</span>}
        </div>

        <div className={styles.detailField}>
          <span className={styles.label}>PO Valid Till</span>
          <span className={poBand ? styles[BAND_TEXT_TONE[poBand]] : ''}>{formatDisplayDate(c.poDate)}</span>
        </div>
        <div className={styles.detailField}>
          <span className={styles.label}>PO No</span>
          <span>{c.poNo || '—'}</span>
        </div>
        <div className={styles.detailField}>
          <span className={styles.label}>PO File</span>
          {c.poPdfUrl
            ? <a href={c.poPdfUrl} target="_blank" rel="noreferrer">Open PO ↗</a>
            : <span className={styles.hintText}>No PO file on record</span>}
        </div>

        {c.billingCycle && (
          <div className={styles.detailField}>
            <span className={styles.label}>Billing Cycle</span>
            <span>{c.billingCycle}</span>
          </div>
        )}
        <div className={styles.detailField}>
          <span className={styles.label}>Renewal Status</span>
          <span>{c.status || 'No renewal in progress'}</span>
        </div>
      </div>

      {history.length > 0 && (
        <div className={styles.historySection}>
          <h4 className={styles.historyTitle}>Backfilled History ({history.length})</h4>
          <HistoryTimeline history={history} />
          <div className={styles.historyList}>
            {history.map((h, i) => (
              <div className={styles.historyRow} key={i}>
                <span className={styles.historyType}>{h.type}</span>
                <span className={styles.historyDates}>{formatDisplayDate(h.startDate)} → {formatDisplayDate(h.endDate)}</span>
                {h.type === 'PO' && h.poNo && <span className={styles.historyPoNo}>PO {h.poNo}</span>}
                {h.fileUrl && <a href={h.fileUrl} target="_blank" rel="noreferrer">File ↗</a>}
                <span className={styles.historyMeta}>Added by {h.enteredBy || '—'} · {h.timestamp}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className={styles.detailActions}>
        <Button variant="secondary" onClick={onBack}>Back to list</Button>
        <Button variant="secondary" onClick={onAddPeriod}>Add Period for this container</Button>
        {editable && <Button variant="primary" onClick={onEdit}>Edit in Renew &amp; Document →</Button>}
      </div>
    </div>
  );
}
