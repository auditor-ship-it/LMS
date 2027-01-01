import { useRef, useState } from 'react';
import * as XLSX from 'xlsx';
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import { Card, Button, ErrorState, EmptyState } from '../../components/ui/index.js';
import { SkeletonTable } from '../../components/ui/Skeleton.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { getMonthlyDeployedDetail } from '../../api/monthlyReport.api.js';
import { ReportTable } from './ReportTable.jsx';
import styles from './MonthlyReportPage.module.css';

/**
 * Deployed Summary tab (request 2026-12-31): cards for the chosen month —
 * Opening, Addition, Deletion, Net (plus Final Billing and Closing) — and the
 * container list behind whichever card is selected, with Excel / PDF
 * download. The Rate column is deliberately NOT here, for anyone: the server
 * never sends it (see getDeployedMonthDetail), and it is not in these headers.
 */
const CARDS = [
  { key: 'opening', label: 'Opening' },
  { key: 'addition', label: 'Addition', tone: 'good' },
  { key: 'deletion', label: 'Deletion', tone: 'bad' },
  { key: 'net', label: 'Net movement' },
  { key: 'finalBilling', label: 'Final Billing (Off-Lease)', tone: 'warn' },
  { key: 'closing', label: 'Closing' }
];

const HEAD = ['Container', 'Order No', 'Client Code', 'Client Name', 'Size', 'Type', 'Billing Type', 'Billing Cycle', 'PO No', 'PO Validity', 'Agreement PDF', 'PO PDF', 'Billing Address', 'Dispatch Address', 'Location', 'Deployed Date', 'Valid Upto', 'Movement'];
const toRow = (c) => [c.container, c.orderNo, c.clientCode, c.clientName, c.size, c.type, c.billingType, c.billingCycle, c.poNo, c.poValidity, c.agreementUrl, c.poAttachment, c.billingAddress, c.dispatchAddress, c.location, c.deployedDate, c.validUpto, c.movement];
/* The PDF carries only the core columns, sized so nothing wraps mid-word
   (request 2026-12-31: "itna hi data dikhna chhaiye"): container, order no,
   client, size, type, billing, location and dates. Links, PO and addresses stay
   in the Excel file and on screen. Indexes are into HEAD / toRow. */
const PDF_COLS = [
  { i: 0, w: 31 }, { i: 1, w: 16 }, { i: 2, w: 19 }, { i: 3, w: 42 }, { i: 4, w: 13 }, { i: 5, w: 25 },
  { i: 6, w: 18 }, { i: 7, w: 19 }, { i: 14, w: 26 }, { i: 15, w: 21 }, { i: 16, w: 21 }, { i: 17, w: 17 }
];
const plain = (v) => (v === null || v === undefined ? '' : String(v));

/* "Nov'25" style label for a month key (YYYY-MM) and the month before it. */
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const shortLabel = (y, m) => `${MON[m]}'${String(y).slice(-2)}`;
function monthLabels(key) {
  const [y, m] = String(key).split('-').map(Number);
  const prev = new Date(y, m - 2, 1);
  return { cur: shortLabel(y, m - 1), prev: shortLabel(prev.getFullYear(), prev.getMonth()) };
}

/* How many of each type and size are in the list below — Reefer 40FT, Reefer
   20FT, Site Cabin and so on (request 2026-12-31). Grouped on the type text
   because the sheet holds many spellings ("Reefer", "Reefer Container",
   "Reefer with Anteroom", "Dual Machine ...", "cabin", "Site Cabin"). */
const TYPE_GROUPS = [
  ['Reefer', /reefer|refer|dual machine/i],
  ['Blast', /blast/i],
  ['Dry/GP', /\bdry\b|\bgp\b|\bhc\b|general|high ?cube/i],
  ['Site Cabin', /cabin/i],
  ['ISO Tank', /iso|tank/i]
];
export const groupOfType = (t, size) => (
  TYPE_GROUPS.find(([, re]) => re.test(String(t || '')))
  || TYPE_GROUPS.find(([, re]) => re.test(String(size || '')))
  || ['Other']
)[0];
export const sizeKey = (z) => {
  const m = /(10|20|40|45)/.exec(String(z || ''));
  return m ? `${m[1]}FT` : 'No size';
};
const sizeNum = (k) => parseInt(k, 10) || 9999;

export function buildBreakdown(containers) {
  // One line per type and size — TYPE | SIZE | TOTAL — the type shown once on its first line.
  const order = [...TYPE_GROUPS.map(([n]) => n), 'Other'];
  const counts = new Map();
  for (const c of containers) {
    const g = groupOfType(c.type, c.size); const z = sizeKey(c.size);
    if (!counts.has(g)) counts.set(g, new Map());
    counts.get(g).set(z, (counts.get(g).get(z) || 0) + 1);
  }
  const rows = [];
  const meta = [];
  for (const g of order.filter((x) => counts.has(x))) {
    const sizes = [...counts.get(g).keys()].sort((x, y) => sizeNum(x) - sizeNum(y) || x.localeCompare(y));
    sizes.forEach((z, i) => { rows.push([i === 0 ? g : '', z.replace(/^(\d+)FT$/, '$1 FT'), counts.get(g).get(z)]); meta.push({ group: g, size: z }); });
  }
  return { head: ['Type', 'Size', 'Total'], rows, meta, total: ['Total', '', rows.reduce((n, r) => n + r[2], 0)] };
}

const cardLabel = (key) => CARDS.find((c) => c.key === key)?.label || key;

export function DeployedTab({ data }) {
  const [category, setCategory] = useState('opening');
  const row = data.deployed.rows.find((r) => r.month === data.monthLabel);
  const { data: detail, loading, error, reload } = useAsync(
    () => getMonthlyDeployedDetail(data.month, category),
    [data.month, category]
  );
  const allContainers = detail?.containers || [];
  const { cur, prev } = monthLabels(data.month);
  const breakdown = buildBreakdown(allContainers);
  /* Click a count (or a type name) in the by-type-and-size table to see just
     those containers below. The filter belongs to one month + card, so it drops
     away by itself when either changes. */
  const [pick, setPick] = useState(null);
  /* The by-type-and-size table starts CLOSED; click its title bar to open or close it. */
  const [breakdownOpen, setBreakdownOpen] = useState(false);
  const filter = pick && pick.month === data.month && pick.category === category ? pick : null;
  const containers = filter
    ? allContainers.filter((c) => groupOfType(c.type, c.size) === filter.group && (!filter.size || sizeKey(c.size) === filter.size))
    : allContainers;
  const filterLabel = filter ? `${filter.group}${filter.size ? ` ${filter.size.replace(/^(\d+)FT$/, '$1 FT')}` : ''}` : '';
  const listRef = useRef(null);
  const pickRow = (group, size) => {
    setPick({ month: data.month, category, group, size });
    // bring the container list into view — that is what the click is for
    setTimeout(() => listRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50);
  };
  const fb = row?.finalBilling?.total ?? 0;
  /* The familiar one-page summary: opening, + new clients, - returned, closing.
     Closing also carries the off-leased containers whose final billing falls in
     this month (since 2026-12-09), so that line is shown only when there is one,
     which keeps the column adding up. */
  const summary = [
    [`Total no of containers in ${prev}`, row?.opening?.total ?? 0, true, false, 'opening'],
    ['Add: New Client Added', row?.addition?.total ?? 0, false, false, 'addition'],
    ['Less: Container Returned Back', row?.deletion?.total ?? 0, false, false, 'deletion'],
    ...(fb > 0 ? [['Off-leased, final billing due this month (shown only, not counted)', fb, false, true, 'finalBilling']] : []),
    [`Total no of containers in ${cur}`, row?.closing?.total ?? 0, true, false, 'closing']
  ];
  /* Clicking a number in the summary opens that line's container list below,
     same as clicking its card. */
  const openCategory = (key) => {
    setCategory(key);
    setPick(null);
    setTimeout(() => listRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50);
  };
  const title = `${data.monthLabel} — ${cardLabel(category)}${filterLabel ? ` — ${filterLabel}` : ''}`;
  const stamp = `${data.monthLabel.replace(' ', '-')}-${cardLabel(category).replace(/[^A-Za-z]+/g, '-')}`;

  const excel = () => {
    const wb = XLSX.utils.book_new();
    const sum = XLSX.utils.aoa_to_sheet([['Deployed Summary'], ...summary.map(([l, v]) => [l, v]), [], [`${cardLabel(category)} — by type and size`], breakdown.head, ...breakdown.rows, breakdown.total]);
    sum['!cols'] = [{ wch: 48 }, { wch: 12 }];
    XLSX.utils.book_append_sheet(wb, sum, 'Summary');
    const sheet = XLSX.utils.aoa_to_sheet([HEAD, ...containers.map((c) => toRow(c).map(plain))]);
    sheet['!cols'] = HEAD.map((h) => ({ wch: Math.max(12, h.length + 2) }));
    XLSX.utils.book_append_sheet(wb, sheet, title.slice(0, 31));
    XLSX.writeFile(wb, `Deployed-${stamp}.xlsx`);
  };

  const pdf = () => {
    const doc = new jsPDF({ orientation: 'landscape' });
    doc.setFontSize(13);
    doc.text(`Deployed Summary — ${title}`, 14, 15);
    doc.setFontSize(9);
    doc.text(`${containers.length} container${containers.length === 1 ? '' : 's'}`, 14, 21);
    /* Page 1 is the one-page summary, laid out like the screen: the Deployed
       Summary on the left and the by-type-and-size counts on its right. The
       container-wise list starts on page 2. */
    const greyHead = { fillColor: [241, 244, 249], textColor: [15, 23, 42], fontStyle: 'bold' };
    autoTable(doc, {
      startY: 26,
      head: [[{ content: 'Deployed Summary', colSpan: 2 }]],
      body: summary.map(([l, v]) => [l, String(v)]),
      didParseCell: (h) => {
        if (h.section === 'body' && summary[h.row.index]?.[3]) { h.cell.styles.textColor = [185, 28, 28]; h.cell.styles.fillColor = [254, 226, 226]; h.cell.styles.fontStyle = 'bold'; }
        if (h.section === 'body' && h.column.index === 1) h.cell.styles.fontStyle = 'bold';
      },
      theme: 'grid',
      styles: { fontSize: 9 },
      headStyles: greyHead,
      columnStyles: { 0: { cellWidth: 82 }, 1: { halign: 'right', cellWidth: 22 } },
      margin: { left: 14 },
      tableWidth: 104
    });
    autoTable(doc, {
      startY: 26,
      head: [[{ content: `${cardLabel(category)} — by type and size`, colSpan: 3 }], breakdown.head],
      body: [...breakdown.rows, breakdown.total].map((r) => r.map(String)),
      theme: 'grid',
      styles: { fontSize: 9 },
      headStyles: greyHead,
      columnStyles: { 0: { cellWidth: 34 }, 1: { cellWidth: 24 }, 2: { cellWidth: 20, halign: 'right', fontStyle: 'bold' } },
      didParseCell: (h) => { if (h.section === 'body' && h.row.index === breakdown.rows.length) h.cell.styles.fontStyle = 'bold'; },
      margin: { left: 130 },
      tableWidth: 78
    });
    // Page 2 on: the container-wise data.
    doc.addPage();
    doc.setFontSize(13);
    doc.text(`Container-wise data — ${title}`, 14, 15);
    autoTable(doc, {
      startY: 21,
      head: [PDF_COLS.map((c) => HEAD[c.i])],
      body: containers.map((c) => { const r = toRow(c); return PDF_COLS.map((col) => plain(r[col.i])); }),
      styles: { fontSize: 7, cellPadding: 1.5, overflow: 'linebreak' },
      columnStyles: Object.fromEntries(PDF_COLS.map((c, k) => [k, { cellWidth: c.w }])),
      margin: { left: 14, right: 14 },
      headStyles: { fillColor: [5, 35, 121] }
    });
    doc.save(`Deployed-${stamp}.pdf`);
  };

  return (
    <>
      {/* Summary on the left, by-type-and-size beside it on the right (wraps under on a narrow screen). */}
      <div className={styles.topRow}>
      <div className={styles.summaryBox}>
        <table className={styles.summaryTable}>
          <thead><tr><th colSpan={2}>Deployed Summary</th></tr></thead>
          <tbody>
            {summary.map(([label, value, bold, red, key]) => (
              <tr key={label} className={`${red ? styles.sumRed : ''} ${category === key ? styles.sumPicked : ''}`}>
                <td className={bold ? styles.sumBoldLabel : ''}>{label}</td>
                <td className={styles.sumValue}>
                  <button type="button" className={styles.linkBtn} title={`Show these ${value} containers`} onClick={() => openCategory(key)}>{value}</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className={styles.summaryBox}>
        <table className={styles.summaryTable}>
          <thead>
            <tr>
              <th colSpan={breakdown.head.length}>
                <button
                  type="button"
                  className={styles.collapseBtn}
                  onClick={() => setBreakdownOpen((o) => !o)}
                  aria-expanded={breakdownOpen}
                  title={breakdownOpen ? 'Click to close' : 'Click to open'}
                >
                  <span>{cardLabel(category)} — by type and size</span>
                  <span className={`${styles.chev} ${breakdownOpen ? styles.chevOpen : ''}`} aria-hidden="true">▾</span>
                </button>
              </th>
            </tr>
          </thead>
          {breakdownOpen && <tbody>
            <tr>{breakdown.head.map((h) => <td key={h} className={styles.sumBoldLabel}>{h}</td>)}</tr>
            {breakdown.rows.map((r, ri) => {
              const m = breakdown.meta[ri];
              const active = filter && filter.group === m.group && filter.size === m.size;
              return (
                <tr key={`${m.group}-${m.size}`} className={active ? styles.sumPicked : ''}>
                  <td className={styles.sumBoldLabel}>
                    {r[0] && <button type="button" className={styles.linkBtn} title={`Show all ${m.group}`} onClick={() => pickRow(m.group, null)}>{r[0]}</button>}
                  </td>
                  <td>{r[1]}</td>
                  <td className={styles.sumValue}>
                    <button type="button" className={styles.linkBtn} title={`Show these ${r[2]} containers`} onClick={() => pickRow(m.group, m.size)}>{r[2]}</button>
                  </td>
                </tr>
              );
            })}
            <tr>
              <td className={styles.sumValue}>{breakdown.total[0]}</td>
              <td />
              <td className={styles.sumValue}>
                <button type="button" className={styles.linkBtn} title="Show all of them" onClick={() => setPick(null)}>{breakdown.total[2]}</button>
              </td>
            </tr>
          </tbody>}
        </table>
      </div>
      </div>

      <div className={styles.kpis}>
        {CARDS.map((c) => {
          const value = row?.[c.key]?.total ?? 0;
          const tone = c.tone === 'good' ? styles.kpiGood : c.tone === 'bad' ? styles.kpiBad : c.tone === 'warn' ? styles.kpiWarn : '';
          return (
            <button
              key={c.key}
              type="button"
              className={`${styles.kpi} ${styles.kpiButton} ${tone} ${category === c.key ? styles.kpiSelected : ''}`}
              onClick={() => setCategory(c.key)}
              aria-pressed={category === c.key}
            >
              <div className={styles.kpiLabel}>{c.label}</div>
              <div className={styles.kpiValue}>{c.key === 'net' && value > 0 ? `+${value}` : value}</div>
            </button>
          );
        })}
      </div>

      <div ref={listRef} />
      <Card
        title={title}
        actions={(
          <>
            {filter && <Button variant="secondary" size="sm" onClick={() => setPick(null)}>Show all {allContainers.length}</Button>}
            <Button variant="secondary" size="sm" onClick={excel} disabled={!containers.length}>Export to Excel</Button>
            <Button variant="secondary" size="sm" onClick={pdf} disabled={!containers.length}>Export to PDF</Button>
          </>
        )}
      >
        <p className={styles.hint}>
          {containers.length} container{containers.length === 1 ? '' : 's'}
          {category === 'closing' && containers.some((c) => c.finalBillingDue) && (
            <> · <span className={styles.redNote}>{containers.filter((c) => c.finalBillingDue).length} off-leased, final billing due this month (red)</span></>
          )}
        </p>
        {error ? (
          <ErrorState message={error} onRetry={reload} />
        ) : loading ? (
          <SkeletonTable rows={6} cols={8} />
        ) : !containers.length ? (
          <EmptyState message="No containers for this month and selection" />
        ) : (
          <ReportTable
            head={HEAD}
            rows={containers.map((c) => ({ cells: toRow(c), className: c.finalBillingDue ? styles.rowRed : '' }))}
            wrapCols={[3, 5, 12, 13]}
            searchPlaceholder="Search container, client, order no, location…"
          />
        )}
      </Card>
    </>
  );
}
