/**
 * MONTHLY REPORT — one sidebar page, four tabs (request 2026-12-31):
 *   1. Deployed Summary   — month-wise opening / addition / deletion / closing
 *   2. Renewal / Expiry   — Contract Renewal/Expiry Report, as on the 30th
 *   3. Off-Lease          — month-wise intimation, approval, gate-in, ... payment
 *   4. Agreement Status   — renewal submissions and where each agreement stands
 *
 * Everything is read from the Mongo mirrors the rest of the app already uses
 * (no live Sheets call), and no rate / amount / PO value is returned.
 *
 * Month keys are "YYYY-MM". A month is judged by calendar dates in the server's
 * local time, the same rule getDeployedSummaryData uses.
 */
import { safeStr, parseDate } from '../utils/format.js';
import { _deployedRawValues } from './expiry.service.js';
import { getSheetDataFromMongo } from './mongoSheetData.service.js';
import { SHEETS } from '../config/sheets.config.js';
import { getDeployedSummaryData } from './dashboard.service.js';
import { getSalePersonResolver } from './salesCrmLeads.service.js';
import { salePersonScopeFor, matchesSalePersonScope } from './salePersonAccess.service.js';
import { OL_STAGE_INFO, OL_STAGE5_SD_REFUND_AMOUNT_COL, _offLeaseAccessGate } from './offlease.service.js';
import { getGateFormIndexSync, pickGateFormForClient, isGatedIn } from './stage3Form.service.js';

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad2 = (n) => String(n).padStart(2, '0');

export const monthKeyOfDate = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
export const monthLabelOfKey = (key) => {
  const [y, m] = String(key).split('-').map(Number);
  return `${MONTH_NAMES[(m || 1) - 1]} ${y}`;
};

/** The last `count` months ending with the current one, newest first. */
export function recentMonths(count = 12, now = new Date()) {
  const out = [];
  for (let i = 0; i < count; i++) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    out.push({ key: monthKeyOfDate(d), label: monthLabelOfKey(monthKeyOfDate(d)) });
  }
  return out;
}

/** [start, nextStart) of a month key; null for a malformed key. */
export function monthRange(key) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(key || ''));
  if (!m) return null;
  const y = Number(m[1]); const mo = Number(m[2]) - 1;
  if (mo < 0 || mo > 11) return null;
  return { start: new Date(y, mo, 1), end: new Date(y, mo + 1, 1), lastDay: new Date(y, mo + 1, 0) };
}

const inRange = (d, r) => !!d && d >= r.start && d < r.end;
const dmy = (d) => (d ? `${pad2(d.getDate())}-${pad2(d.getMonth() + 1)}-${d.getFullYear()}` : '');

const hdrIndex = (headers, ...names) => {
  for (let i = 0; i < headers.length; i++) {
    const h = safeStr(headers[i]).trim().toLowerCase();
    if (names.some((n) => h === n)) return i;
  }
  return -1;
};

/* ------------------------------------------------------------------ */
/* Deployed rows shared by tabs 2 and 4                                */
/* ------------------------------------------------------------------ */
async function readDeployed(user) {
  const { values } = await _deployedRawValues();
  if (!values || values.length < 2) return [];
  const headers = values[0];
  const col = {
    container: 0, customer: 1, size: 2, type: 3, location: 4, deployed: 6, validUpto: 7, salePerson: 9,
    poValidity: 12, action: 22, renewedDate: 26, validTill: 27,
    submitted: 39, approval: 40, approvalRemarks: 41, approvalDate: 42, approver: 43,
    draftCycle: 46, draftValidity: 47, submittedBy: 48
  };
  // The column positions above are the sheet's fixed layout; guard against a
  // header drift instead of silently reporting the wrong column.
  const checks = [[7, 'agreement valid upto'], [40, 'approval status'], [39, 'renewal submitted date']];
  for (const [i, want] of checks) {
    if (safeStr(headers[i]).trim().toLowerCase() !== want) {
      console.error(`[MONTHLY-REPORT] Deployed column ${i} is "${safeStr(headers[i])}", expected "${want}"`);
    }
  }

  const scope = await salePersonScopeFor(user);
  const resolve = await getSalePersonResolver();
  const out = [];
  for (let r = 1; r < values.length; r++) {
    const row = values[r];
    if (!safeStr(row[col.container]).trim()) continue;
    const sheetSale = safeStr(row[col.salePerson]);
    const salePerson = resolve(row[col.customer]) || sheetSale;
    if (scope && !matchesSalePersonScope(salePerson, scope)) continue;
    out.push({
      container: safeStr(row[col.container]).trim(),
      customer: safeStr(row[col.customer]).trim(),
      size: safeStr(row[col.size]).trim(),
      type: safeStr(row[col.type]).trim(),
      location: safeStr(row[col.location]).trim(),
      salePerson,
      deployed: parseDate(row[col.deployed]),
      validUpto: parseDate(row[col.validUpto]),
      poValidity: parseDate(row[col.poValidity]),
      offLeased: safeStr(row[col.action]).trim().toLowerCase() === 'off-lease',
      actionTs: parseDate(row[21]),
      renewedDate: parseDate(row[col.renewedDate]),
      submitted: parseDate(row[col.submitted]),
      approval: safeStr(row[col.approval]).trim(),
      approvalDate: parseDate(row[col.approvalDate]),
      approver: safeStr(row[col.approver]).trim(),
      draftCycle: safeStr(row[col.draftCycle]).trim(),
      draftValidity: parseDate(row[col.draftValidity]), // Draft PO Validity (col 47)
      stageValidTill: parseDate(row[27]),               // staged agreement Valid Till
      stageAgreement: !!(safeStr(row[26]).trim() || safeStr(row[27]).trim() || safeStr(row[28]).trim()),
      stagePo: !!(safeStr(row[44]).trim() || safeStr(row[45]).trim() || safeStr(row[47]).trim()),
      submittedBy: safeStr(row[col.submittedBy]).trim()
    });
  }
  return out;
}

const approvalBucket = (s) => {
  const v = safeStr(s).trim().toLowerCase();
  if (!v) return '';
  if (v === 'approved') return 'approved';
  if (v === 'sent back' || v === 'rejected') return 'sentBack';
  return 'pending';
};

/* ------------------------------------------------------------------ */
/* Tab 1 — Deployed Summary, month wise                                */
/* ------------------------------------------------------------------ */
export async function buildDeployedTab() {
  const d = await getDeployedSummaryData();
  const types = d.types || [];
  /* Closing here is Opening + Net ONLY (request 2027-01-01: the off-leased
     "final billing due this month" containers are shown for information but
     must not be counted in the total). The shared Deployed Summary page keeps
     its own Closing, which does add them — this page deliberately differs. */
  const rows = (d.rows || []).map((r) => {
    const closing = { total: (r.opening?.total || 0) + (r.net?.total || 0) };
    for (const t of types) closing[t] = (r.opening?.[t] || 0) + (r.net?.[t] || 0);
    return {
      month: r.month,
      opening: r.opening, addition: r.addition, deletion: r.deletion,
      net: r.net, finalBilling: r.finalBilling, closing
    };
  });
  return { types, rows };
}

/* ------------------------------------------------------------------ */
/* Tab — Transportation: every Delivery Order created in the month      */
/* ------------------------------------------------------------------ */
const findCol = (headers, test) => headers.findIndex((h) => test(safeStr(h).trim().toLowerCase()));
/** The DO number as digits only ("1003239"); blank when the cell holds no real number. */
const doKey = (v) => (String(v == null ? '' : v).match(/\d{6,}/) || [''])[0];
const cityOf = (v) => safeStr(v).replace(/[.,\s]+$/, '').trim();

/**
 * Delivery Orders created in a month, one row per container, in the layout of
 * the Crystal app's Transportation Billing Report (request 2027-01-01): DO no,
 * DO date, quotation, client, transporter, movement, route, container, size /
 * type, vehicle, LR no. Money columns (freight, billed, outstanding) are
 * deliberately NOT here, and neither is the invoice no — that lives only in the
 * Crystal app, no sheet the LMS reads carries it. Built from STAGE-8 (the DO),
 * STAGE-9 (transporter, vehicle, LR — joined on the DO number) and STAGE-10
 * (site delivery, same join).
 */
export async function buildTransportTab(monthKey) {
  const range = monthRange(monthKey);
  if (!range) return { movements: [], rows: [] };
  const [s8, s9, s10] = await Promise.all([
    getSheetDataFromMongo(SHEETS.FMS_STAGE8), getSheetDataFromMongo(SHEETS.FMS_STAGE9), getSheetDataFromMongo(SHEETS.FMS_STAGE10)
  ]);

  const h8 = s8.headers;
  const c8 = {
    quot: findCol(h8, (h) => h === 'quotation number'), order: findCol(h8, (h) => h === 'order received number'),
    ts: findCol(h8, (h) => h === 'timestamp'), doNo: findCol(h8, (h) => h === 'delivery order number'),
    booking: findCol(h8, (h) => h.startsWith('booking order number')), yard: findCol(h8, (h) => h === 'pickup yard'),
    truck: findCol(h8, (h) => h === 'truck number'), move: findCol(h8, (h) => h === 'movement type'),
    client: findCol(h8, (h) => h === 'client name'), city: findCol(h8, (h) => h === 'delivery city'),
    cont: findCol(h8, (h) => h === 'container no'), size: findCol(h8, (h) => h === 'size type')
  };
  const h9 = s9.headers;
  const c9 = {
    doNo: findCol(h9, (h) => h === 'do number'), transporter: findCol(h9, (h) => h === 'transporter name'),
    vehicle: findCol(h9, (h) => h === 'vehicle no'), lr: findCol(h9, (h) => h === 'lr no'),
    from: findCol(h9, (h) => h === 'loading city'), to: findCol(h9, (h) => h === 'destination city'),
    cont: findCol(h9, (h) => h === 'container number'), placedBy: findCol(h9, (h) => h === 'vehicle placed by')
  };
  const c10 = { doNo: findCol(s10.headers, (h) => h.startsWith('do number')) };
  if (c8.doNo < 0 || c8.ts < 0) return { movements: [], rows: [] };

  const cell = (row, i) => (i < 0 ? '' : safeStr(row[i]).trim());
  const contKey = (v) => safeStr(v).toUpperCase().replace(/[^A-Z0-9]/g, '');

  const by9 = new Map();
  for (const r of s9.rows) { const k = doKey(r[c9.doNo]); if (k) { if (!by9.has(k)) by9.set(k, []); by9.get(k).push(r); } }
  const delivered = new Set();
  for (const r of s10.rows) { const k = doKey(r[c10.doNo]); if (k) delivered.add(k); }

  const seen = new Set();
  const rows = [];
  for (const r of s8.rows) {
    const doNo = doKey(r[c8.doNo]) || doKey(r[c8.booking]);
    const when = parseDate(r[c8.ts]);
    if (!doNo || !inRange(when, range)) continue;
    const container = cell(r, c8.cont);
    const dedupe = `${doNo}|${contKey(container)}`;
    if (seen.has(dedupe)) continue;      // the DO email can be re-sent: one row per DO + container
    seen.add(dedupe);

    const cands = by9.get(doNo) || [];
    const m9 = cands.find((x) => contKey(x[c9.cont]).includes(contKey(container)) && contKey(container)) || cands[0] || null;
    const from = m9 ? cityOf(m9[c9.from]) : cityOf(cell(r, c8.yard));
    const to = m9 ? cityOf(m9[c9.to]) : cityOf(cell(r, c8.city));
    const isDelivered = delivered.has(doNo);
    rows.push({
      doNo, doDate: dmy(when), month: monthLabelOfKey(monthKey), quotNo: cell(r, c8.quot), orderNo: cell(r, c8.order),
      client: cell(r, c8.client),
      /* No transporter named but the client placed the vehicle: "Client's own vehicle". */
      transporter: m9 ? (cell(m9, c9.transporter) || (/^client/i.test(cell(m9, c9.placedBy)) ? "Client's own vehicle" : '')) : '',
      movement: cell(r, c8.move) || 'Other',
      route: from && to ? `${from} → ${to}` : (from || to), container, sizeType: cell(r, c8.size),
      vehicle: (m9 ? cell(m9, c9.vehicle) : '') || cell(r, c8.truck), lrNo: m9 ? cell(m9, c9.lr) : '',
      status: isDelivered ? 'Delivered' : m9 ? 'Vehicle placed' : 'DO created',
      _t: when.getTime()
    });
  }
  rows.sort((a, b) => b._t - a._t);
  const movements = [...new Set(rows.map((x) => x.movement))].sort();
  return { movements, rows: rows.map(({ _t, ...rest }) => rest) };
}

/* ------------------------------------------------------------------ */
/* Tab 2 — Contract Renewal / Expiry, as on the 30th                   */
/* ------------------------------------------------------------------ */
export function buildRenewalTab(deployed, monthKey, now = new Date()) {
  const range = monthRange(monthKey);
  if (!range) return { summary: null, rows: [] };
  const live = deployed.filter((c) => !c.offLeased);

  const expiring = live.filter((c) => inRange(c.validUpto, range));
  const renewedInMonth = deployed.filter((c) => approvalBucket(c.approval) === 'approved' && inRange(c.approvalDate, range));
  const overdueBefore = live.filter((c) => c.validUpto && c.validUpto < range.start);

  const statusOf = (c) => {
    const b = approvalBucket(c.approval);
    if (b === 'approved') return 'Renewed';
    if (b === 'pending') return 'Renewal pending approval';
    if (b === 'sentBack') return 'Sent back';
    return 'Not started';
  };

  const asOf = range.lastDay;
  const rows = expiring
    .map((c) => ({
      container: c.container, customer: c.customer, type: c.type, size: c.size, location: c.location,
      salePerson: c.salePerson,
      validUpto: dmy(c.validUpto), poValidity: dmy(c.poValidity),
      daysLeft: Math.round((c.validUpto - asOf) / 86400000),
      status: statusOf(c), submitted: dmy(c.submitted), approver: c.approver
    }))
    .sort((a, b) => a.validUpto.split('-').reverse().join('').localeCompare(b.validUpto.split('-').reverse().join('')));

  const count = (list, st) => list.filter((c) => statusOf(c) === st).length;
  return {
    asOn: dmy(asOf),
    summary: {
      expiring: expiring.length,
      notStarted: count(expiring, 'Not started'),
      pending: count(expiring, 'Renewal pending approval'),
      sentBack: count(expiring, 'Sent back'),
      renewed: count(expiring, 'Renewed'),
      renewedInMonth: renewedInMonth.length,
      overdueEarlier: overdueBefore.length
    },
    rows
  };
}

/* The append-only Renewal Log (one row per APPROVED renewal) says what each
   approval renewed: an Agreement File and/or a PO No / PO File. Staging cells
   on the Deployed row are cleared on approval, so approved renewals are read
   from here; pending ones from their staging cells. */
async function readRenewalLog() {
  try {
    const { rows } = await getSheetDataFromMongo(SHEETS.RENEWAL_LOG);
    const map = new Map();
    for (const r of rows) {
      const ts = parseDate(r[0]);
      if (!ts) continue;
      const entry = {
        ts, agr: !!safeStr(r[5]).trim(), po: !!(safeStr(r[3]).trim() || safeStr(r[4]).trim()),
        validTill: parseDate(r[6]), poValid: parseDate(r[12])
      };
      for (const tok of safeStr(r[1]).split(',')) {
        const k = tok.replace(/[^a-z0-9]/gi, '').toUpperCase();
        if (!k) continue;
        if (!map.has(k)) map.set(k, []);
        map.get(k).push(entry);
      }
    }
    return map;
  } catch (e) {
    console.error('[MONTHLY-REPORT] renewal log unreadable:', e?.message || e);
    return new Map();
  }
}

/** What one submitted renewal covers: { agreement, po, agreementValidUpto, poValidity }. */
export function classifyRenewal(c, logMap) {
  let agreement = !!c.stageAgreement; let po = !!c.stagePo;
  let agreementValidUpto = c.stageValidTill || null; let poValidity = c.draftValidity || null;
  if (approvalBucket(c.approval) === 'approved' && logMap) {
    const since = c.submitted ? c.submitted.getTime() - 86400000 : 0;
    const logs = safeStr(c.container).split(',').flatMap((t) => logMap.get(t.replace(/[^a-z0-9]/gi, '').toUpperCase()) || [])
      .filter((l) => l.ts.getTime() >= since);
    if (logs.length) {
      agreement = logs.some((l) => l.agr); po = logs.some((l) => l.po);
      const latest = [...logs].sort((a, b) => b.ts - a.ts);
      agreementValidUpto = latest.find((l) => l.validTill)?.validTill || agreementValidUpto;
      poValidity = latest.find((l) => l.poValid)?.poValid || poValidity;
    }
  }
  return { agreement, po, agreementValidUpto, poValidity };
}

/* ------------------------------------------------------------------ */
/* Tab 4 — Agreement and PO Renewal                                            */
/* ------------------------------------------------------------------ */
export function buildAgreementTab(deployed, monthKey, now = new Date(), logMap = null) {
  const range = monthRange(monthKey);
  if (!range) return { snapshot: null, trend: [], rows: [] };
  const live = deployed.filter((c) => !c.offLeased);

  // Where every deployed agreement stands today.
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const in30 = new Date(today.getTime() + 30 * 86400000);
  const snapshot = {
    deployed: live.length,
    valid: live.filter((c) => c.validUpto && c.validUpto >= in30).length,
    expiring30: live.filter((c) => c.validUpto && c.validUpto >= today && c.validUpto < in30).length,
    expired: live.filter((c) => c.validUpto && c.validUpto < today).length,
    noDate: live.filter((c) => !c.validUpto).length
  };

  // Renewal submissions by the month they were submitted, last 12 months.
  const trend = recentMonths(12).map((m) => {
    const r = monthRange(m.key);
    const sub = deployed.filter((c) => inRange(c.submitted, r));
    return {
      month: m.label,
      submitted: sub.length,
      approved: sub.filter((c) => approvalBucket(c.approval) === 'approved').length,
      pending: sub.filter((c) => approvalBucket(c.approval) === 'pending').length,
      sentBack: sub.filter((c) => approvalBucket(c.approval) === 'sentBack').length
    };
  });

  const label = { approved: 'Approved', pending: 'Pending approval', sentBack: 'Sent back' };
  const rows = deployed
    .filter((c) => inRange(c.submitted, range))
    .map((c) => {
      const k = classifyRenewal(c, logMap);
      return {
        container: c.container, customer: c.customer, salePerson: c.salePerson,
        submitted: dmy(c.submitted), submittedBy: c.submittedBy,
        hasAgreement: k.agreement, hasPo: k.po,
        renews: k.agreement && k.po ? 'Agreement + PO' : k.agreement ? 'Agreement' : k.po ? 'PO' : '',
        status: label[approvalBucket(c.approval)] || 'Pending approval',
        approvalDate: dmy(c.approvalDate), approver: c.approver,
        agreementValidUpto: dmy(k.agreementValidUpto), poValidity: dmy(k.poValidity), billingCycle: c.draftCycle
      };
    });
  return { snapshot, trend, rows };
}

/* ------------------------------------------------------------------ */
/* Tab 3 — Off-Lease, month wise                                       */
/* ------------------------------------------------------------------ */
const OL_MILESTONES = [
  ['intimated', 'Intimated'],
  ['approved', 'Approved'],
  ['gateIn', 'Gate-In done'],
  ['inspection', 'Inspection done'],
  ['billing', 'Final Billing done'],
  ['sdRefund', 'SD Refund done'],
  ['paymentDone', 'Payment done']
];

/** Timestamp cell of a stage whose status column is filled: [statusCol-2]. */
const stageStamp = (row, n) => {
  const info = OL_STAGE_INFO[n];
  if (!info || !safeStr(row[info.statusCol]).trim()) return null;
  return parseDate(row[info.statusCol - 2]);
};

export function olMilestones(row, headers, gateIndex) {
  const approvalTsCol = hdrIndex(headers, 'intimation approval timestamp', 'intimation appt timestamp');
  const approvalStatusCol = hdrIndex(headers, 'intimation approval status', 'intimation appt status');
  const approvedOk = approvalStatusCol >= 0 && safeStr(row[approvalStatusCol]).trim().toLowerCase() === 'approved';

  const deployedMs = (() => { const d = parseDate(row[7]); return d ? d.getTime() : null; })();
  let gate = null;
  if (gateIndex) {
    const key = safeStr(row[0]).replace(/[^a-z0-9]/gi, '').toUpperCase();
    const gf = pickGateFormForClient(gateIndex.get(key) || [], row[5], deployedMs);
    if (isGatedIn(gf)) gate = parseDate(gf.timestamp) || parseDate(gf.date);
  }

  return {
    intimated: parseDate(row[10]) || stageStamp(row, 1),
    approved: approvedOk && approvalTsCol >= 0 ? parseDate(row[approvalTsCol]) : null,
    gateIn: gate,
    inspection: stageStamp(row, 3),
    billing: stageStamp(row, 5),
    sdRefund: stageStamp(row, 11),
    // Stage 12 (Payment Done) is not filled on any record yet; the UTR submission
    // (Stage 7, Payment Status) is the real payment moment, so it counts too.
    paymentDone: stageStamp(row, 12) || stageStamp(row, 8)
  };
}

const containerKey = (v) => safeStr(v).replace(/[^a-z0-9]/gi, '').toUpperCase();
const digits = (v) => safeStr(v).replace(/\D/g, '');
const clientKey = (v) => safeStr(v).toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Off-Lease tab (request 2026-12-31: "sirf yeh 18 container ka hi chhaiye"):
 * the report is about the containers actually marked OFF-LEASED in the month —
 * the same set as the Deployed Summary's Deletion figure — and, for those
 * containers only, how far each has got: intimation, approval, gate-in,
 * inspection, final billing, SD refund, payment. A step count is how many of
 * that month's off-leased containers have the step done (whenever it was done).
 *
 * Each off-leased Deployed row is matched to its Off-Lease Tracking record by
 * container, then by the Deployed Date (a container can be off-leased more than
 * once), then by client. A container with no tracking record shows blank steps.
 */
export async function buildOffLeaseTab(user, monthKey, deployed) {
  const empty = { milestones: OL_MILESTONES.map(([key, label]) => ({ key, label })), trend: [], cohort: [], lists: {}, rows: [] };
  const range = monthRange(monthKey);
  if (!range) return empty;
  const { headers, rows } = await getSheetDataFromMongo(SHEETS.OFF_LEASE_TRACKING);
  const gate = await _offLeaseAccessGate(user);
  const gateIndex = getGateFormIndexSync();

  const byContainer = new Map();
  for (const row of rows) {
    const key = containerKey(row[0]);
    if (!key) continue;
    if (gate && !gate(safeStr(row[5]))) continue;
    if (!byContainer.has(key)) byContainer.set(key, []);
    byContainer.get(key).push({ row, m: olMilestones(row, headers, gateIndex) });
  }

  const matchRecord = (c) => {
    const cands = safeStr(c.container).split(',').flatMap((t) => byContainer.get(containerKey(t)) || []);
    if (!cands.length) return null;
    const dd = digits(c.deployed ? dmy(c.deployed) : '');
    return cands.find((x) => dd && digits(x.row[7]) === dd)
      || cands.find((x) => clientKey(x.row[5]) === clientKey(c.customer))
      || (cands.length === 1 ? cands[0] : cands[cands.length - 1]);
  };

  const recordOf = (c, rec) => {
    const m = rec?.m || {};
    return {
      container: c.container, client: c.customer, size: c.size, type: c.type, location: c.location,
      leaseId: rec ? safeStr(rec.row[1]).trim() : '',
      offLeaseDate: dmy(c.actionTs),
      // SD Refund Amount to Pay (Stage 5) — a real zero is shown as 0, an unfilled cell stays blank.
      amountToPay: (() => { const v = rec?.row?.[OL_STAGE5_SD_REFUND_AMOUNT_COL]; return v === undefined || v === null || safeStr(v).trim() === '' ? '' : safeStr(v).trim(); })(),
      ...Object.fromEntries(OL_MILESTONES.map(([k]) => [k, dmy(m[k])]))
    };
  };

  const cohortFor = (r) => deployed
    .filter((c) => c.offLeased && inRange(c.actionTs, r))
    .map((c) => recordOf(c, matchRecord(c)))
    .sort((p, q) => p.container.localeCompare(q.container));

  /* CARRIED FORWARD: containers off-leased in an EARLIER month whose steps are
     only now happening — the ones that got gated in, inspected or final-billed
     (or intimated) during this month. Listed apart from this month's own. */
  const CARRY_STEPS = ['intimated', 'gateIn', 'inspection', 'billing'];
  const carriedFor = (r) => deployed
    .filter((c) => c.offLeased && c.actionTs && c.actionTs < r.start)
    .map((c) => ({ c, rec: matchRecord(c) }))
    .filter(({ rec }) => rec && CARRY_STEPS.some((k) => inRange(rec.m[k], r)))
    .map(({ c, rec }) => ({ ...recordOf(c, rec), _inMonth: Object.fromEntries(CARRY_STEPS.map((k) => [k, inRange(rec.m[k], r)])) }))
    .sort((p, q) => p.container.localeCompare(q.container));

  const trend = recentMonths(12).map((mo) => {
    const cohort = cohortFor(monthRange(mo.key));
    const out = { month: mo.label, offLeased: cohort.length };
    for (const [k] of OL_MILESTONES) out[k] = cohort.filter((x) => x[k]).length;
    return out;
  });

  const cohort = cohortFor(range);
  const carried = carriedFor(range);
  const thisMonth = { offLeased: cohort };
  for (const [k] of OL_MILESTONES) thisMonth[k] = cohort.filter((x) => x[k]);
  // Carried forward: the step counts only those done IN this month.
  const carriedLists = { offLeased: carried };
  for (const k of CARRY_STEPS) carriedLists[k] = carried.filter((x) => x._inMonth[k]);
  const strip = (list) => list.map(({ _inMonth, ...rest }) => rest); // eslint-disable-line no-unused-vars
  const lists = {
    thisMonth: Object.fromEntries(Object.entries(thisMonth).map(([k, v]) => [k, v])),
    carried: Object.fromEntries(Object.entries(carriedLists).map(([k, v]) => [k, strip(v)]))
  };

  return { milestones: empty.milestones, trend, cohort, lists, rows: cohort };
}

/* ------------------------------------------------------------------ */
export async function getMonthlyReport(user, monthKey) {
  const months = recentMonths(12);
  const key = monthRange(monthKey) ? monthKey : months[0].key;
  const [deployedTab, deployed, transport] = await Promise.all([buildDeployedTab(), readDeployed(user), buildTransportTab(key).catch(() => ({ movements: [], rows: [] }))]);
  const offLease = await buildOffLeaseTab(user, key, deployed);
  return {
    month: key, monthLabel: monthLabelOfKey(key), months,
    deployed: deployedTab,
    renewal: buildRenewalTab(deployed, key),
    offLease,
    transport,
    agreement: buildAgreementTab(deployed, key, new Date(), await readRenewalLog())
  };
}

/* ------------------------------------------------------------------ */
/* Deployed tab — container list behind one card (Opening / Addition ...) */
/* ------------------------------------------------------------------ */
const DEPLOYED_CATEGORIES = new Set(['opening', 'addition', 'deletion', 'net', 'finalBilling', 'closing']);

/** Containers behind one Deployed Summary figure for one month. Rate is
 *  NEVER returned from here, for anyone (request 2026-12-31: "rate kisi ko
 *  bhi nahi dikhna chahiye"): the detail builder is called with no user, so
 *  it blanks Rate, and the field is dropped from every row as well. */
export async function getDeployedMonthDetail(monthKey, category) {
  if (!monthRange(monthKey)) return { month: '', category, containers: [] };
  if (!DEPLOYED_CATEGORIES.has(category)) return { month: monthLabelOfKey(monthKey), category, containers: [] };
  const label = monthLabelOfKey(monthKey);
  const { getDeployedDetailData } = await import('./dashboard.service.js');
  const d = await getDeployedDetailData(label, category, '', '', null);
  /* Closing = Opening + Net only, so drop the off-leased containers the shared
     detail adds on top for final billing (they stay visible under the Final
     Billing card). Ones the closing window already held on their own are part
     of the count, so they stay, without the red "final billing" tint. */
  const src = category === 'closing'
    ? (d.containers || []).filter((c) => !c.finalBillingDue || c.countedInClosingAlready)
        .map((c) => (c.finalBillingDue ? { ...c, finalBillingDue: false } : c))
    : (d.containers || []);
  const containers = src.map((c) => {
    const { rate, ...rest } = c; // eslint-disable-line no-unused-vars
    return rest;
  });
  return { month: label, category, containers };
}
