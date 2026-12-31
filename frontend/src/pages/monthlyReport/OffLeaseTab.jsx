import { useRef, useState } from 'react';
import * as XLSX from 'xlsx';
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import { Card, Button, EmptyState } from '../../components/ui/index.js';
import { buildBreakdown, groupOfType, sizeKey } from './DeployedTab.jsx';
import styles from './MonthlyReportPage.module.css';

/**
 * Off-Lease tab (request 2026-12-31). About the containers marked OFF-LEASED in
 * the chosen month: each step counts how many of them have it done (whenever it
 * was done). Every figure is clickable and opens the containers behind it, with
 * a type-and-size count and Excel / PDF download. The Carried-forward column
 * (earlier months' containers whose steps happened this month) was removed on
 * request, though the backend still returns it. Amount to Pay is the one money
 * column, shown because it was asked for; there are no rates.
 */
const STEPS = [
  { key: 'offLeased', label: 'Off-Lease Containers' },
  { key: 'intimated', label: 'Intimation' },
  { key: 'gateIn', label: 'Gate-In' },
  { key: 'inspection', label: 'Inspection' },
  { key: 'billing', label: 'Final Billing' }
];
const GROUPS = [{ key: 'thisMonth', label: 'Off-leased this month' }];
const stepLabel = (k) => STEPS.find((s) => s.key === k)?.label || k;

const HEAD = ['Off-Lease ID', 'Container', 'Client', 'Size', 'Type', 'Location', 'Off-Lease Date', 'Intimation', 'Approved', 'Gate-In', 'Inspection', 'Final Billing', 'SD Refund', 'Payment', 'Amount to Pay'];
const toRow = (r) => [r.leaseId, r.container, r.client, r.size, r.type, r.location, r.offLeaseDate, r.intimated, r.approved, r.gateIn, r.inspection, r.billing, r.sdRefund, r.paymentDone, r.amountToPay];
const plain = (v) => (v === null || v === undefined ? '' : String(v));

export function OffLeaseTab({ data }) {
  const [sel, setSel] = useState({ group: 'thisMonth', step: 'offLeased' });
  const [pick, setPick] = useState(null); // { group, size } inside the type-and-size table
  const listRef = useRef(null);
  const ol = data.offLease;
  const L = ol.lists || { thisMonth: {}, carried: {} };
  const n = (g, k) => L[g]?.[k]?.length ?? 0;

  const all = L[sel.group]?.[sel.step] || [];
  const breakdown = buildBreakdown(all);
  const activePick = pick && pick.sel === `${data.month}|${sel.group}|${sel.step}` ? pick : null;
  const list = activePick
    ? all.filter((c) => groupOfType(c.type, c.size) === activePick.group && (!activePick.size || sizeKey(c.size) === activePick.size))
    : all;
  const rows = list.map(toRow);

  const groupLabel = GROUPS.find((g) => g.key === sel.group).label;
  const pickLabel = activePick ? `${activePick.group}${activePick.size ? ` ${activePick.size.replace(/^(\d+)FT$/, '$1 FT')}` : ''}` : '';
  const title = `${data.monthLabel} — ${groupLabel} — ${stepLabel(sel.step)}${pickLabel ? ` — ${pickLabel}` : ''}`;
  const stamp = `${data.monthLabel.replace(' ', '-')}-OffLease-${sel.group}-${stepLabel(sel.step).replace(/[^A-Za-z]+/g, '-')}`;

  const choose = (group, step) => {
    setSel({ group, step });
    setPick(null);
    setTimeout(() => listRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50);
  };
  const choosePick = (group, size) => {
    setPick({ sel: `${data.month}|${sel.group}|${sel.step}`, group, size });
    setTimeout(() => listRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50);
  };

  const summaryRows = STEPS.map((s) => [s.label, n('thisMonth', s.key)]);

  const excel = () => {
    const wb = XLSX.utils.book_new();
    const sum = XLSX.utils.aoa_to_sheet([
      [`Off-Lease — ${data.monthLabel}`], ['', ...GROUPS.map((g) => g.label)], ...summaryRows,
      [], [`${groupLabel} — ${stepLabel(sel.step)} — by type and size`], breakdown.head, ...breakdown.rows, breakdown.total
    ]);
    sum['!cols'] = [{ wch: 28 }, { wch: 22 }];
    XLSX.utils.book_append_sheet(wb, sum, 'Summary');
    const sheet = XLSX.utils.aoa_to_sheet([HEAD, ...rows.map((r) => r.map(plain))]);
    sheet['!cols'] = HEAD.map((h) => ({ wch: Math.max(12, h.length + 2) }));
    XLSX.utils.book_append_sheet(wb, sheet, stepLabel(sel.step).slice(0, 31));
    XLSX.writeFile(wb, `${stamp}.xlsx`);
  };

  const pdf = () => {
    const doc = new jsPDF({ orientation: 'landscape' });
    const grey = { fillColor: [241, 244, 249], textColor: [15, 23, 42], fontStyle: 'bold' };
    doc.setFontSize(13);
    doc.text(`Off-Lease — ${data.monthLabel}`, 14, 15);
    autoTable(doc, {
      startY: 21,
      head: [['', 'This month']],
      body: summaryRows.map((r) => r.map(String)),
      theme: 'grid',
      styles: { fontSize: 9 },
      headStyles: grey,
      columnStyles: { 0: { cellWidth: 44 }, 1: { halign: 'right', cellWidth: 24, fontStyle: 'bold' } },
      margin: { left: 14 },
      tableWidth: 68
    });
    autoTable(doc, {
      startY: 21,
      head: [[{ content: `${groupLabel} — ${stepLabel(sel.step)} — by type and size`, colSpan: 3 }], breakdown.head],
      body: [...breakdown.rows, breakdown.total].map((r) => r.map(String)),
      theme: 'grid',
      styles: { fontSize: 9 },
      headStyles: grey,
      columnStyles: { 0: { cellWidth: 34 }, 1: { cellWidth: 24 }, 2: { cellWidth: 20, halign: 'right', fontStyle: 'bold' } },
      didParseCell: (h) => { if (h.section === 'body' && h.row.index === breakdown.rows.length) h.cell.styles.fontStyle = 'bold'; },
      margin: { left: 150 },
      tableWidth: 78
    });
    doc.addPage();
    doc.setFontSize(13);
    doc.text(`Container-wise data — ${title}`, 14, 15);
    autoTable(doc, {
      startY: 21,
      head: [HEAD],
      body: rows.map((r) => r.map(plain)),
      styles: { fontSize: 7, cellPadding: 1.5, overflow: 'linebreak' },
      headStyles: { fillColor: [5, 35, 121] }
    });
    doc.save(`${stamp}.pdf`);
  };

  const cell = (group, step, value) => {
    const active = sel.group === group && sel.step === step;
    return (
      <td className={`${styles.sumValue} ${active ? styles.sumPicked : ''}`}>
        <button type="button" className={styles.linkBtn} title="Show these containers" onClick={() => choose(group, step)}>{value}</button>
      </td>
    );
  };

  return (
    <>
      <div className={styles.topRow}>
        <div className={styles.summaryBox}>
          <table className={styles.summaryTable}>
            <thead><tr><th colSpan={2}>Off-Lease — {data.monthLabel}</th></tr></thead>
            <tbody>
              <tr>
                <td className={styles.sumBoldLabel}>&nbsp;</td>
                {GROUPS.map((g) => <td key={g.key} className={styles.sumBoldLabel}>{g.label}</td>)}
              </tr>
              {STEPS.map((s) => (
                <tr key={s.key}>
                  <td className={s.key === 'offLeased' ? styles.sumBoldLabel : ''}>{s.label}</td>
                  {cell('thisMonth', s.key, n('thisMonth', s.key))}
                </tr>
              ))}
            </tbody>
          </table>
          <p className={styles.hint} style={{ maxWidth: 520, marginTop: 8 }}>
            Containers marked off-leased in {data.monthLabel}; each step is how many of them have it done.
          </p>
        </div>

        <div className={styles.summaryBox}>
          <table className={styles.summaryTable}>
            <thead><tr><th colSpan={3}>{groupLabel} — {stepLabel(sel.step)} — by type and size</th></tr></thead>
            <tbody>
              <tr>{breakdown.head.map((h) => <td key={h} className={styles.sumBoldLabel}>{h}</td>)}</tr>
              {breakdown.rows.map((r, ri) => {
                const m = breakdown.meta[ri];
                const active = activePick && activePick.group === m.group && activePick.size === m.size;
                return (
                  <tr key={`${m.group}-${m.size}`} className={active ? styles.sumPicked : ''}>
                    <td className={styles.sumBoldLabel}>
                      {r[0] && <button type="button" className={styles.linkBtn} title={`Show all ${m.group}`} onClick={() => choosePick(m.group, null)}>{r[0]}</button>}
                    </td>
                    <td>{r[1]}</td>
                    <td className={styles.sumValue}>
                      <button type="button" className={styles.linkBtn} title={`Show these ${r[2]} containers`} onClick={() => choosePick(m.group, m.size)}>{r[2]}</button>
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
            </tbody>
          </table>
        </div>
      </div>

      <div ref={listRef} />
      <Card
        title={title}
        actions={(
          <>
            {activePick && <Button variant="secondary" size="sm" onClick={() => setPick(null)}>Show all {all.length}</Button>}
            <Button variant="secondary" size="sm" onClick={excel} disabled={!rows.length}>Export to Excel</Button>
            <Button variant="secondary" size="sm" onClick={pdf} disabled={!rows.length}>Export to PDF</Button>
          </>
        )}
      >
        <p className={styles.hint}>
          {rows.length} container{rows.length === 1 ? '' : 's'}. A dash means that step has not happened yet.
        </p>
        {!rows.length ? (
          <EmptyState message="No containers for this selection" />
        ) : (
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <thead><tr>{HEAD.map((h) => <th key={h}>{h}</th>)}</tr></thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr key={`${r[1]}-${i}`}>
                    {r.map((v, ci) => <td key={ci}>{ci >= 6 && !v ? '—' : v}</td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </>
  );
}
