/**
 * Shared, render-free shape of a container-lookup result — the single source
 * of truth for *which* fields the lookup shows and in what order. Both the
 * on-screen card (LookupResult.jsx) and the Excel/PDF download
 * (lookupExport.js) read from here, so a field added in one place can't
 * silently go missing from the other.
 *
 * `rate` is deliberately absent, matching the system-wide convention that
 * pricing is hidden from every grid/detail view (utils/isRateOrAmountHeader.js)
 * — the API response includes it, and it stays out of the download too.
 */

import { formatActionTimestamp } from '../../utils/formatDateTime.js';
import { isRateOrAmountHeader } from '../../utils/isRateOrAmountHeader.js';

export const APPROVAL_LABEL = { approved: 'Approved', rejected: 'Rejected' };

/** Raw sheet cell -> plain text. The screen renders bare URLs as a 📎 link
 *  (CellValue.jsx); a downloaded file has nowhere to click, so it keeps the
 *  full URL instead. */
export function cellText(v) {
  return v == null ? '' : String(v);
}

/** Identity fields, in display order — [label, value] pairs. */
export function buildIdentityRows(result) {
  const {
    orderNos, leaseId, clientCode, clientName, size, type, location,
    deployedDate, validUpto, inOffLease, approvalStatus, approvalDate, approvalUser
  } = result;

  const rows = [
    ['Order No', orderNos],
    ['Lease ID', leaseId],
    ['Client Code', clientCode],
    ['Client Name', clientName],
    ['Size', size],
    ['Type', type],
    ['Location', location],
    ['Deployed Date', deployedDate],
    ['Valid Upto', validUpto]
  ];

  if (inOffLease && approvalStatus) {
    rows.push(['Approval Status', APPROVAL_LABEL[String(approvalStatus).toLowerCase()] || approvalStatus]);
    if (approvalDate) rows.push(['Approved / Rejected On', formatActionTimestamp(approvalDate)]);
    if (approvalUser) rows.push(['Approved By', approvalUser]);
  }

  return rows;
}

/**
 * The 8 stage cards plus the Intimation Approval gate, flattened to table
 * rows. Mirrors the board's ordering exactly: the gate sits between Stage 1
 * and Stage 2, and statuses stay the same Completed/Pending wording the cards
 * show (which stage is "current" is carried by result.currentStage, the same
 * way the header pill carries it on screen).
 */
/** Builds one TAT row shape from a offLeaseTatTracking.service.js stage
 *  object (tatV2) — null-safe, used below for both the gate/7-stage rows and
 *  the 6A/6B/6C rows appended after SD Refunds. */
function tatCell(t) {
  if (!t) return null;
  return { entryAt: t.entryAt, plannedAt: t.plannedAt, delayLabel: t.delayLabel, status: t.status, backdated: t.backdated, budgetLabel: t.budgetLabel };
}

export function buildProgressRows(result) {
  const { stages = [], approvalStatus, approvalDate, approvalUser } = result;
  const approvalLower = String(approvalStatus || '').trim().toLowerCase();
  const decided = approvalLower && approvalLower !== 'pending';

  const gateRow = {
    stage: 'Gate',
    name: 'Intimation Approval',
    status: APPROVAL_LABEL[approvalLower] || 'Pending',
    on: decided ? formatActionTimestamp(approvalDate) : '',
    by: decided ? cellText(approvalUser) : '',
    sla: result.approvalSla || null,
    tat: tatCell(result.gateTatV2)
  };

  /* Stage 6 (SD Refunds, internal 11) is where its own 6A/6B/6C
     HOD/Accounts/CEO approval rows get appended — explicit request
     2026-11-04 ("pls add the kab stage mai aaya kab form filled kiya kitna
     dely hua aur kitna jaldi yah table pe show hoga"): the stage rail
     already shows 6A/6B/6C dots, but this table never had rows for them at
     all. refundTatV2 comes from the SAME container+lease-scoped refund
     match the TAT Tracking page uses (see offlease.controller.js's
     getContainerDetail) — never undefined when result.stages itself loaded
     successfully, so a bare `|| {}` is enough rather than needing its own
     loading state. */
  const refundTat = result.refundTatV2 || {};
  const sixAbcRows = [
    { key: '6A', label: 'HOD Approval' },
    { key: '6B', label: 'Accounts Approval' },
    { key: '6C', label: 'CEO Approval' }
  ].map(({ key, label }) => {
    const t = refundTat[key];
    return {
      stage: key,
      name: label,
      status: t?.status || 'Pending',
      on: t?.actualAt ? formatActionTimestamp(t.actualAt) : '',
      by: t?.by || '',
      sla: null,
      tat: tatCell(t)
    };
  });

  return stages.flatMap((s, i) => {
    const row = {
      stage: s.displayStage ? `Stage ${s.displayStage}` : 'Retired',
      name: cellText(s.label),
      status: s.skipped ? 'Skipped' : s.done ? 'Completed' : 'Pending',
      on: s.done ? formatActionTimestamp(s.timestamp) : '',
      by: s.done ? cellText(s.user) : '',
      sla: s.sla || null,
      tat: tatCell(s.tatV2)
    };
    const rows = i === 0 ? [row, gateRow] : [row];
    // SD Refunds is internal stage 11 — the one place 6A/6B/6C belong, right after it.
    if (s.stage === 11) rows.push(...sixAbcRows);
    return rows;
  });
}

/**
 * Stage 9 movements for this container, newest first, exactly as the movement
 * sheet holds them. Null when the container has never been moved, so the
 * section is omitted rather than printing an empty table.
 */
export const MOVEMENT_HEAD = ['Movement Type', 'Movement Date', 'Location', 'Lease ID', 'Remarks', 'Entered By'];

export function buildMovements(result) {
  const list = result.movements || [];
  if (!list.length) return null;
  return {
    count: list.length,
    rows: list.map((m) => [
      cellText(m.movementType) || '—',
      cellText(m.movementDate) || '—',
      cellText(m.location) || '—',
      cellText(m.leaseId) || '—',
      cellText(m.remarks) || '—',
      cellText(m.enteredBy) || '—'
    ])
  };
}

/**
 * THE single-screen history: every off-lease event for this container in one
 * ordered list — Stage 1, the Approval gate, the remaining pipeline stages,
 * then each Stage 9 movement.
 *
 * Stages 1-8 are states (a stage is Completed or Pending, once), whereas
 * Stage 9 is a journal (a container can be moved any number of times), so the
 * movements are appended as one row each rather than folded into a single
 * "Stage 9" row. They sit at the end because they are not gated by the
 * pipeline and can happen at any point in it — their own date column carries
 * when each actually occurred.
 */
/* 'SLA' replaced with 'Entered Stage'/'Delay or Early' 2026-11-04 (explicit
   request: "pls add the kab stage mai aaya kab form filled kiya kitna dely
   hua aur kitna jaldi yah table pe show hoga" — "when it entered the stage,
   when the form was filled [= Date, already here], how much delay, and how
   much early, show it on this table") — the old SLA column's budgets
   (offleaseSla.service.js's flat, mostly-1h numbers) produced nonsense like
   "106d 19h of 2d · 104d 19h late"; these read from the same new TAT
   engine the dedicated TAT Tracking page uses (see
   offLeaseTatTracking.service.js, wired in via `r.tat` — see
   buildProgressRows' own tatCell helper). 'TAT' (the allotted budget per
   stage, e.g. "1 Day", "2 Hours") added same day, follow-up request ("tat
   bhi dikhene chhaiye hai kon sestage mai konsa tat hai" — "the TAT should
   show too, which stage has which TAT"). 'TAT' moved next to 'Date' same
   day, follow-up request ("submitted date hai na TAT ke baju mai aaye" —
   "the submitted date should sit next to TAT"). */
export const HISTORY_HEAD = ['Stage', 'Event', 'Status', 'TAT', 'Date', 'By', 'Entered Stage', 'Delay / Early', 'Details'];

/** "2h 15m of 1h · 1h 15m late" — the budget, what was used, and by how much
 *  it slipped. An "SLA" column saying only "Delayed" would not say whether it
 *  slipped by a minute or a month. */
export function slaText(sla) {
  if (!sla) return '';
  const budget = sla.budgetMs >= 86400000
    ? `${Math.round(sla.budgetMs / 86400000)}d`
    : `${Math.round(sla.budgetMs / 3600000)}h`;
  const base = `${sla.elapsed} of ${budget}`;
  if (sla.delayed) return `${base} · ${sla.overdueBy} late`;
  return sla.running ? `${base} · running` : `${base} · on time`;
}

/** "Entered Stage" cell text — plain formatted timestamp, or '—' when the
 *  stage hasn't been entered yet (r.tat is null for a still-Pending stage,
 *  same as r.sla already was). */
export function tatEntryText(tat) {
  return tat?.entryAt ? formatActionTimestamp(tat.entryAt) : '';
}

export function buildHistoryRows(result) {
  /* Retired stages are left out of the history: they are not part of the
     workflow, so a row for one sits in the sequence claiming a position it no
     longer has. Their captured data is still preserved and still rendered
     below in Filled Stage Data and in the PDF — only this summary drops them. */
  const stageRows = buildProgressRows(result)
    .filter((r) => r.stage !== 'Retired')
    .map((r) => ({ ...r, detail: '' }));

  /* Stage 9 movements are a journal, not a timed step — no SLA applies. */
  const movementRows = (result.movements || []).map((m) => ({
    stage: 'Stage 9',
    name: `Movement — ${cellText(m.movementType) || 'Unspecified'}`,
    status: 'Logged',
    on: formatActionTimestamp(m.movementDate) || formatActionTimestamp(m.timestamp),
    by: cellText(m.enteredBy),
    detail: [cellText(m.location), cellText(m.remarks)].filter(Boolean).join(' · ')
  }));

  return [...stageRows, ...movementRows];
}

/** Header row for a Stage 3 checklist table in the exports. */
export const checklistHead = (pointLabel) => ['#', pointLabel, 'Good / Damage', 'Estimate', 'Photo', 'Remarks'];

/** The Stage 3 checklists, in display order — `key` is the field the detail
 *  endpoint returns them under. */
export const CHECKLISTS = [
  { key: 'inspection', title: 'Container Inspection Checklist', pointLabel: 'Instruction Point' },
  { key: 'machine', title: 'Machine Check', pointLabel: 'Machine Point' }
];

/** One checklist's points as flat table rows, in board order. */
export function buildChecklistRows(points) {
  return (points || []).map((p) => [
    String(p.n),
    cellText(p.item),
    cellText(p.status) || '—',
    money(p.estimate) || '—', // grouped, never date-formatted
    cellText(p.photo) || '—',
    cellText(p.remark) || '—'
  ]);
}

/** Cabin fittings as table rows: Sr / Item / Qty / Available / Shortfall. */
export const CABIN_HEAD = ['#', 'Item', 'Qty', 'Available', 'Short'];
export function buildCabinRows(points) {
  return (points || []).map((p) => {
    const qty = String(p.qty ?? '').trim();
    const avail = String(p.available ?? '').trim();
    /* Shortfall only makes sense when BOTH sides are numbers. A column can
       hold stray non-numeric text (e.g. a legacy "Marked" flag left behind by
       a column edit), which used to render as "NaN". */
    const qtyNum = Number(qty);
    const availNum = Number(avail);
    const comparable = qty !== '' && avail !== '' && Number.isFinite(qtyNum) && Number.isFinite(availNum);
    const short = comparable ? qtyNum - availNum : null;
    return [
      String(p.n),
      cellText(p.item),
      qty === '' ? '—' : qty,
      avail === '' ? '—' : avail,
      short === null || short <= 0 ? '—' : String(short)
    ];
  });
}

/** Completed stages with the fields captured for each — the "Filled Stage
 *  Data" section, as plain [label, value] pairs, plus Stage 3's inspection
 *  checklist as its own table (the detail endpoint returns it structured
 *  rather than as 44 loose fields). */
export function buildFilledStages(result) {
  return (result.stages || [])
    .filter((s) => s.done)
    .map((s) => ({
      stage: s.displayStage ?? s.stage,
      // The internal number survives the display renumbering, so callers can
      // anchor to a specific stage (the estimate summary sits above Stage 3).
      internalStage: s.stage,
      retired: !s.displayStage,
      skipped: !!s.skipped,
      label: cellText(s.label),
      timestamp: formatActionTimestamp(s.timestamp),
      user: cellText(s.user),
      fields: (s.fields || []).map((f) => [cellText(f.label), cellText(f.value)]),
      // [{title, pointLabel, rows}] for whichever checklists this stage has.
      checklists: CHECKLISTS
        .filter((c) => (s[c.key] || []).length)
        .map((c) => ({ ...c, rows: buildChecklistRows(s[c.key]) })),
      cabin: buildCabinRows(s.cabin)
    }));
}

/** Indian-grouped money, e.g. 1234567 -> "12,34,567". Blank stays blank. */
export function money(v) {
  const n = Number(String(v ?? '').replace(/,/g, '').trim());
  if (!Number.isFinite(n) || String(v ?? '').trim() === '') return '';
  return n.toLocaleString('en-IN', { maximumFractionDigits: 2 });
}

function amountOf(v) {
  const n = Number(String(v ?? '').replace(/,/g, '').trim());
  return Number.isFinite(n) ? n : 0;
}

/**
 * Repair cost across the whole Stage 3 inspection: every point's estimate,
 * plus technician labour. Returns the individual lines so the invoice can show
 * what makes up the total rather than just asserting it.
 */
export function buildEstimateTotals(result) {
  const stage3 = (result.stages || []).find((s) => s.stage === 3);
  if (!stage3) return null;

  const lines = [];
  for (const [key, section] of [['inspection', 'Inspection'], ['machine', 'Machine Check']]) {
    for (const p of stage3[key] || []) {
      const amount = amountOf(p.estimate);
      if (amount > 0) {
        lines.push({ section, item: p.item, status: cellText(p.status), remark: cellText(p.remark), amount });
      }
    }
  }

  const tech = stage3.technician;
  const techAmount = tech ? amountOf(tech.cost) : 0;
  if (tech && (techAmount > 0 || amountOf(tech.hours) > 0)) {
    lines.push({
      section: 'Labour',
      item: `Technician (${cellText(tech.hours)} hr @ ${money(tech.rate)}/hr)`,
      status: '',
      remark: '',
      amount: techAmount
    });
  }

  if (!lines.length) return null;
  const total = lines.reduce((sum, l) => sum + l.amount, 0);

  /* Stage 4A (Inspection Approval): once the approver has decided, show his
     FINAL figures beside Sitaram's estimate (request 2026-12-29: "idhar final
     approval dikhna chahiye"). Same rule as the backend's _olFinalLineAmount:
     the approver's amount where he typed one (a typed 0 counts), otherwise the
     inspector's original. Lines the approver ADDED (e.g. Cleaning & Repainting)
     are appended — they are not in Sitaram's list at all. */
  const ap = stage3.inspectionApproval;
  const apItems = Array.isArray(ap?.items) ? ap.items : [];
  const norm = (v) => String(v ?? '').trim().toLowerCase();
  if (!(ap && norm(ap.status) === 'approved' && apItems.length)) return { lines, total };

  const typed = (it) => String(it?.akashAmount ?? '').trim();
  const used = new Set();
  for (const l of lines) {
    const it = apItems.find((x) => (l.section === 'Labour' ? norm(x.section) === 'labour' : norm(x.section) === norm(l.section) && norm(x.item) === norm(l.item)));
    if (it) used.add(it);
    const t = it ? typed(it) : '';
    l.approved = t === '' ? null : amountOf(t);
    l.final = t === '' ? l.amount : amountOf(t);
  }
  for (const it of apItems) {
    if (used.has(it) || typed(it) === '') continue;
    const v = amountOf(typed(it));
    lines.push({ section: cellText(it.section) || 'Additional', item: cellText(it.item), status: cellText(it.status), remark: cellText(it.remark), amount: 0, approved: v, final: v, addedByApprover: true });
  }
  const finalTotal = lines.reduce((sum, l) => sum + (l.final ?? l.amount), 0);
  return {
    lines,
    total,
    approval: { status: cellText(ap.status), by: cellText(ap.user), at: cellText(ap.timestamp), remark: cellText(ap.remark), finalTotal }
  };
}

/**
 * Billing, fetched from the Billing Sales sheet by container number and shown
 * on the report automatically. Null when the container has no billing rows, so
 * the section is omitted rather than printing an empty table.
 */
export const BILLING_HEAD = ['#', 'Container No', 'Client Name', 'Invoice No', 'Invoice Attachment', 'Amount'];

/**
 * Invoices for the report, straight from the Accounts & Collection API
 * response (`result.outstanding`). Every invoice it returns is rendered, in
 * the order returned — no month filter, no grouping, no deduplication, no
 * truncation. The Google Sheet is never consulted here.
 */
/* 'Invoice' (the per-invoice document link) was dropped 2026-11-17 — /api/v1
   publishes no document URL (see accountsApi.service.js's header), so that
   column rendered "No file" on every single row. */
export const INVOICE_HEAD = ['Invoice No.', 'Container No(s).', 'Month', 'Total Amount', 'Age'];

export function buildInvoices(result) {
  const o = result.outstanding;
  const list = o?.invoiceTotals || [];
  if (!list.length) return null;
  return {
    count: list.length,
    party: cellText(o.matchedParty),
    rows: list.map((i) => [
      cellText(i.invoiceNo) || '—',
      (i.containers || []).join(', ') || '—',
      cellText(i.period) || '—',
      money(i.amount) || '—',
      i.overdueDays ? `${i.overdueDays}d` : '—'
    ]),
    grandTotal: money(o.grandTotal),
    grandOutstanding: money(o.grandOutstanding)
  };
}

export function buildBilling(result) {
  const b = result.billing;
  if (!b || !(b.records || []).length) return null;

  /* Client name comes from the Off-Lease record, not from each Billing Sales
     row. The same container can carry different client names across invoices
     in that sheet (data drift from earlier leases); the report should name the
     client this off-lease actually belongs to. */
  const client = cellText(b.clientName) || cellText(result.clientName);

  return {
    count: b.count,
    container: cellText(b.container) || cellText(result.container),
    clientName: client,
    total: money(b.totalBilling),
    rows: b.records.map((r, i) => [
      String(i + 1),
      cellText(r.container) || '—',
      client || '—',
      cellText(r.invoiceNo) || '—',
      cellText(r.attachment) || '—', // a URL renders as a link in the PDF
      money(r.amount) || '—'
    ])
  };
}

/** Header + rows for the estimate summary table, shared by the PDF and Excel. */
export const ESTIMATE_HEAD = ['Section', 'Item', 'Condition', 'Remarks', 'Amount'];
export const ESTIMATE_HEAD_APPROVED = ['Section', 'Item', 'Condition', 'Remarks', "Sitaram's Estimate", 'Approved Change', 'Final Amount'];
export const estimateHead = (totals) => (totals.approval ? ESTIMATE_HEAD_APPROVED : ESTIMATE_HEAD);
export function buildEstimateRows(totals) {
  if (totals.approval) {
    return totals.lines.map((l) => [
      l.section, l.item, l.status || '—', l.remark || '—',
      l.addedByApprover ? '—' : money(l.amount),
      l.approved == null ? 'Not changed' : money(l.approved),
      money(l.final ?? l.amount)
    ]);
  }
  return totals.lines.map((l) => [l.section, l.item, l.status || '—', l.remark || '—', money(l.amount)]);
}


/** `Container-BMOU9729398` — base name shared by the .xlsx and .pdf. */
export function lookupFileStamp(result) {
  const safe = String(result.container || 'container').replace(/[^A-Za-z0-9._-]+/g, '-');
  return `Container-${safe}`;
}

/* ------------------------------------------------------------------------
   KEY DATES REPORT — request 2026-12-28 ("click the offlease id, show all data:
   intimation date, stage 1 entry, approval 1A, transportation stage 8/9/10
   dates, delivery confirmation and gate in — A4 report"). Shared by the screen
   panel (RecordReport.jsx) and the A4 PDF (lookupExport.js), so the two
   cannot disagree.
   ------------------------------------------------------------------------ */

const present = (v) => String(v ?? '').trim() !== '';
const stageOf = (result, n) => (result.stages || []).find((s) => s.stage === n);
const fieldOf = (stage, re) => {
  const f = (stage?.fields || []).find((x) => re.test(cellText(x.label)));
  return f ? cellText(f.value) : '';
};
const stamp = (v) => formatActionTimestamp(v) || cellText(v);

/** [label, value] pairs — the dates that matter, in workflow order. */
export function buildKeyDates(result) {
  const s1 = stageOf(result, 1);
  return [
    ['Off-Lease Intimation Date (client notice)', result.intimationDate || fieldOf(s1, /intimation date/i) || '—'],
    ['Off-Lease Form Submitted (Stage 1 entry)', stamp(result.offLeaseRaisedStamp) || tatEntryText(s1?.tatV2) || '—'],
    ['Final Billing Date', fieldOf(s1, /final billing/i) || '—']
  ];
}

/* Rate/amount columns never print (system-wide rule), except the two named in
   the Stage 2 card on the record page — mirrors offlease.controller.js's own
   COST_ALLOWLIST so this report and that card show the same Transportation data. */
const COST_ALLOWLIST = /freight cost|advance amount/i;

/** STAGE-8 Movement / STAGE-9 Transport / STAGE-10 Site Delivery (= delivery
 *  confirmation), each with every filled column of its matched FMS row. */
export function buildFmsSections(result) {
  const fms = result.fms || {};
  const defs = [
    { key: 'movement', title: 'Stage 8 · Movement (FMS)', empty: 'No Offlease movement found in STAGE-8 for this container and client.' },
    { key: 'transport', title: 'Stage 9 · Transport (FMS)', empty: 'No Offlease transport found in STAGE-9 for this container and client.' },
    { key: 'delivery', title: 'Stage 10 · Site Delivery — Delivery Confirmation (FMS)', empty: "No STAGE-10 delivery record found for this container's DO number." }
  ];
  return defs.map((d) => {
    const rec = fms[d.key];
    const fields = (rec?.fields || [])
      .filter(([label]) => COST_ALLOWLIST.test(label) || !isRateOrAmountHeader(label))
      .map(([label, value]) => [cellText(label), cellText(value)])
      .filter(([, value]) => present(value));
    return { key: d.key, title: d.title, found: !!rec, empty: d.empty, fields };
  });
}

/** Gate In (internal stage 7): the depot's Gate-In form data. */
export function buildGateIn(result) {
  const s = stageOf(result, 7);
  const fields = (s?.fields || [])
    .map((f) => [cellText(f.label), cellText(f.value)])
    .filter(([, v]) => present(v));
  return {
    done: !!s?.done,
    meta: s?.done ? [stamp(s.timestamp), cellText(s.user)].filter(Boolean).join(' · ') : '',
    fields
  };
}

/* ------------------------------------------------------------------------
   TOP-OF-REPORT CARDS — request 2026-12-28 ("tope pe rahega: inspection data,
   final billing data, SD refunds submitted date, approved 6A 6B 6C with date,
   emails, remarks — all show", in the stage-card UI). One ordered list read by
   the screen (RecordReport.jsx) and the A4 PDF (lookupExport.js).
   card: { key, badge, title, status, tone, meta, fields: [[label, value]], empty, cols }
   ------------------------------------------------------------------------ */

const toneOf = (status) => {
  const t = String(status || '').toLowerCase();
  if (/^(approved|completed|auto approved|done)/.test(t)) return 'ok';
  if (/(rejected|sent back)/.test(t)) return 'bad';
  return 'wait'; // Pending / Skipped / blank
};
const kv = (label, value) => [label, present(value) ? cellText(value) : '—'];
const metaOf = (ts, by) => [stamp(ts), cellText(by)].filter(Boolean).join(' · ');

/**
 * The report body in WORKFLOW ORDER (request 2026-12-28: "Stage 8/9/10 is Stage 2
 * data, and proper Stage 1 to Stage 7 order-wise"): Stage 1, 1A, 2 (Transportation —
 * the FMS STAGE-8/9/10 sheets are its data), 3 Gate In, 4 Inspection (+ repair
 * estimate), 4A, 4.5, 5 Final Billing, 6 SD Refund (+ 6A/6B/6C), 7 Payment Status,
 * 8 Payment Done. A stage not reached yet is left out (the timeline table says
 * Pending). Entries:
 *   { type: 'card', card }          a summary card (fields, or `parts` for Stage 2)
 *   { type: 'stage', internalStage } the stage's own filled-data card (FilledStageCard)
 *   { type: 'estimate' }            the Repair Estimate Summary table
 * Read by the on-screen sheet (RecordReport.jsx) and the A4 PDF (lookupExport.js).
 * card: { key, badge, title, status, tone, meta, fields, parts?, empty, cols }
 */
export function buildReportSequence(result) {
  const seq = [];
  const done = (n) => !!stageOf(result, n)?.done;

  // Stage 1 — Off-Lease Intimation
  if (done(1)) seq.push({ type: 'stage', internalStage: 1 });

  // Stage 1A — Intimation Approval
  const approval = String(result.approvalStatus || '').trim();
  if (approval) {
    const lower = approval.toLowerCase();
    const decided = lower !== 'pending';
    seq.push({
      type: 'card',
      card: {
        key: 'approval1a', badge: 'Stage 1A', title: 'Intimation Approval',
        status: APPROVAL_LABEL[lower] || approval, tone: toneOf(approval),
        meta: decided ? metaOf(result.approvalDate, result.approvalUser) : '',
        fields: [
          kv('Status', APPROVAL_LABEL[lower] || approval),
          kv('Decided By / Email', decided ? result.approvalUser : ''),
          kv('Date', decided ? stamp(result.approvalDate) : ''),
          kv('Remarks', result.approvalRemark)
        ]
      }
    });
  }

  // Stage 2 — Transportation. The FMS STAGE-8 / 9 / 10 sheets ARE this stage's data.
  const fmsFound = buildFmsSections(result).filter((sec) => sec.found);
  if (fmsFound.length) {
    seq.push({
      type: 'card',
      card: {
        key: 'transport', badge: 'Stage 2', title: 'Transportation', status: result.fms?.delivery ? 'Delivered' : 'In transit', tone: result.fms?.delivery ? 'ok' : 'wait',
        meta: 'from FMS STAGE-8 · 9 · 10', fields: [],
        parts: fmsFound.map((sec) => ({
          title: sec.key === 'movement' ? 'Movement (FMS STAGE-8)' : sec.key === 'transport' ? 'Transport (FMS STAGE-9)' : 'Site Delivery — Delivery Confirmation (FMS STAGE-10)',
          fields: sec.fields
        }))
      }
    });
  } else if (done(6)) {
    seq.push({ type: 'stage', internalStage: 6 }); // moved on manually — no FMS rows to show
  } else if (done(1) && stageOf(result, 6)) {
    // Stage 2 is where the record is waiting: say so, instead of leaving a gap.
    seq.push({
      type: 'card',
      card: {
        key: 'transport', badge: 'Stage 2', title: 'Transportation', status: 'Pending', tone: 'wait', meta: '', fields: [],
        empty: 'No movement, transport or delivery record found yet in FMS STAGE-8 · 9 · 10 for this container and client.'
      }
    });
  }

  // Stage 3 — Gate In
  const gate = buildGateIn(result);
  if (gate.done || gate.fields.length) {
    seq.push({ type: 'card', card: { key: 'gate', badge: 'Stage 3', title: 'Gate In', status: 'Completed', tone: 'ok', meta: gate.meta, fields: gate.fields } });
  }

  // Stage 4 — Inspection: repair estimate first, then the checklist card
  const s3 = stageOf(result, 3);
  if (buildEstimateTotals(result)) seq.push({ type: 'estimate' });
  if (s3?.done) seq.push({ type: 'stage', internalStage: 3 });

  // Stage 4A / 4.5
  const ia = s3?.inspectionApproval;
  if (ia && (present(ia.status) || present(ia.user))) {
    const st = present(ia.status) ? ia.status : 'Approved';
    seq.push({
      type: 'card',
      card: {
        key: 'insp4a', badge: 'Stage 4A', title: 'Inspection Approval', status: st, tone: toneOf(st), meta: metaOf(ia.timestamp, ia.user),
        fields: [kv('Status', st), kv('Decided By / Email', ia.user), kv('Date', stamp(ia.timestamp)), kv('Remarks', ia.remark)]
      }
    });
  }
  const fc = s3?.finalConfirmation;
  if (fc && (present(fc.status) || present(fc.user) || fc.autoApproved)) {
    const st = fc.autoApproved ? 'Auto Approved' : (present(fc.status) ? fc.status : 'Pending');
    seq.push({
      type: 'card',
      card: {
        key: 'fc45', badge: 'Stage 4.5', title: 'Final Confirmation', status: st, tone: toneOf(st), meta: metaOf(fc.timestamp, fc.user),
        fields: [kv('Status', st), kv('Confirmed By / Email', fc.user), kv('Date', stamp(fc.timestamp)), kv('Remarks', fc.remark)]
      }
    });
  }

  // Stage 5 — Final Billing
  const s5 = stageOf(result, 5);
  if (s5?.done && !s5.skipped) {
    seq.push({
      type: 'card',
      card: {
        key: 'billing', badge: 'Stage 5', title: 'Final Billing', status: 'Completed', tone: 'ok', meta: metaOf(s5.timestamp, s5.user),
        fields: (s5.fields || []).map((f) => [cellText(f.label), cellText(f.value)]).filter(([, v]) => present(v)),
        empty: 'No billing fields recorded.'
      }
    });
  }

  // Stage 6 — SD Refund bill(s) and their 6A / 6B / 6C approvals
  const refunds = result.refundEntries || [];
  refunds.forEach((r, i) => {
    const sfx = refunds.length > 1 ? ` — Bill ${i + 1} of ${refunds.length}` : '';
    seq.push({
      type: 'card',
      card: {
        key: `sd${i}`, badge: 'Stage 6', title: `SD Refund Submitted${sfx}`, status: 'Submitted', tone: 'ok', meta: metaOf(r.timestamp, r.submittedBy),
        fields: [
          kv('Submitted On', stamp(r.timestamp)), kv('Submitted By / Email', r.submittedBy), kv('Invoice No', r.invoiceNumber), kv('Invoice Date', r.invoiceDate),
          kv('Vendor', r.vendorName), kv('Department', r.department), kv('Amount to Pay (SD Refund)', money(r.amountToPay) || r.amountToPay),
          ...(present(r.totalBillsInvoice) ? [
            kv('Total Bills Invoice', money(r.totalBillsInvoice)), kv('TDS Deducted', money(r.tdsDeducted)), kv('Net Payable', money(r.netPayable)),
            kv('Transport', money(r.transport)), kv('Total Invoice Received', money(r.totalInvoiceReceived)), kv('Total Received', money(r.totalReceived))
          ] : [])
        ]
      }
    });
    [['6A', 'HOD Approval', r.hod], ['6B', 'Accounts Approval', r.accounts], ['6C', 'CEO Approval', r.ceo]].forEach(([k, title, a]) => {
      const st = present(a?.status) ? a.status : 'Pending';
      seq.push({
        type: 'card',
        card: {
          key: `sd${i}${k}`, badge: `Stage ${k}`, title: `${title}${sfx}`, status: st, tone: toneOf(st), meta: metaOf(a?.date, a?.approver),
          fields: [kv('Status', st), kv('Approver / Email', a?.approver), kv('Date', stamp(a?.date)), kv('Remarks', a?.remarks)]
        }
      });
    });
  });

  // Stage 7 — Payment Status, Stage 8 — Payment Done
  if (done(8)) seq.push({ type: 'stage', internalStage: 8 });
  if (done(12)) seq.push({ type: 'stage', internalStage: 12 });

  // Anything else that was filled (retired stages) — after the workflow, nothing lost.
  const shown = new Set(seq.filter((e) => e.type === 'stage').map((e) => e.internalStage));
  [7, 5, 11, 6, 3].forEach((n) => shown.add(n)); // printed as cards above (or deliberately skipped)
  (result.stages || []).filter((x) => x.done && !shown.has(x.stage) && x.stage !== 1).forEach((x) => seq.push({ type: 'stage', internalStage: x.stage }));
  return seq;
}
