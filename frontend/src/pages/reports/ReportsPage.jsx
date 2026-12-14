import { useMemo, useState } from 'react';
import * as XLSX from 'xlsx';
import {
  PageHeader, Card, Button, DataGrid, StatCard, ErrorState, renderCellValue
} from '../../components/ui/index.js';
import { useAsync } from '../../hooks/useAsync.js';
import { fetchOffLeaseDashboard } from '../../services/offLease.service.js';
import { fetchMyTasks } from '../../services/myTask.service.js';
import { getRenewalLog as fetchRenewalLog, getNewLeaseReport as fetchNewLease } from '../../api/expiry.api.js';
import { fetchExpiryList } from '../../services/expiry.service.js';
import { formatActionTimestamp } from '../../utils/formatDateTime.js';
import { usePermission } from '../../hooks/usePermission.js';
import { DailyReportButton } from '../whatsappReport/DailyReportButton.jsx';
import styles from './ReportsPage.module.css';

/**
 * Reports — month-wise summaries across the lease lifecycle.
 *
 * ONE year/month filter at the top drives every report on the page. Each
 * report previously carried its own, which meant the page could show August
 * off-lease next to June renewals and read as a single coherent view when it
 * was not.
 *
 * Off-Lease comes from GET /offlease/dashboard and Renewals from
 * GET /expiry/renewal-log, so neither needs a new endpoint and both agree with
 * the screens that own that data.
 */

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * Timestamp -> "YYYY-MM". Two formats occur and both must work:
 *   "11/08/2026 07:04:56"      dd/MM/yyyy — parsed by component, because
 *                              Date() reads dd/MM as MM/dd and would shift
 *                              every day <= 12 into the wrong month
 *   "2026-07-31T11:34:07.261Z" ISO — taken from the leading yyyy-MM
 */
function monthKeyOf(stamp) {
  const s = String(stamp || '').trim();
  const iso = s.match(/^(\d{4})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}`;
  const dmy = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
  if (dmy) return `${dmy[3]}-${String(Number(dmy[2])).padStart(2, '0')}`;
  return '';
}

/** Stage 1 timestamp = when the container entered off-lease. */
const intimationStamp = (it) => String((it.stages || []).find((s) => s.stage === 1)?.timestamp || '').trim();

/**
 * Timestamp -> "YYYY-MM-DD", for the daily throughput report. Same two
 * formats monthKeyOf handles, and the same reason for parsing dd/MM/yyyy by
 * component rather than handing it to Date(): day <= 12 would silently
 * become a different month.
 */
function dayKeyOf(stamp) {
  const s = String(stamp || '').trim();
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const dmy = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
  if (dmy) return `${dmy[3]}-${String(Number(dmy[2])).padStart(2, '0')}-${String(Number(dmy[1])).padStart(2, '0')}`;
  return '';
}

/** Any stage's own timestamp, by INTERNAL stage number. intimationStamp is
 *  the stage-1 case of this, kept as its own name for the many call sites. */
const stageStampOf = (it, stageNum) =>
  String((it.stages || []).find((s) => s.stage === stageNum)?.timestamp || '').trim();

/* Off-Lease Throughput — explicit request 2026-12-11 ("create one repoert
   monthly and daily / kitne nov month mai offlease mai kitne aayee kitna
   gate in hua hai and kitne inpsection hua hai").

   Stage numbers here are INTERNAL, not the ones on screen: 1 Off-Lease
   Intimation, 3 Inspection Checklist — see constants/stages.js, where
   those display as Stage 1 and Stage 4. Feeding a display number in would
   silently count the wrong stage (internal 3 is Inspection, but Stage 3 on
   screen is Gate In), so each one is written once, here, and nowhere else.

   GATE IN IS NOT ONE OF THEM, and that is not an oversight. Stage 3 / Gate
   In (internal 7) is never completed by a person filling its status
   column — it is inferred from the depot's own Gate-In form. Confirmed
   live 2026-12-11: that status column (135) is empty on all 112 tracking
   rows, so its stage timestamp is blank for every container that has ever
   gated in, and counting it would have reported a flat zero every month.
   The real moment comes from `gateInDate`, which the backend resolves off
   the matched Gate-In form row (getOffLeaseDashboardData) using the same
   field the TAT page reads. The status column is still used as a fallback,
   in case anyone ever does fill it by hand. */
const THROUGHPUT_STEPS = [
  /* Raised = when the off-lease was RAISED IN THE APP, from the Deployed
     sheet's own Update stamp (see _offLeaseRaisedAtIndex on the backend).

     CORRECTED 2026-12-12 on explicit report ("this two container offlease
     raise 11 dec"). This column first used the Stage 1 timestamp, then —
     when Stage 1 Entry became its own column — the OL Intimation Date.
     Both were wrong for a column called "Raised": the intimation date is
     when the CLIENT gave notice and is routinely backdated, so
     SZLU9656796 and SZLU9181601, raised on 11-Dec against a 27-Nov
     notice, were counted under November.

     The notice date has not been thrown away — it is shown per container
     in the drill-down, where it belongs: as a property of each record,
     not as the thing the month buckets are built from.

     The fallbacks matter only if the Deployed row were ever missing its
     stamp (all 114 have one today): notice date, then Stage 1's, so the
     column stays a complete count rather than quietly losing rows. */
  { key: 'raised', label: 'Off-Lease Raised', stampOf: (it) => String(it.offLeaseRaisedAt || '').trim() || String(it.intimationDate || '').trim() || stageStampOf(it, 1) },
  /* Stage 1 Entry = when the Stage 1 form was actually submitted —
     explicit request 2026-12-11 ("add one konse month mai stage 1 mai
     entry aaya"). Deliberately separate from Raised above: the two answer
     different questions (when it was raised vs when the desk worked it),
     and they genuinely diverge — e.g. Dec 2026 shows 1 raised against 26
     Stage 1 entries, because December's work is clearing a backlog of
     notices given earlier. */
  { key: 'stage1', label: 'Stage 1 Entry', stampOf: (it) => stageStampOf(it, 1) },
  { key: 'gateIn', label: 'Gate In', stampOf: (it) => String(it.gateInDate || '').trim() || stageStampOf(it, 7) },
  /* amountOf — explicit request 2026-12-14 ("kitne inpection kitne amount
     ka hua hai all techiacisn cost add kar ke haa kitna biling hua hai").
     A step that carries one shows its money alongside its count, in the
     table cell, the tile footnote, the drill-down and the export. The two
     figures are bucketed by the SAME date as the count above them, so a
     cell's rupees are always the rupees of exactly the containers that
     cell opens — never a running total of something else. */
  { key: 'inspection', label: 'Inspection', stampOf: (it) => stageStampOf(it, 3), amountOf: (it) => it.inspectionAmount },
  /* Final Billing = internal stage 5 (see constants/stages.js — display
     Stage 5, label 'Final Billing'), the stage that answers "kitna billing
     hua hai". Added as a real step rather than a bolted-on money column so
     it gets a count, a tile and a drill-down like every other step, and so
     its rupees are attributed to the month billing was DONE in. */
  { key: 'billing', label: 'Final Billing', stampOf: (it) => stageStampOf(it, 5), amountOf: (it) => it.billingAmount }
];
/** A zeroed bucket, derived from THROUGHPUT_STEPS so adding a step above
 *  is the only edit a new column needs. */
const emptyThroughput = () => Object.fromEntries(THROUGHPUT_STEPS.map((st) => [st.key, 0]));
/** The same shape, but each step holds the CONTAINERS behind its number —
 *  explicit request 2026-12-12 ("clickable no and show data"). A count
 *  nobody can open is a number you have to take on trust; this is what
 *  the drill-down reads. */
const emptyThroughputLists = () => Object.fromEntries(THROUGHPUT_STEPS.map((st) => [st.key, []]));
const DAY_LABEL_FMT = new Intl.DateTimeFormat('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });

/** Indian grouping (12,34,567), same convention the backend's own _olMoney
 *  and the Off-Lease Lookup PDF/Excel use for these exact figures. */
const INR_FMT = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 });
/** '' for "no figure exists" — the backend sends null, not 0, when nothing
 *  was ever costed, and a blank is honest where a '₹0' would read as a
 *  priced-at-nothing container. Callers render the blank as a dash. */
const money = (v) => {
  if (v === null || v === undefined || v === '') return '';
  const num = Number(v);
  return Number.isFinite(num) ? `₹${INR_FMT.format(num)}` : '';
};
/** Total across a bucket's drill rows, null when not one of them carried a
 *  figure — so an all-blank column stays blank instead of claiming ₹0. */
const sumAmt = (rows) => {
  let total = 0;
  let has = false;
  for (const r of rows || []) {
    const num = Number(r.amount);
    if (r.amount !== null && r.amount !== undefined && r.amount !== '' && Number.isFinite(num)) { total += num; has = true; }
  }
  return has ? total : null;
};

/** Bucket key -> the label shown in the table's first column. */
function throughputLabel(key, grain) {
  if (grain === 'month') return `${MONTHS[Number(key.slice(5, 7)) - 1] || key.slice(5, 7)} ${key.slice(0, 4)}`;
  const [y, m, d] = key.split('-').map(Number);
  return DAY_LABEL_FMT.format(new Date(y, m - 1, d));
}

/** True when a row's month key passes the active year/month filter. */
function inRange(key, year, month) {
  if (year !== 'all' && !key.startsWith(year)) return false;
  if (month !== 'all' && key.slice(5) !== month) return false;
  return true;
}

/** Explicit request 2026-09-28: "total renew ... week wise". Same two-format
 *  parsing as monthKeyOf (dd/MM/yyyy needs component parsing, ISO needs its
 *  leading yyyy-MM-dd), reduced to that date's own Monday — a plain calendar
 *  week (Mon-Sun), not an ISO week number, since the label shown is the
 *  week's start date, not a number nobody would recognise. */
function weekStartOf(stamp) {
  const s = String(stamp || '').trim();
  let d = null;
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) d = new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
  else {
    const dmy = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
    if (dmy) d = new Date(Number(dmy[3]), Number(dmy[2]) - 1, Number(dmy[1]));
  }
  if (!d || Number.isNaN(d.getTime())) return null;
  const day = d.getDay(); // 0=Sun..6=Sat
  const diffToMonday = day === 0 ? -6 : 1 - day;
  d.setDate(d.getDate() + diffToMonday);
  d.setHours(0, 0, 0, 0);
  return d;
}
const WEEK_LABEL_FMT = new Intl.DateTimeFormat('en-GB', { day: '2-digit', month: 'short' });

export function ReportsPage() {
  const { canAct } = usePermission();
  const offlease = useAsync(fetchOffLeaseDashboard, []);
  const renewals = useAsync(fetchRenewalLog, []);
  const newLease = useAsync(fetchNewLease, []);
  /* Sale Person — Contract Expiry Summary: explicit request 2026-11-04, with
     an example table image (Client Count, Contract Expired >30 Days, >90
     Days per Sale Person). Independent of this page's year/month/Sale
     Person filters above — it IS the Sale-Person breakdown, filtering it by
     one Sale Person would leave a single-row table. Same source Lease
     Expiry's own page reads (GET /expiry?filter=pending), not a new
     endpoint, so this never disagrees with that page's own Overdue counts. */
  const leaseExpiry = useAsync(fetchExpiryList, []);
  /* Live Off-Lease Pipeline — Stage 1 to Stage 5 (below) reads its counts
     straight off this, the same GET /tasks/mine call My Task's own
     scorecards use. */
  const myTasks = useAsync(fetchMyTasks, []);

  /* Opens on the CURRENT month — a report is nearly always read for "now", and
     defaulting to everything meant scrolling months of history to reach it.
     "All years / All months" is still one click away.

     Year and month stay separate: a year on its own ("everything in 2026") is
     a view a single combined "Aug 2026" list could not express. */
  const [year, setYear] = useState(() => String(new Date().getFullYear()));
  const [month, setMonth] = useState(() => String(new Date().getMonth() + 1).padStart(2, '0'));

  /* Explicit request 2026-09-28: Sale-Person-wise filter for renewals (and
     New Leases, which already carries the same field). Off-Lease has no
     Sale Person of its own (see getOffLeaseDashboardData's item shape) so it
     is deliberately unaffected by this filter. */
  const [salePerson, setSalePerson] = useState('all');

  const olItems = offlease.data?.items || [];
  const rnItems = renewals.data?.data || [];
  const nlItems = newLease.data?.data || [];

  const salePersons = useMemo(
    () => [...new Set([...rnItems, ...nlItems].map((r) => r.saleExec).filter(Boolean))].sort(),
    [rnItems, nlItems]
  );

  /* Every month key on the page, from ALL reports — the filter is shared, so
     its options must cover everything it can filter. */
  const allKeys = useMemo(() => [
    ...olItems.map((it) => monthKeyOf(intimationStamp(it))),
    ...rnItems.map((r) => monthKeyOf(r.timestamp)),
    ...nlItems.map((r) => monthKeyOf(r.deployedDate))
  ].filter(Boolean), [olItems, rnItems, nlItems]);

  /* The CURRENT year and month are always offered, even with no data behind
     them — the page opens on them, and a select whose value is missing from
     its options renders blank and looks broken. An empty table under the
     current month is the honest answer: nothing happened yet. */
  const nowYear = String(new Date().getFullYear());
  const nowMonth = String(new Date().getMonth() + 1).padStart(2, '0');

  const years = useMemo(
    () => [...new Set([nowYear, ...allKeys.map((k) => k.slice(0, 4))])].sort((a, b) => b.localeCompare(a)),
    [allKeys, nowYear]
  );

  /* Only months that exist within the chosen year, so the dropdown can never
     offer one with nothing behind it. */
  const monthsInYear = useMemo(() => {
    const ms = allKeys.filter((k) => year === 'all' || k.startsWith(year)).map((k) => k.slice(5));
    if (year === nowYear || year === 'all') ms.push(nowMonth);
    return [...new Set(ms)].sort((a, b) => b.localeCompare(a));
  }, [allKeys, year, nowYear, nowMonth]);

  const offLeaseRows = useMemo(() => olItems
    .filter((it) => inRange(monthKeyOf(intimationStamp(it)), year, month))
    .map((it) => ({ ...it, _stamp: intimationStamp(it) }))
    .sort((a, b) => b._stamp.localeCompare(a._stamp)),
  [olItems, year, month]);

  /* Off-Lease Throughput, monthly or daily — see THROUGHPUT_STEPS above for
     the request this answers. Two properties worth stating, because they
     are the whole difference between this table and the Off-Lease Report
     directly above it:

     1. Every column is bucketed by ITS OWN step's date, never by the
        container's intimation date. A container raised in October and
        gated in in November is October's "Raised" and November's "Gate In".
        That makes this a THROUGHPUT report (what the team did in a period)
        rather than a cohort report (what became of a period's intake), so
        a row's numbers are not several views of one set of containers and
        have no reason to agree with each other.

     2. A stage completed by BYPASS — repair-skip, or a "Move To Stage"
        jump — carries a status but no timestamp, so it has no date to file
        under and is not counted. These are counts of work done ON a date,
        which is what was asked for. (Gate In is the one case where the
        bypass IS the normal path, and it has a real date of its own — see
        THROUGHPUT_STEPS.)

     Source is the same GET /offlease/dashboard payload the Off-Lease Report
     reads, so the two can never disagree about what happened. */
  const [grain, setGrain] = useState('month');
  /* Which cell is open, as {bucketKey, stepKey} — NOT the rows themselves.
     Holding the coordinates means the open panel re-reads from whatever
     throughputRows currently is, so changing the year/month filter
     refreshes the list underneath instead of leaving a stale one on
     screen; a bucket that no longer exists simply closes itself. */
  const [drill, setDrill] = useState(null);
  const toggleDrill = (bucketKey, stepKey) => setDrill((d) =>
    (d && d.bucketKey === bucketKey && d.stepKey === stepKey ? null : { bucketKey, stepKey }));

  const throughput = useMemo(() => {
    const keyOf = grain === 'month' ? monthKeyOf : dayKeyOf;
    const buckets = new Map(); // bucket key -> per-step counts
    for (const it of olItems) {
      for (const step of THROUGHPUT_STEPS) {
        const key = keyOf(step.stampOf(it));
        if (!key) continue;
        /* Monthly deliberately ignores the MONTH filter and obeys the year
           alone: a month-by-month table filtered to one month is a single
           row, which is the one thing it exists not to be. Daily obeys
           both — a year of days is 365 rows nobody reads. Stated on screen
           in the card's own hint so the table never looks like it is
           ignoring the filter bar by accident. */
        if (!inRange(key.slice(0, 7), year, grain === 'month' ? 'all' : month)) continue;
        if (!buckets.has(key)) buckets.set(key, emptyThroughputLists());
        buckets.get(key)[step.key].push({
          container: it.container,
          clientName: it.clientName,
          leaseId: it.leaseId,
          currentStage: it.currentStage,
          /* Kept on every drill row, not just the Raised column: "when did
             the client give notice" is the question asked next, whichever
             number was clicked. */
          intimationDate: it.intimationDate,
          /* Shown on every drill row whichever column was opened, same
             reasoning as intimationDate above: "when did it gate in" and
             "what did it cost" are the questions asked next, and a record
             that has no Gate In / no costing yet simply shows a dash. */
          gateInDate: String(it.gateInDate || '').trim() || stageStampOf(it, 7),
          inspectionAmount: it.inspectionAmount,
          billingAmount: it.billingAmount,
          /* THIS column's own money, so the cell total and the drill-down
             are summing the identical thing. null on a step that has no
             money of its own (Raised / Stage 1 Entry / Gate In). */
          amount: step.amountOf ? step.amountOf(it) : null,
          /* The date that put this container in THIS bucket — not its
             intimation date. Which date that is differs per column, so
             showing it is the only way the drill-down explains itself. */
          when: step.stampOf(it)
        });
      }
    }
    return [...buckets.entries()]
      .sort((a, b) => b[0].localeCompare(a[0])) // newest first, same as every table here
      .map(([key, v]) => ({
        key,
        label: throughputLabel(key, grain),
        ...Object.fromEntries(THROUGHPUT_STEPS.map((st) => [st.key, v[st.key].length])),
        ...Object.fromEntries(THROUGHPUT_STEPS.map((st) => [`${st.key}Amt`, st.amountOf ? sumAmt(v[st.key]) : null])),
        items: v
      }));
  }, [olItems, year, month, grain]);

  /* The three tiles above the table. These obey BOTH filters (unlike the
     monthly table itself), because they answer the question as asked —
     "how many in November" — for whatever period the filter bar names. */
  const throughputPeriod = useMemo(() => {
    const out = emptyThroughput();
    /* Money for the same period, so the Inspection and Final Billing tiles
       can carry their rupees as a footnote under the count. Summed the
       same way sumAmt does — null stays null so an un-costed period reads
       as nothing rather than ₹0. */
    const amt = {};
    for (const it of olItems) {
      for (const step of THROUGHPUT_STEPS) {
        const key = monthKeyOf(step.stampOf(it));
        if (!(key && inRange(key, year, month))) continue;
        out[step.key] += 1;
        if (!step.amountOf) continue;
        const raw = step.amountOf(it);
        const num = Number(raw);
        if (raw !== null && raw !== undefined && raw !== '' && Number.isFinite(num)) {
          amt[step.key] = (amt[step.key] || 0) + num;
        }
      }
    }
    return { ...out, amt };
  }, [olItems, year, month]);

  /* Appended as a real row rather than a <tfoot>: DataGrid has no footer
     slot, and a totals row that scrolls with the table is honest about
     which rows it adds up (the filtered ones). */
  const throughputRows = useMemo(() => {
    if (!throughput.length) return [];
    const t = emptyThroughput();
    const items = emptyThroughputLists();
    for (const r of throughput) {
      for (const st of THROUGHPUT_STEPS) {
        t[st.key] += r[st.key];
        items[st.key].push(...r.items[st.key]);
      }
    }
    return [...throughput, {
      key: '__total',
      label: 'Total',
      ...t,
      ...Object.fromEntries(THROUGHPUT_STEPS.map((st) => [`${st.key}Amt`, st.amountOf ? sumAmt(items[st.key]) : null])),
      items,
      _total: true
    }];
  }, [throughput]);

  /* The open cell's containers, newest event first. Resolved from the
     live rows every render — see the drill state's own comment. */
  const drillView = useMemo(() => {
    if (!drill) return null;
    const row = throughputRows.find((r) => r.key === drill.bucketKey);
    const step = THROUGHPUT_STEPS.find((st) => st.key === drill.stepKey);
    if (!row || !step) return null;
    const items = [...(row.items?.[step.key] || [])]
      .sort((a, b) => String(b.when).localeCompare(String(a.when)));
    /* Both money columns are totalled whichever column was opened — a Gate
       In list is still worth asking "and what did this lot cost to repair"
       of. sumAmt reads `amount`, so each column is totalled through a
       one-field view of the same rows. */
    const totalRow = {
      _total: true,
      inspectionAmount: sumAmt(items.map((r) => ({ amount: r.inspectionAmount }))),
      billingAmount: sumAmt(items.map((r) => ({ amount: r.billingAmount })))
    };
    /* `rows` is what the grid renders (detail plus one totals line);
       `items` stays the containers alone, for the count in the panel head
       and for the Excel sheet — neither wants a totals row inside it. */
    return {
      title: `${step.label} — ${row.label}`,
      stepLabel: step.label,
      items,
      rows: items.length ? [...items, totalRow] : []
    };
  }, [drill, throughputRows]);

  const renewalRows = useMemo(() => rnItems
    .filter((r) => inRange(monthKeyOf(r.timestamp), year, month))
    .filter((r) => salePerson === 'all' || r.saleExec === salePerson),
  [rnItems, year, month, salePerson]);

  const newLeaseRows = useMemo(() => nlItems
    .filter((r) => inRange(monthKeyOf(r.deployedDate), year, month))
    .filter((r) => salePerson === 'all' || r.saleExec === salePerson),
  [nlItems, year, month, salePerson]);

  /* "Total renew ... week wise" — renewalRows already carries every other
     active filter (year/month/sale person), so this is just one more
     reduction on top, not a second independent query. Sorted newest-first,
     same convention as the report tables below. */
  const renewalsByWeek = useMemo(() => {
    const buckets = new Map(); // weekStart epoch ms -> count
    for (const r of renewalRows) {
      const start = weekStartOf(r.timestamp);
      if (!start) continue;
      const key = start.getTime();
      buckets.set(key, (buckets.get(key) || 0) + 1);
    }
    return [...buckets.entries()]
      .sort((a, b) => b[0] - a[0])
      .map(([ms, count]) => {
        const start = new Date(ms);
        const end = new Date(ms);
        end.setDate(end.getDate() + 6);
        return { key: ms, label: `${WEEK_LABEL_FMT.format(start)} – ${WEEK_LABEL_FMT.format(end)}`, count };
      });
  }, [renewalRows]);

  const loading = offlease.loading || renewals.loading || newLease.loading;
  const reloadAll = () => { offlease.reload(); renewals.reload(); newLease.reload(); leaseExpiry.reload(); myTasks.reload(); };

  /* Lease Expiry's own headers are found by name, not a fixed position —
     "Sale Person" is a CRM-resolved column expiry.service.js adds, same
     reasoning as LeaseExpiryPage.jsx's own salePersonColIdx/customerColIdx. */
  const expiryHeaders = leaseExpiry.data?.headers || [];
  const expirySalePersonColIdx = useMemo(
    () => expiryHeaders.findIndex((h) => /^sale person$/i.test(String(h || '').trim())),
    [expiryHeaders]
  );
  const expiryCustomerColIdx = useMemo(
    () => expiryHeaders.findIndex((h) => /^(customer name|client name)$/i.test(String(h || '').trim())),
    [expiryHeaders]
  );

  /** Per Sale Person, among OVERDUE containers only (band === 'overdue' —
   *  same classification LeaseExpiryPage.jsx's own scorecards use):
   *  distinct client count, and how many are overdue by more than 30 / 90
   *  days (magnitude = -daysLeft, same formula overdueMagnitudeBucket uses
   *  on that page). Sorted worst-first (most >90-day breaches) so the
   *  salesperson needing the most attention is always at the top — except
   *  "Unassigned" (explicit request 2026-11-04, "unassig add the counts":
   *  a container the Sales CRM has no owner for was silently dropped from
   *  this table entirely instead of counted), which is always pinned LAST
   *  regardless of its own counts — it isn't a person to rank against the
   *  real salespeople, it's a gap to flag separately. */
  const salePersonExpirySummary = useMemo(() => {
    const items = leaseExpiry.data?.data || [];
    const map = new Map();
    for (const item of items) {
      if (item.band !== 'overdue') continue;
      const rawName = expirySalePersonColIdx >= 0 ? String((item.row || [])[expirySalePersonColIdx] || '').trim() : '';
      const name = rawName || 'Unassigned';
      if (!map.has(name)) map.set(name, { clients: new Set(), over30: 0, over90: 0 });
      const entry = map.get(name);
      const client = expiryCustomerColIdx >= 0 ? String((item.row || [])[expiryCustomerColIdx] || '').trim() : '';
      if (client) entry.clients.add(client);
      const magnitude = -item.daysLeft;
      if (magnitude > 30) entry.over30 += 1;
      if (magnitude > 90) entry.over90 += 1;
    }
    return [...map.entries()]
      .map(([name, v]) => ({ name, clientCount: v.clients.size, over30: v.over30, over90: v.over90 }))
      .sort((a, b) => {
        if (a.name === 'Unassigned') return 1;
        if (b.name === 'Unassigned') return -1;
        return b.over90 - a.over90 || b.over30 - a.over30 || a.name.localeCompare(b.name);
      });
  }, [leaseExpiry.data, expirySalePersonColIdx, expiryCustomerColIdx]);

  /* Live Off-Lease Pipeline — Stage 1 to Stage 5: explicit request
   *  2026-11-12. First built keyed by `raisedBy` (whoever's login raised the
   *  record — crm@crystalgroup.in etc.), which the user rejected with a
   *  reference screenshot: one row PER STAGE, named by that stage's actual
   *  RESPONSIBLE PERSON (e.g. "Stage 1 | Christopher | 5"), not by who
   *  raised the container. `owner` names mirror CARD_OWNER in
   *  MyTaskPage.jsx's own CARD_DEFS (olStage1/offleaseApproval/olStage6/
   *  olStage7/olStage3/olStage5) — the same owners already shown on the My
   *  Task page for these exact stages — and the counts are read straight off
   *  that same GET /tasks/mine payload (myTasks.data), so this table can
   *  never disagree with My Task's own pending counts. Display order matches
   *  the live workflow (constants/stages.js WORKFLOW): 1 Intimation, 1A
   *  Pending Approval, 2 Transportation, 3 Gate In, 4 Inspection Checklist,
   *  5 Final Billing. */
  const OFFLEASE_STAGE_OWNERS = [
    { stage: 'Stage 1', label: 'Off-Lease Intimation', owner: 'Christopher', taskKey: 'olStage1' },
    { stage: 'Stage 1A', label: 'Pending Approval', owner: 'Pushpa', taskKey: 'offleaseApproval' },
    { stage: 'Stage 2', label: 'Transportation', owner: 'Kshirod Khatua', taskKey: 'olStage6' },
    { stage: 'Stage 3', label: 'Gate In', owner: 'Nikhil', taskKey: 'olStage7' },
    { stage: 'Stage 4', label: 'Inspection Checklist', owner: 'Sitaram', taskKey: 'olStage3' },
    /* ADDED 2026-11-20 (explicit request: "add the stage 4.5 offlease...
       yaha bhi dikh na chhaiye hai") — same row dailyWhatsappReportService.js's
       own OFFLEASE_STAGE_OWNERS already got, mirrored here per this array's
       own doc comment above ("mirrors ReportsPage.jsx's own
       OFFLEASE_STAGE_OWNERS exactly"). taskKey sourced from getMyTasks' own
       billingSendBackPending (tasks.service.js) — the same count
       PipelineDashboard.jsx's live "Stage 1.1 · Billing Send Back" scorecard
       shows, so this table can never disagree with it either. */
    { stage: 'Stage 1.1', label: 'Billing Send Back', owner: 'Christopher', taskKey: 'billingSendBackPending' },
    { stage: 'Stage 5', label: 'Final Billing', owner: 'Shivani', taskKey: 'olStage5' }
  ];
  const offLeaseStagePending = useMemo(
    () => OFFLEASE_STAGE_OWNERS.map((s) => ({ ...s, count: Number(myTasks.data?.[s.taskKey]) || 0 })),
    [myTasks.data]
  );

  /* Exports exactly what is on screen — the same rows, under the same filter.
     A download that quietly contained everything would contradict the page it
     came from. One sheet per report, so each keeps its own columns. */
  const periodLabel = year === 'all'
    ? 'All periods'
    : `${month === 'all' ? 'All months' : MONTHS[Number(month) - 1]} ${year}`;

  const exportExcel = () => {
    const wb = XLSX.utils.book_new();

    const add = (name, headers, rows) => {
      const aoa = [[`${name} — ${periodLabel}`], [], headers, ...rows];
      const sheet = XLSX.utils.aoa_to_sheet(aoa);
      sheet['!cols'] = headers.map(() => ({ wch: 22 }));
      XLSX.utils.book_append_sheet(wb, sheet, name.slice(0, 31));
    };

    add('Off-Lease',
      ['Container No', 'Client Name', 'Lease ID', 'Size', 'Type', 'Location', 'Raised By'],
      offLeaseRows.map((it) => [it.container, it.clientName, it.leaseId, it.size, it.type, it.location, it.raisedBy]));

    /* Exported under the grain currently on screen, same as every other
       sheet here exports exactly what is visible. */
    /* A step that carries money exports TWO columns — the count and the
       rupees — so the sheet says what the screen says. Exported as a raw
       number, not a '₹1,23,456' string, so the figures stay addable in
       Excel. */
    add(grain === 'month' ? 'Off-Lease Throughput (M)' : 'Off-Lease Throughput (D)',
      [grain === 'month' ? 'Month' : 'Date',
        ...THROUGHPUT_STEPS.flatMap((st) => (st.amountOf ? [st.label, `${st.label} Amount`] : [st.label]))],
      throughputRows.map((r) => [r.label,
        ...THROUGHPUT_STEPS.flatMap((st) => (st.amountOf ? [r[st.key], r[`${st.key}Amt`] ?? ''] : [r[st.key]]))]));

    /* The open drill-down as its own sheet — the per-container detail
       behind whichever number is on screen. Skipped entirely when nothing
       is open, rather than adding an empty sheet to every export. */
    if (drillView) {
      add('Throughput Detail',
        ['Container No', 'Client Name', 'Lease ID', `${drillView.stepLabel} date`, 'Gate In', 'Notice Given', 'Inspection Amount', 'Final Billing Amount', 'Current Stage'],
        drillView.items.map((r) => [r.container, r.clientName, r.leaseId, r.when, r.gateInDate,
          r.intimationDate, r.inspectionAmount ?? '', r.billingAmount ?? '', r.currentStage]));
    }

    add('New Lease',
      ['Deployed Date', 'Container No', 'Client Name', 'Order No', 'Order Type', 'Qty', 'Size', 'Type', 'Location', 'Sale Executive'],
      newLeaseRows.map((r) => [r.deployedDate, r.container, r.clientName, r.orderNo, r.orderType, r.qty, r.size, r.productType, r.location, r.saleExec]));

    add('Agreement Renewals',
      ['Renewed On', 'Container No', 'Client Name', 'Valid Till', 'PO No', 'PO File', 'PO Renew Date', 'PO Value', 'Agreement File', 'Agreement Value', 'Billing Cycle', 'Old PO No', 'Old PO File', 'Old Agreement File', 'Updated By', 'Sale Person'],
      renewalRows.map((r) => [r.timestamp, r.container, r.clientName, r.validTill, r.poNo, r.poFile, r.poRenewDate, r.poValue, r.agreementFile, r.agreementValue, r.billingCycle, r.oldPoNo, r.oldPoFile, r.oldAgreementFile, r.updatedBy, r.saleExec]));

    const stamp = periodLabel.replace(/[^A-Za-z0-9]+/g, '-');
    XLSX.writeFile(wb, `Reports-${stamp}.xlsx`);
  };

  return (
    <>
      <PageHeader
        title="Reports"
        subtitle="Month-wise summaries across the lease lifecycle"
        actions={canAct('whatsappReportAdmin') && <DailyReportButton />}
      />

      <div className={styles.kpiRow}>
        <StatCard icon="package" label="Total off-lease" value={offLeaseRows.length} loading={offlease.loading} tint="navy" />
        <StatCard icon="edit" label="Total renewals" value={renewalRows.length} loading={renewals.loading} tint="info" />
        <StatCard icon="check" label="New leases" value={newLeaseRows.length} loading={newLease.loading} tint="success" />
      </div>

      {/* One filter for the whole page. */}
      <div className={styles.filterBar}>
        <label className={styles.filterLabel} htmlFor="rep-year">Year</label>
        <select
          id="rep-year"
          className={styles.monthSelect}
          value={year}
          /* Changing year resets month: the chosen month may not exist in the
             new year, leaving empty tables under a filter that looks valid. */
          onChange={(e) => { setYear(e.target.value); setMonth('all'); }}
        >
          <option value="all">All years</option>
          {years.map((y) => <option key={y} value={y}>{y}</option>)}
        </select>

        <label className={styles.filterLabel} htmlFor="rep-month">Month</label>
        <select id="rep-month" className={styles.monthSelect} value={month} onChange={(e) => setMonth(e.target.value)}>
          <option value="all">All months</option>
          {monthsInYear.map((m) => <option key={m} value={m}>{MONTHS[Number(m) - 1] || m}</option>)}
        </select>

        <label className={styles.filterLabel} htmlFor="rep-sale-person">Sale Person</label>
        <select id="rep-sale-person" className={styles.monthSelect} value={salePerson} onChange={(e) => setSalePerson(e.target.value)}>
          <option value="all">All</option>
          {salePersons.map((sp) => <option key={sp} value={sp}>{sp}</option>)}
        </select>

        <Button variant="secondary" size="sm" onClick={reloadAll} disabled={loading}>Refresh</Button>
        <Button
          variant="primary" size="sm" className={styles.exportBtn}
          onClick={exportExcel}
          disabled={loading || (!offLeaseRows.length && !newLeaseRows.length && !renewalRows.length)}
        >
          Export to Excel
        </Button>
      </div>

      <Card title="Sale Person — Contract Expiry Summary">
        {!leaseExpiry.loading && leaseExpiry.error && <ErrorState message={leaseExpiry.error} onRetry={leaseExpiry.reload} />}
        {(leaseExpiry.loading || !leaseExpiry.error) && (
          <DataGrid
            headers={['Sale Person', 'Client Count', 'Contract Expired >30 Days', 'Contract Expired >90 Days']}
            rows={salePersonExpirySummary}
            loading={leaseExpiry.loading}
            rowKey={(r) => r.name}
            emptyMessage="No overdue leases"
            renderRow={(_v, r) => [
              <td key="n"><strong>{r.name}</strong></td>,
              <td key="c">{r.clientCount}</td>,
              <td key="30">{r.over30}</td>,
              <td key="90">{r.over90}</td>
            ]}
          />
        )}
      </Card>

      <Card title="Off-Lease Report">
        {!offlease.loading && offlease.error && <ErrorState message={offlease.error} onRetry={offlease.reload} />}
        {(offlease.loading || !offlease.error) && (
          <DataGrid
            headers={['Container No', 'Client Name', 'Lease ID', 'Size', 'Type', 'Location', 'Raised By']}
            rows={offLeaseRows}
            loading={offlease.loading}
            rowKey={(r) => `${r.leaseId || ''}-${r.container}`}
            emptyMessage="No off-lease activity for this period"
            renderRow={(_v, it) => [
              <td key="c"><strong>{it.container}</strong></td>,
              <td key="n">{it.clientName || '—'}</td>,
              <td key="l">{it.leaseId || '—'}</td>,
              <td key="s">{it.size || '—'}</td>,
              <td key="t">{it.type || '—'}</td>,
              <td key="loc">{it.location || '—'}</td>,
              <td key="b">{it.raisedBy || '—'}</td>
            ]}
          />
        )}
      </Card>

      <Card title="Off-Lease Throughput — Raised / Stage 1 / Gate In / Inspection / Final Billing">
        {!offlease.loading && offlease.error && <ErrorState message={offlease.error} onRetry={offlease.reload} />}
        {(offlease.loading || !offlease.error) && (
          <>
            <div className={styles.kpiRow}>
              <StatCard icon="package" label={`Off-lease raised — ${periodLabel}`} value={throughputPeriod.raised} loading={offlease.loading} tint="navy" />
              <StatCard icon="edit" label={`Stage 1 entry — ${periodLabel}`} value={throughputPeriod.stage1} loading={offlease.loading} tint="amber" />
              <StatCard icon="inbox" label={`Gate In — ${periodLabel}`} value={throughputPeriod.gateIn} loading={offlease.loading} tint="info" />
              <StatCard icon="check" label={`Inspection — ${periodLabel}`} value={throughputPeriod.inspection} loading={offlease.loading} tint="success"
                footnote={money(throughputPeriod.amt?.inspection) ? `${money(throughputPeriod.amt.inspection)} estimated` : undefined} />
              {/* No rupee glyph in the sprite (see IconSprite.jsx) — check-circle
                  is the nearest honest "this one is done and billed". */}
              <StatCard icon="check-circle" label={`Final Billing — ${periodLabel}`} value={throughputPeriod.billing} loading={offlease.loading} tint="neutral"
                footnote={money(throughputPeriod.amt?.billing) ? `${money(throughputPeriod.amt.billing)} billed` : undefined} />
            </div>
            <p className={styles.hint}>
              Each column counts by its own step&rsquo;s date, so the numbers in a row are not the same
              containers: one raised in October and gated in in November is October&rsquo;s Raised and
              November&rsquo;s Gate In. <strong>Off-Lease Raised</strong> is when the off-lease was raised
              in the app; <strong>Stage 1 Entry</strong> is when the Stage 1 form was actually submitted,
              so a month can show many raised and few entries while a backlog builds. The client&rsquo;s own
              notice date is often earlier and is shown per container when you open a number.{' '}
              <strong>Inspection</strong> carries the repair estimate for the containers inspected in that
              period &mdash; every faulted checklist point plus technician cost &mdash; and{' '}
              <strong>Final Billing</strong> carries the final payable amount, or the outstanding amount
              where no post-adjustment figure was entered. A dash means nothing was ever costed, which is
              not the same as zero.
              {grain === 'month'
                ? ' The monthly table shows every month of the selected year; the Month filter applies to the tiles above and to the daily view.'
                : ' The daily table follows both the Year and Month filters.'}
            </p>
            <div className={styles.grainRow}>
              {/* Switching grain re-keys every bucket (2026-11 vs
                  2026-11-04), so an open cell would point at nothing. */}
              <Button size="sm" variant={grain === 'month' ? 'primary' : 'secondary'} onClick={() => { setGrain('month'); setDrill(null); }}>Monthly</Button>
              <Button size="sm" variant={grain === 'day' ? 'primary' : 'secondary'} onClick={() => { setGrain('day'); setDrill(null); }}>Daily</Button>
            </div>
            <DataGrid
              headers={[grain === 'month' ? 'Month' : 'Date', ...THROUGHPUT_STEPS.map((st) => st.label)]}
              rows={throughputRows}
              loading={offlease.loading}
              rowKey={(r) => r.key}
              rowClassName={(r) => (r._total ? styles.totalRow : '')}
              emptyMessage="No off-lease activity for this period"
              renderRow={(_v, r) => [
                <td key="l"><strong>{r.label}</strong></td>,
                /* A zero is plain text, not a dead button — there is
                   nothing behind it to open. */
                ...THROUGHPUT_STEPS.map((st) => (
                  <td key={st.key}>
                    {r[st.key] > 0 ? (
                      <button
                        type="button"
                        className={styles.link}
                        aria-expanded={!!(drill && drill.bucketKey === r.key && drill.stepKey === st.key)}
                        onClick={() => toggleDrill(r.key, st.key)}
                        title={`Show the ${r[st.key]} container${r[st.key] === 1 ? '' : 's'} behind this`}
                      >
                        {r[st.key]}
                      </button>
                    ) : <span className={styles.zero}>0</span>}
                    {/* The money sits UNDER its own count rather than in a
                        column of its own: it belongs to those exact
                        containers, and splitting it off would double the
                        table's width to say so less clearly. */}
                    {st.amountOf && money(r[`${st.key}Amt`]) && (
                      <span className={styles.cellAmt}>{money(r[`${st.key}Amt`])}</span>
                    )}
                  </td>
                ))
              ]}
            />
            {drillView && (
              <div className={styles.drill}>
                <div className={styles.drillHead}>
                  <strong>{drillView.title}</strong>
                  <span className={styles.drillCount}>
                    {drillView.items.length} container{drillView.items.length === 1 ? '' : 's'}
                  </span>
                  <Button size="sm" variant="secondary" onClick={() => setDrill(null)}>Close</Button>
                </div>
                <DataGrid
                  headers={['Container No', 'Client Name', 'Lease ID', drillView.stepLabel + ' date', 'Gate In', 'Notice Given', 'Inspection Amount', 'Final Billing Amount', 'Current Stage']}
                  rows={drillView.rows}
                  rowKey={(r, i) => (r._total ? '__total' : `${r.container}-${r.leaseId || ''}-${i}`)}
                  rowClassName={(r) => (r._total ? styles.totalRow : '')}
                  emptyMessage="Nothing in this bucket"
                  renderRow={(_v, r) => (r._total ? [
                    /* One totals line, for the two money columns only — the
                       dates and the stage have nothing to add up. */
                    <td key="c" colSpan={6}><strong>Total</strong></td>,
                    <td key="ia"><strong>{money(r.inspectionAmount) || '—'}</strong></td>,
                    <td key="ba"><strong>{money(r.billingAmount) || '—'}</strong></td>,
                    <td key="s" />
                  ] : [
                    <td key="c"><strong>{r.container}</strong></td>,
                    <td key="n">{r.clientName || '—'}</td>,
                    <td key="l">{r.leaseId || '—'}</td>,
                    <td key="w">{r.when || '—'}</td>,
                    <td key="g">{r.gateInDate || '—'}</td>,
                    <td key="i">{r.intimationDate || '—'}</td>,
                    <td key="ia">{money(r.inspectionAmount) || '—'}</td>,
                    <td key="ba">{money(r.billingAmount) || '—'}</td>,
                    <td key="s">{r.currentStage || '—'}</td>
                  ])}
                />
              </div>
            )}
          </>
        )}
      </Card>

      <Card title="Live Off-Lease Pipeline — Stage 1 to Stage 5">
        {!myTasks.loading && myTasks.error && <ErrorState message={myTasks.error} onRetry={myTasks.reload} />}
        {(myTasks.loading || !myTasks.error) && (
          <DataGrid
            headers={['Stage', 'Name', 'Pending Count']}
            rows={offLeaseStagePending}
            loading={myTasks.loading}
            rowKey={(r) => r.taskKey}
            emptyMessage="Nothing pending"
            renderRow={(_v, r) => [
              <td key="s"><strong>{r.stage}</strong> — {r.label}</td>,
              <td key="o">{r.owner}</td>,
              <td key="c">{r.count}</td>
            ]}
          />
        )}
      </Card>

      <Card title="New Lease Report">
        {!newLease.loading && newLease.error && <ErrorState message={newLease.error} onRetry={newLease.reload} />}
        {!newLease.loading && newLease.data?.error && <ErrorState message={newLease.data.error} onRetry={newLease.reload} />}
        {(newLease.loading || (!newLease.error && !newLease.data?.error)) && (
          <DataGrid
            headers={[
              'Deployed Date', 'Container No', 'Client Name', 'Order No', 'Order Type',
              'Qty', 'Size', 'Type', 'Location', 'Sale Executive'
            ]}
            rows={newLeaseRows}
            loading={newLease.loading}
            rowKey={(r, i) => `${r.orderNo}-${r.container}-${i}`}
            emptyMessage="No new leases for this period"
            renderRow={(_v, r) => [
              <td key="d">{r.deployedDate || '—'}</td>,
              <td key="c"><strong>{r.container}</strong></td>,
              <td key="n">{r.clientName || '—'}</td>,
              <td key="o">{r.orderNo || '—'}</td>,
              <td key="ot">{r.orderType || '—'}</td>,
              <td key="q">{r.qty || '—'}</td>,
              <td key="s">{r.size || '—'}</td>,
              <td key="t">{r.productType || '—'}</td>,
              <td key="loc">{r.location || '—'}</td>,
              <td key="e">{r.saleExec || '—'}</td>
            ]}
          />
        )}
      </Card>

      <Card title="Agreement Renewal Report">
        {!renewals.loading && renewals.error && <ErrorState message={renewals.error} onRetry={renewals.reload} />}
        {!renewals.loading && renewals.data?.error && <ErrorState message={renewals.data.error} onRetry={renewals.reload} />}
        {/* Explicit request 2026-09-28: renewals broken down week-wise, on
            top of the year/month/sale-person filter already applied above —
            same renewalRows the table below reads, just grouped further. */}
        {!renewals.loading && renewalsByWeek.length > 0 && (
          <div className={styles.weekRow}>
            {renewalsByWeek.map((w) => (
              <div key={w.key} className={styles.weekChip}>
                <span className={styles.weekChipLabel}>{w.label}</span>
                <span className={styles.weekChipCount}>{w.count}</span>
              </div>
            ))}
          </div>
        )}
        {(renewals.loading || (!renewals.error && !renewals.data?.error)) && (
          <DataGrid
            headers={[
              'Renewed On', 'Container No', 'Client Name', 'Valid Till',
              'PO No', 'PO File', 'PO Renew Date', 'PO Value', 'Agreement File', 'Agreement Value', 'Billing Cycle',
              'Old PO No', 'Old PO File', 'Old Agreement File', 'Updated By', 'Sale Person'
            ]}
            rows={renewalRows}
            loading={renewals.loading}
            rowKey={(r, i) => `${r.container}-${r.timestamp}-${i}`}
            emptyMessage="No renewals for this period"
            renderRow={(_v, r) => [
              <td key="t">{formatActionTimestamp(r.timestamp) || '—'}</td>,
              <td key="c"><strong>{r.container}</strong></td>,
              <td key="n">{r.clientName || '—'}</td>,
              <td key="v">{r.validTill || '—'}</td>,
              <td key="p">{r.poNo || '—'}</td>,
              <td key="pf">{renderCellValue(r.poFile)}</td>,
              <td key="prd">{r.poRenewDate || '—'}</td>,
              <td key="pv">{r.poValue || '—'}</td>,
              <td key="af">{renderCellValue(r.agreementFile)}</td>,
              <td key="av">{r.agreementValue || '—'}</td>,
              <td key="bc">{r.billingCycle || '—'}</td>,
              <td key="op">{r.oldPoNo || '—'}</td>,
              <td key="opf">{renderCellValue(r.oldPoFile)}</td>,
              <td key="oaf">{renderCellValue(r.oldAgreementFile)}</td>,
              <td key="u">{r.updatedBy || '—'}</td>,
              <td key="sp">{r.saleExec || '—'}</td>
            ]}
          />
        )}
      </Card>
    </>
  );
}
