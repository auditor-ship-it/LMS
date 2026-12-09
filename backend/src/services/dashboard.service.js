/**
 * Port of LMS.js's Deployed Summary/Detail slice (also present in
 * backend/src/services/dashboard.service.js — copied here rather than
 * shared, per the "duplication over cross-app sharing" decision, see
 * splendid-rolling-candy.md). Only the two Deployed Summary functions are
 * ported — the original file's dashboard/report-suite functions depend on
 * Accounts & Collection's receivablesCategory.service.js, which doesn't
 * belong in this backend; Deployed Summary itself only ever reads
 * SHEETS.DEPLOYED, so it has no such dependency.
 */
import { safeStr, parseDate } from '../utils/format.js';
import { _expiryOrderNoMap, _resolveOrderNo, _deployedRawValues, getExpiryDataByFilter, _agreementStartDateMap, _resolveRenewalColumns, _stage1AddressMap } from './expiry.service.js';
import { getSheetDataFromMongo } from './mongoSheetData.service.js';
import { SHEETS } from '../config/sheets.config.js';
import { getPoAgreementHistoryByContainer } from './poAgreementHistory.service.js';
import { diffLiveAgainstSnapshot, monthKeyOf, previousMonthKey } from './deployedSheetSnapshot.service.js';

/* Explicit request 2026-11-10 ("deployed sheet rate tha only show this
   emails login only"): Rate is pricing data — isRateOrAmountHeader hides it
   system-wide by default, with Deployed Summary's own Rate column already a
   deliberate, EARLIER exception to that (see getDeployedDetailData's own
   Rate comment, and deployedSummaryExcel.service.js's identical exception).
   This narrows that exception further, to only these three logins — every
   consumer of getDeployedDetailData/getOffLeasedWithFinalBillingDue (the
   live web table, this page's own quick Excel/PDF export, AND both
   server-built Excel downloads, which call these same two functions — see
   deployedSummaryExcel.service.js) is protected from this one check, since
   none of them have their own separate copy of the Rate value. */
const RATE_VISIBLE_EMAILS = new Set([
  'mansi.agarwal@crystalgroup.in',
  'shivani.dhall@crystalgroup.in',
  'dmo@crystalgroup.in'
]);
/* Explicit request 2026-11-16 ("deployed sheet api acess for rate data" /
 * "api key"): the public API's own /deployed-summary/detail route
 * (routes/public.routes.js) calls this with `user: null` (reuse()'s normal
 * shape for a read), since an API key has no LMS login/email of its own to
 * check against RATE_VISIBLE_EMAILS — Rate silently came back blank for
 * every API key caller regardless of scope. A key is itself an admin-issued,
 * deliberately provisioned credential (the API Access screen), the same
 * trust tier as being one of the three named logins above, so
 * `user.viaApiKey` (set only by that one route, never by a session user)
 * grants the same access a named login would, without widening what any
 * ordinary logged-in user can see. */
function canSeeRate(user) {
  if (user?.viaApiKey) return true;
  return RATE_VISIBLE_EMAILS.has(String(user?.email || '').trim().toLowerCase());
}

export function normalizeContainerType(rawType) {
  if (!rawType) return 'Other';
  const t = rawType.toString().trim().toLowerCase();
  if (t.indexOf('refer') !== -1) return 'Refer';
  if (t.indexOf('dry') !== -1) return 'Dry';
  if (t.indexOf('iso') !== -1 || t.indexOf('tank') !== -1) return 'ISO TANK';
  return rawType.toString().trim();
}

export async function getDeployedSummaryData() {
  // Shared cached read (expiry.service.js's _deployedRawValues) — Lease
  // Expiry, Deployed Summary and Deployed Detail all read this same sheet;
  // added 2026-08-26 so opening any of them doesn't cost its own live read.
  const { values, _stale, _staleSince } = await _deployedRawValues();
  const rows = values.slice(1);
  if (!rows.length) return { months: [], types: [], sizes: [], typeSizes: {}, rows: [] };

  const containers = [];
  let minDate = null;
  const typeSet = {}, sizeSet = {}, typeSizeSet = {};

  for (const row of rows) {
    if (!row[0] || String(row[0]).trim() === '') continue;

    const deployDate = parseDate(row[6]); // G = Deployed Date
    if (!deployDate) continue;

    const actionTimestamp = parseDate(row[21]); // V = Action Timestamp
    const actionStatus = safeStr(row[22]).toLowerCase(); // W = Action Status

    const type = normalizeContainerType(row[3]); // D = Type
    const size = safeStr(row[2]).trim() || 'Unknown'; // C = Size

    containers.push({
      containerNo: safeStr(row[0]).trim(),
      deployDate,
      offLeaseDate: (actionStatus === 'off-lease' && actionTimestamp) ? actionTimestamp : null,
      offLeased: actionStatus === 'off-lease',
      type, size
    });
    typeSet[type] = true;
    sizeSet[size] = true;
    if (!typeSizeSet[type]) typeSizeSet[type] = {};
    typeSizeSet[type][size] = true;
    if (!minDate || deployDate < minDate) minDate = new Date(deployDate);
  }

  if (containers.length === 0 || !minDate) return { months: [], types: [], sizes: [], typeSizes: {}, rows: [] };

  const typePriority = ['Refer', 'Dry', 'ISO TANK'];
  let types = [];
  for (const tp of typePriority) if (typeSet[tp]) types.push(tp);
  types = types.concat(Object.keys(typeSet).filter((t) => typePriority.indexOf(t) === -1).sort());
  const sizes = Object.keys(sizeSet).sort();
  const typeSizes = {};
  for (const t of types) typeSizes[t] = typeSizeSet[t] ? Object.keys(typeSizeSet[t]).sort() : [];

  const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const months = [];
  let cursor = new Date(minDate.getFullYear(), minDate.getMonth(), 1);
  const endBound = new Date(new Date().getFullYear(), new Date().getMonth() + 1, 1);
  while (cursor < endBound) {
    months.push({
      label: `${MONTH_NAMES[cursor.getMonth()]} ${cursor.getFullYear()}`,
      start: new Date(cursor.getTime()),
      end: new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1)
    });
    cursor = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1);
  }
  months.reverse();
  if (months.length === 0) return { months: [], types, sizes, typeSizes, rows: [] };

  function emptyStat() {
    const s = { total: 0 };
    for (const t of types) s[t] = 0;
    return s;
  }
  function emptyTsMap() {
    const map = {};
    for (const t of types) {
      map[t] = { total: 0 };
      const szArr = typeSizes[t] || [];
      for (const sz of szArr) map[t][sz] = 0;
    }
    return map;
  }

  /* Final Billing Date per container, so Closing below can include the
     off-leased containers being billed out this month — explicit request
     2026-12-09, the same merge getDeployedDetailData's 'closing' category
     does for the LIST. Built from the one shared helper both sides use, so
     the KPI and the list can never drift apart. */
  const fbdByContainer = await _finalBillingDateByContainer();

  const summaryRows = [];
  for (const mObj of months) {
    const ms = mObj.start.getTime(), me = mObj.end.getTime();
    const opening = emptyStat(), addition = emptyStat(), deletion = emptyStat();
    const openingTs = emptyTsMap(), additionTs = emptyTsMap(), deletionTs = emptyTsMap();
    const finalBilling = emptyStat(), finalBillingTs = emptyTsMap();

    /* Containers the Closing scan already returns this month. Built as a
       FIRST pass because the final-billing count below must skip them
       entirely — getDeployedDetailData flags such a container in place
       rather than appending a second row, so counting it here would put the
       KPI one ahead of the list. The Deployed sheet repeats a container
       across rows (renewal cycles, re-deployments), and those rows can fall
       on OPPOSITE sides of this test: row A inside the closing window, row B
       outside it. Keyed on the container, not the row, so row B can't
       sneak the container back into the count. */
    const closingSet = new Set();
    for (const ct of containers) {
      const dt = ct.deployDate.getTime();
      const ot = ct.offLeaseDate ? ct.offLeaseDate.getTime() : null;
      if (dt < me && (ot === null || ot >= me)) closingSet.add(_containerKey(ct.containerNo));
    }
    const fbCounted = new Set();

    for (const ct of containers) {
      const dt = ct.deployDate.getTime();
      const ot = ct.offLeaseDate ? ct.offLeaseDate.getTime() : null;

      // Off-leased, billed out THIS month, not already in Closing, counted once.
      if (ct.offLeased) {
        const key = _containerKey(ct.containerNo);
        const fbd = fbCounted.has(key) || closingSet.has(key) ? null : fbdByContainer.get(key);
        const ft = fbd ? fbd.getTime() : null;
        if (ft !== null && ft >= ms && ft < me) {
          fbCounted.add(key);
          finalBilling.total++; finalBilling[ct.type] = (finalBilling[ct.type] || 0) + 1;
          finalBillingTs[ct.type].total++;
          finalBillingTs[ct.type][ct.size] = (finalBillingTs[ct.type][ct.size] || 0) + 1;
        }
      }

      if (dt < ms && (ot === null || ot >= ms)) {
        opening.total++; opening[ct.type] = (opening[ct.type] || 0) + 1;
        openingTs[ct.type].total++; openingTs[ct.type][ct.size] = (openingTs[ct.type][ct.size] || 0) + 1;
      }
      if (dt >= ms && dt < me) {
        addition.total++; addition[ct.type] = (addition[ct.type] || 0) + 1;
        additionTs[ct.type].total++; additionTs[ct.type][ct.size] = (additionTs[ct.type][ct.size] || 0) + 1;
      }
      if (ot !== null && ot >= ms && ot < me) {
        deletion.total++; deletion[ct.type] = (deletion[ct.type] || 0) + 1;
        deletionTs[ct.type].total++; deletionTs[ct.type][ct.size] = (deletionTs[ct.type][ct.size] || 0) + 1;
      }
    }

    /* Closing = opening + net + the off-leased containers whose Final
       Billing Date falls in this month (request 2026-12-09). The final
       term is why Closing no longer equals Opening + Net on screen — that
       was spelled out and accepted when the merge was chosen. `finalBilling`
       is returned alongside so the UI can show the split rather than leave
       the arithmetic looking broken. */
    const net = { total: addition.total - deletion.total }, netTs = emptyTsMap();
    const closing = { total: opening.total + net.total + finalBilling.total }, closingTs = emptyTsMap();
    for (const tn of types) {
      net[tn] = (addition[tn] || 0) - (deletion[tn] || 0);
      netTs[tn].total = net[tn];
      closing[tn] = (opening[tn] || 0) + net[tn] + (finalBilling[tn] || 0);
      closingTs[tn].total = closing[tn];
      const szArr = typeSizes[tn] || [];
      for (const sz of szArr) {
        netTs[tn][sz] = (additionTs[tn][sz] || 0) - (deletionTs[tn][sz] || 0);
        closingTs[tn][sz] = (openingTs[tn][sz] || 0) + (netTs[tn][sz] || 0) + (finalBillingTs[tn]?.[sz] || 0);
      }
    }

    summaryRows.push({
      month: mObj.label,
      opening, addition, deletion,
      net, closing, finalBilling,
      _sz: { opening: openingTs, addition: additionTs, deletion: deletionTs, net: netTs, closing: closingTs, finalBilling: finalBillingTs }
    });
  }

  return {
    months: months.map((m) => m.label), types, sizes, typeSizes, rows: summaryRows,
    ...(_stale ? { _stale, _staleSince } : {})
  };
}

export async function getDeployedDetailData(monthLabel, category, typeFilter, sizeFilter, user) {
  const rateAllowed = canSeeRate(user);
  /* 'finalBilling' — explicit request 2026-11-10 ("final billing is month
     ka hai tho woh bhi aajaye... add kar na"): surfaces the SAME off-leased-
     with-Final-Billing-Date-due-this-month-or-later containers the Excel
     export already red-highlights (getOffLeasedWithFinalBillingDue), now
     reachable from the web page too via this same detail endpoint/panel —
     deliberately NOT folded into 'closing' or any arithmetic category (see
     that function's own doc comment for why: its count must never disagree
     with getDeployedSummaryData's independently-computed KPIs). Delegates
     entirely rather than duplicating its row-scan; Type/Size filters are
     applied after, same as every other category below. */
  if (category === 'finalBilling') {
    const { containers: fb } = await getOffLeasedWithFinalBillingDue(monthLabel, user);
    const cleanType = typeFilter ? normalizeContainerType(typeFilter).toLowerCase() : '';
    const cleanSize = sizeFilter ? sizeFilter.toLowerCase().trim() : '';
    const filtered = fb.filter((c) =>
      (!cleanType || normalizeContainerType(c.type).toLowerCase() === cleanType) &&
      (!cleanSize || String(c.size).toLowerCase().trim() === cleanSize));

    /* Mark the ones Closing was ALREADY counting on its own (off-leased only
       after this month ended, so their Deployed row still falls inside the
       closing window). They are due for final billing this month like the
       rest, but they are NOT part of what the month-wise table's "Final
       Billing (Off-Lease)" row ADDS to Closing — that row is an addend, so
       counting them twice would break the column. Without this marker the
       table cell (say 20) and this panel (24) look like a contradiction;
       the UI uses it to spell the split out. */
    const closingSet = new Set(
      (await getDeployedDetailData(monthLabel, 'closing', typeFilter, sizeFilter, user)).containers
        .filter((c) => c.countedInClosingAlready)
        .map((c) => _containerKey(c.container))
    );
    return {
      containers: filtered.map((c) => ({
        ...c,
        countedInClosingAlready: closingSet.has(_containerKey(c.container))
      }))
    };
  }
  const parts = monthLabel.trim().split(' ');
  const monthStr = parts[0], year = parseInt(parts[1], 10);
  const monthOrder = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
  const monthNum = monthOrder[monthStr];
  if (monthNum === undefined) return { containers: [] };
  const monthStart = new Date(year, monthNum, 1), monthEnd = new Date(year, monthNum + 1, 1);
  const ms = monthStart.getTime(), me = monthEnd.getTime();

  const { values } = await _deployedRawValues();
  const rows = values.slice(1);
  if (!rows.length) return { containers: [] };

  // SHEETS.DEPLOYED doesn't carry Order No directly — join it the same way
  // Lease Expiry does, via the cached container -> Order No map built from
  // Operation sheet / New Lease (see expiry.service.js).
  const ordMap = await _expiryOrderNoMap();
  // Billing Address / Dispatch Address — explicit request 2026-11-18, joined
  // by the SAME Order No this table already resolves per row below (see
  // _stage1AddressMap's own doc comment for the exact sheet/columns).
  const addressMap = await _stage1AddressMap();
  // PO No / PO Validity — explicit request 2026-10-27 ("po no show for this
  // and po vaild show" / follow-up "PO Validity this is not shpoe for
  // deployed"): the exported "Deployed Containers" sheet had PO PDF (a
  // link) but never the actual PO Number or its own valid-till date.
  // Resolved by header (same helper getExpiryDataByFilter/completeDocStage
  // use), not a hardcoded index — this sheet's columns have shifted before.
  const { poCol, poValidityCol, cycleCol } = _resolveRenewalColumns(values[0] || []);
  /* Per-container, per-FIELD "what actually changed" — explicit follow-up
     2026-11-10 ("konse konse update hua hai 25 oct se... us col ka data ko
     [green kar do]... PO No chnage tho wahi green hoga... excel pe bhi
     green hoga"): replaces the old row-level date-proxy below with the SAME
     real snapshot diff the Excel export already highlights with (see
     deployedSummaryExcel.service.js's own changedFieldsByContainer) — only
     the specific cell(s) that actually differ light up, on the web table
     exactly like the Excel file, not a whole-row guess. Diffed against the
     most recent saved monthly snapshot before the current one (see
     deployedSheetSnapshot.service.js's diffLiveAgainstSnapshot doc comment
     for why there's no snapshot dated exactly "25 Oct" but the real one is
     close). Best-effort — no snapshot yet (or a read failure) degrades to
     no highlighting at all, never a wrong one. */
  const changedFieldsByContainer = new Map();
  try {
    const diff = await diffLiveAgainstSnapshot(previousMonthKey(monthKeyOf(new Date())));
    if (diff.ok) {
      for (const { container, fieldChanges } of diff.changed) {
        if (!changedFieldsByContainer.has(container)) changedFieldsByContainer.set(container, new Set());
        const set = changedFieldsByContainer.get(container);
        for (const fc of fieldChanges) set.add(String(fc.header || '').trim().toLowerCase());
      }
    }
  } catch (e) { /* additive — a diff failure must not break the detail table itself */ }

  const cleanType = typeFilter ? normalizeContainerType(typeFilter).toLowerCase() : '';
  const cleanSize = sizeFilter ? sizeFilter.toLowerCase().trim() : '';
  const containers = [];

  for (const row of rows) {
    if (!row[0] || String(row[0]).trim() === '') continue;
    const deployDate = parseDate(row[6]); // G = Deployed Date
    if (!deployDate) continue;

    const dt = deployDate.getTime();
    const actionTs = parseDate(row[21]); // V = Action Timestamp
    const actionSt = safeStr(row[22]).toLowerCase(); // W = Action Status
    const ot = (actionSt === 'off-lease' && actionTs) ? actionTs.getTime() : null;

    // D(3) = Type, C(2) = Size
    if (cleanType && normalizeContainerType(row[3]).toLowerCase() !== cleanType) continue;
    if (cleanSize && safeStr(row[2]).trim().toLowerCase() !== cleanSize) continue;

    let include = false, movement = '';
    if (category === 'opening') { include = (dt < ms && (ot === null || ot >= ms)); movement = 'Existing'; }
    else if (category === 'addition') { include = (dt >= ms && dt < me); movement = 'Addition'; }
    else if (category === 'deletion') { include = (ot !== null && ot >= ms && ot < me); movement = 'Deletion'; }
    else if (category === 'closing') { include = (dt < me && (ot === null || ot >= me)); movement = 'Existing'; }
    else if (category === 'net') {
      if (dt >= ms && dt < me) { include = true; movement = 'Addition'; }
      else if (ot !== null && ot >= ms && ot < me) { include = true; movement = 'Deletion'; }
    }
    if (!include) continue;

    const renewalSubmitted = parseDate(row[39]); // AN = Renewal Submitted Date
    const approvalDate = parseDate(row[42]);     // AQ = Approval Date
    const lastUpdatedDate = [renewalSubmitted, actionTs, approvalDate]
      .filter(Boolean)
      .sort((a, b) => b.getTime() - a.getTime())[0] || null;

    const orderNo = _resolveOrderNo(ordMap, row[0], row[1]); // client-disambiguated — see expiry.service.js's own doc comment
    const address = addressMap[orderNo];

    containers.push({
      container: safeStr(row[0]),   // A = Container
      orderNo,
      // Billing Address / Dispatch Address — explicit request 2026-11-18,
      // from the Stage 1 order form, joined by Order No just above. Blank
      // for any container whose Order No never resolved, or whose Stage 1
      // form row never had an address filled in (no fabricated fallback).
      billingAddress: address?.billingAddress || '',
      dispatchAddress: address?.dispatchAddress || '',
      clientCode: safeStr(row[15]),  // P = Client Code
      clientName: safeStr(row[1]),   // B = Client Name
      size: safeStr(row[2]),         // C = Size
      type: safeStr(row[3]),         // D = Type
      location: safeStr(row[4]),     // E = Location
      deployedDate: safeStr(row[6]), // G = Deployed Date
      validUpto: safeStr(row[7]),    // H = Valid Upto
      rate: rateAllowed ? (typeof row[13] === 'number' ? row[13] : 0) : '', // N = Rate — see canSeeRate
      billingType: safeStr(row[16]), // Q = Billing Type
      billingCycle: safeStr(row[cycleCol]),
      agreementUrl: safeStr(row[8]), // I = Agreement PDF
      poNo: safeStr(row[poCol]),
      poValidity: safeStr(row[poValidityCol]),
      poAttachment: safeStr(row[11]), // L = PO PDF
      movement,
      offLeaseDate: movement === 'Deletion' ? safeStr(row[21]) : '', // V = Action TS
      lastUpdated: lastUpdatedDate ? safeStr(lastUpdatedDate) : '',
      // Lowercased header names that actually differ from the last saved
      // snapshot (see changedFieldsByContainer above) — [] when nothing
      // changed or no snapshot/diff was available.
      changedFields: [...(changedFieldsByContainer.get(safeStr(row[0])) || [])],
      recentlyUpdated: changedFieldsByContainer.has(safeStr(row[0]))
    });
  }

  /* Off-leased containers whose Final Billing Date lands in THIS month are
     appended to Closing — explicit request 2026-12-09 ("yah sab hai na
     deployed ke closing mai dikh ne chahhiye hai... kyu ki inka Final
     billing Date oct ka hai"). Closing only: these rows are not part of
     Opening/Addition/Deletion/Net by definition (they left the deployed
     pool when they were off-leased), and adding them to those categories
     would corrupt the movement arithmetic outright rather than just widen
     one list. See getOffLeasedWithFinalBillingDue's own doc comment for the
     accepted Closing-list-vs-Closing-KPI mismatch this introduces.

     Deduped on container so one container can never appear twice in the
     list. A container the scan above ALREADY produced (its Deployed row is
     still "closing" this month because it was off-leased only after the
     month ended) is FLAGGED in place rather than skipped — it still needs
     the red Final-Billing tint, and dropping the flag would leave it
     looking like an ordinary deployed row. Confirmed live 2026-12-09:
     Oct 2026 had 24 in the group but only 20 absent from Closing, so 4
     would have silently lost their highlight under a plain skip.

     Matched on a trimmed, lower-cased container number: the Deployed sheet
     and Off-Lease Tracking disagree on case for hand-typed identifiers
     ("SITE CABIN 52" vs "Site Cabin 52"), and an exact-string match would
     treat those as two different containers and list the row twice.

     Type/Size filters are re-applied here because getOffLeasedWithFinal-
     BillingDue doesn't take them — same as the 'finalBilling' branch at the
     top of this function. */
  if (category === 'closing') {
    const { containers: fbRows } = await getOffLeasedWithFinalBillingDue(monthLabel, user);
    const normNo = (v) => safeStr(v).trim().toLowerCase();
    const byContainer = new Map(containers.map((c) => [normNo(c.container), c]));
    for (const c of fbRows) {
      if (cleanType && normalizeContainerType(c.type).toLowerCase() !== cleanType) continue;
      if (cleanSize && safeStr(c.size).trim().toLowerCase() !== cleanSize) continue;
      const already = byContainer.get(normNo(c.container));
      if (already) {
        already.finalBillingDue = true;
        already.finalBillingDate = already.finalBillingDate || c.finalBillingDate;
        /* Closing was already counting this container on its own, so the
           month-wise table's "Final Billing (Off-Lease)" addend must NOT
           include it (see the 'finalBilling' branch at the top of this
           function, and getDeployedSummaryData's closingSet). It still gets
           the red tint — it IS due for final billing this month. */
        already.countedInClosingAlready = true;
        continue;
      }
      byContainer.set(normNo(c.container), c);
      containers.push(c);
    }
  }

  return { containers };
}

/**
 * Container No (col 0) -> Final Billing Date (col 13, "Final Billing Date"
 * per olHeaders.generated.js), from the Off-Lease Tracking sheet. Last match
 * wins — that sheet is append-only, so if a container was off-leased more
 * than once over its life, the LAST row is the current/relevant cycle.
 *
 * Only rows whose Intimation Approval Status is 'Approved' count — explicit
 * request 2026-10-27 ("yah approved hoga yahi haa bas"): a container whose
 * off-lease intimation was 'Sent Back' (not yet re-approved) shouldn't show
 * up as if it were a settled off-lease. Resolved by header NAME, not
 * olHeaders.generated.js's static OL_HEADERS array — that file is stale for
 * this sheet (confirmed live 2026-10-27: it puts "Intimation Approval
 * Status" at index 107, but the live sheet has it at index 30 — a real
 * drift between the generated file and the live layout, not a typo).
 *
 * Extracted into a shared helper 2026-12-09 when getDeployedSummaryData
 * started needing the same map for its Closing KPI: the KPI count and
 * getOffLeasedWithFinalBillingDue's list MUST agree, and two hand-copied
 * versions of this filter would eventually disagree about one of the two
 * rules above. Cheap to call twice — getSheetDataFromMongo is Mongo-backed
 * and cached for 60s, so the second call costs nothing.
 */
async function _finalBillingDateByContainer() {
  const { headers, rows } = await getSheetDataFromMongo(SHEETS.OFF_LEASE_TRACKING);
  const approvalStatusCol = headers.findIndex((h) => String(h || '').trim() === 'Intimation Approval Status');
  const map = new Map();
  for (const r of rows) {
    const c = _containerKey(r[0]);
    if (!c) continue;
    if (approvalStatusCol >= 0 && safeStr(r[approvalStatusCol]).trim().toLowerCase() !== 'approved') continue;
    const fbd = parseDate(r[13]);
    if (fbd) map.set(c, fbd);
  }
  return map;
}

/** Trimmed + lower-cased container number, the one key every Deployed-vs-
 *  Off-Lease-Tracking join here uses. The two sheets disagree on case for
 *  hand-typed identifiers ("SITE CABIN 52" vs "Site Cabin 52"), and an
 *  exact-string join silently treats those as two different containers. */
const _containerKey = (v) => safeStr(v).trim().toLowerCase();

/**
 * Off-leased containers whose Final Billing Date falls in THIS MONTH
 * EXACTLY — Final Billing Date is set on the Off-Lease Tracking sheet
 * (SHEETS.OFF_LEASE_TRACKING, col_13, "Final Billing Date") during Stage 1
 * intake — the target cutoff date Stage 5/Billing reconciles actual charges
 * against — and a container billed out in a given month is still
 * billing-relevant for that month even though it's no longer in the
 * "currently deployed" pool.
 *
 * MONTH RULE CHANGED 2026-12-09 (explicit request: "wese koi nov ka hai tho
 * woh nov mai deikhe" — a November Final Billing Date belongs in November's
 * view). Each container now appears in exactly ONE month: the month of its
 * own Final Billing Date. This REVERSES the 2026-10-27 widening ("oct bhi
 * and nov bhi and koi dec hai tho woh bhi dikhega", which had made it
 * "this month or any later month, no upper bound") — under that rule a
 * Nov date showed in Oct's view AND Nov's view, double-counting it across
 * months, which is what the new request is correcting. Both an
 * already-passed and a still-future Final Billing Date are now excluded
 * from this month.
 *
 * FOLDED INTO 'closing' 2026-12-09 (explicit request: "yah sab hai na
 * deployed ke closing mai dikh ne chahhiye"). This function stays separate
 * so the 'finalBilling' KPI card can still show the group on its own, but
 * getDeployedDetailData's 'closing' category now appends these rows too.
 * KNOWN AND ACCEPTED CONSEQUENCE: the Closing container LIST no longer
 * matches getDeployedSummaryData's independently-computed Closing KPI
 * (opening + net, pure arithmetic) — the list is larger by exactly the
 * number of rows here. That mismatch was the original reason this was kept
 * separate; the user was shown the trade-off on 2026-12-09 and chose the
 * merge anyway. Do NOT "fix" the gap by quietly changing the KPI
 * arithmetic — Opening/Addition/Deletion/Net must keep meaning what they
 * mean. Rows carry finalBillingDue: true so consumers can still tell them
 * apart (see deployedSummaryExcel.service.js, which red-fills their whole
 * row BACKGROUND — explicit request 2026-10-27 "data shoe ho par
 * background row red dikhe" — not the text/font color).
 */
export async function getOffLeasedWithFinalBillingDue(monthLabel, user) {
  const rateAllowed = canSeeRate(user);
  const parts = monthLabel.trim().split(' ');
  const monthStr = parts[0], year = parseInt(parts[1], 10);
  const monthOrder = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
  const monthNum = monthOrder[monthStr];
  if (monthNum === undefined) return { containers: [] };
  // Exact-month window [ms, me) — see this function's own doc comment for
  // why the upper bound exists (2026-12-09 request).
  const ms = new Date(year, monthNum, 1).getTime();
  const me = new Date(year, monthNum + 1, 1).getTime();

  const { values } = await _deployedRawValues();
  const deployedRows = values.slice(1);
  if (!deployedRows.length) return { containers: [] };

  const { poCol, poValidityCol, cycleCol } = _resolveRenewalColumns(values[0] || []);
  const ordMap = await _expiryOrderNoMap();

  const finalBillingByContainer = await _finalBillingDateByContainer();

  const containers = [];
  const seenContainers = new Set();
  for (const row of deployedRows) {
    const containerNo = safeStr(row[0]).trim();
    if (!containerNo) continue;
    const actionStatus = safeStr(row[22]).trim().toLowerCase(); // W = Action Status
    if (actionStatus !== 'off-lease') continue;

    const fbd = finalBillingByContainer.get(_containerKey(containerNo));
    if (!fbd) continue;
    const fbt = fbd.getTime();
    if (fbt < ms || fbt >= me) continue;   // exact month only — see doc comment

    /* One entry per CONTAINER, not per Deployed row. The Deployed sheet
       carries a container on more than one row (renewal cycles,
       re-deployments), and more than one of those rows can be stamped
       "Off-Lease" — TRIU6617353 had exactly that in Oct 2026, so this
       function returned it twice and the "Final Billing Due" count read 24
       for 23 real containers. Found 2026-12-09 when the count stopped
       agreeing with the month-wise table's own addend. */
    if (seenContainers.has(_containerKey(containerNo))) continue;
    seenContainers.add(_containerKey(containerNo));

    containers.push({
      container: containerNo,
      orderNo: _resolveOrderNo(ordMap, row[0], row[1]),
      clientCode: safeStr(row[15]),  // P = Client Code
      clientName: safeStr(row[1]),   // B = Client Name
      size: safeStr(row[2]),         // C = Size
      type: safeStr(row[3]),         // D = Type
      location: safeStr(row[4]),     // E = Location
      deployedDate: safeStr(row[6]), // G = Deployed Date
      validUpto: safeStr(row[7]),    // H = Valid Upto
      rate: rateAllowed ? (typeof row[13] === 'number' ? row[13] : 0) : '', // N = Rate (Deployed sheet's own col 13 — unrelated to Off-Lease Tracking's own col 13 used above) — see canSeeRate
      billingType: safeStr(row[16]), // Q = Billing Type
      billingCycle: safeStr(row[cycleCol]),
      agreementUrl: safeStr(row[8]), // I = Agreement PDF
      poNo: safeStr(row[poCol]),
      poValidity: safeStr(row[poValidityCol]),
      poAttachment: safeStr(row[11]), // L = PO PDF
      movement: 'Off-Lease (Final Billing)',
      offLeaseDate: safeStr(row[21]), // V = Action Timestamp
      finalBillingDate: safeStr(fbd),
      finalBillingDue: true,
      lastUpdated: '',
      recentlyUpdated: false
    });
  }

  return { containers };
}

/**
 * PO & Agreement Tracker — explicit request 2026-10-16: a day-strip view
 * (one month at a time) of every deployed container's Agreement Valid Upto
 * and PO Validity dates, so a client's two dates can be spotted on the
 * calendar at a glance. Reuses getExpiryDataByFilter('pending', null) —
 * the same "every currently-deployed container" list Lease Expiry's own
 * default tab and the daily digest email already use (unscoped: null
 * bypasses Sale-Person visibility, same as leaseExpiryDigest.service.js) —
 * rather than re-reading/re-parsing the Deployed sheet a second way.
 * Returns only what this page needs; the fuller Lease Expiry row (band,
 * remarks, action status, …) is irrelevant here.
 *
 * agreementStartDate (explicit request 2026-10-16, for a coverage range
 * rather than a single end-date tick): prefers item.renewedDate (the
 * Deployed sheet's own col AA, set on every Save/Submit — reflects the
 * CURRENT agreement period), falling back to _agreementStartDateMap()'s
 * New Lease Reff join by Order No for a container never yet renewed
 * through this app. PO has no equivalent start date tracked anywhere in
 * this system — the Tracker page's frontend instead treats the
 * Agreement's OWN valid-till date as the PO's implicit start (explicit
 * request/example 2026-10-16: a PO commonly picks up coverage right where
 * the agreement renewal left off), so PO still gets a real range when an
 * Agreement date exists, a single tick otherwise.
 */
export async function getPoAgreementTrackerData() {
  const [{ data }, agrStartMap, historyByContainer] = await Promise.all([
    getExpiryDataByFilter('pending', null),
    _agreementStartDateMap(),
    getPoAgreementHistoryByContainer()
  ]);
  return {
    containers: data.map((item) => {
      // Explicit pasted spec 2026-10-16: "if I renew again in May with a
      // start date of April, automatically mark April green as well" — the
      // tracker must reflect a renewal the moment it's SUBMITTED (Save or
      // Submit on the Documents form), not wait for Pushpa's Approve, which
      // is what the real "Agreement Valid Upto" column (H, item.agreementDate)
      // is gated on. The one case this must NOT apply: a submission Pushpa
      // already sent back (Approval Status 'Rejected') — that proposed
      // period was explicitly rejected, so showing it as if it already
      // covers those months would be wrong; falls back to the last
      // genuinely-approved date (H) instead, same as before this fix.
      const rejected = String(item.approvalStatus || '').trim().toLowerCase() === 'rejected';
      const trustStaged = !rejected && !!item.renewedDate;
      const agreementStartDate = trustStaged ? item.renewedDate : (agrStartMap[safeStr(item.row[1]).trim()] || null);
      const agreementDate = (trustStaged && item.stagedValidTill) ? item.stagedValidTill : (item.agreementDate || null);
      return {
        container: safeStr(item.row[0]),
        clientName: safeStr(item.row[2]),
        // Explicit request 2026-11-05 ("add the product code and location",
        // then "product code remove size and type" — Product Code is blank
        // on every live row, swapped for Size/Type instead).
        location: item.location || '',
        size: item.size || '',
        type: item.type || '',
        deployedDate: item.deployedDate || null,
        agreementStartDate,
        agreementDate,
        poDate: item.poDate || null,
        // Click-through detail (explicit request 2026-10-16) — the actual
        // Agreement/PO file links + PO No/Billing Cycle, and whether this
        // container is in 'documents pending' (the only stage its Update
        // Agreement form in Renew & Document can actually save to).
        agreementUrl: item.agreementUrl || '',
        poPdfUrl: item.poPdfUrl || '',
        poNo: item.poNo || '',
        billingCycle: item.billingCycle || '',
        status: item.actionStatus || '',
        // Month-Wise Renew Tracking table (explicit spec 2026-10-16) —
        // "Actual Renewal Entry Date" and "Remarks" columns.
        renewalSubmittedDate: item.renewalSubmittedDate || '',
        remarks: item.renewalRemarks || '',
        // Transparency note (explicit request pattern this session: be
        // upfront about data nuances) — true only while the container is
        // actually still sitting in 'Documents Pending' (awaiting Pushpa's
        // Approve/Send Back) AND these dates came from that submission —
        // NOT just because trustStaged happened to be true (which is also
        // true for any long-since-approved container, where AA/AB already
        // equal H/X anyway and there's nothing provisional left to flag).
        provisional: trustStaged && String(item.actionStatus || '').trim().toLowerCase() === 'documents pending',
        // Backfilled historical PO/Agreement periods (poAgreementHistory
        // .service.js) — every period BEFORE the current one, which this
        // function's own agreementDate/poDate fields above have no way to
        // represent at all. Split by type here so the frontend's coverage
        // computation can iterate PO periods and Agreement periods
        // separately, same split the "Agreement wise"/"PO wise" toggle
        // already uses for the current-period fields.
        poHistory: (historyByContainer.get(safeStr(item.row[0]).trim().toUpperCase()) || []).filter((h) => h.type === 'PO'),
        agreementHistory: (historyByContainer.get(safeStr(item.row[0]).trim().toUpperCase()) || []).filter((h) => h.type === 'Agreement')
      };
    })
  };
}
