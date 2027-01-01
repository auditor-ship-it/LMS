import { useState } from 'react';
import * as XLSX from 'xlsx';
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import { Card, Button, EmptyState } from '../../components/ui/index.js';
import styles from './MonthlyReportPage.module.css';

/**
 * Transportation tab (request 2027-01-01, layout of the Crystal app's
 * Transportation Billing Report): every Delivery Order created in the chosen
 * month, one row per container, with the transporter, vehicle and LR number.
 * The summary numbers open their own list; Excel / PDF download. No freight,
 * billed or outstanding amounts anywhere. Invoice No is not here — no sheet the
 * LMS reads carries it.
 */
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const shortMonth = (key) => { const [y, m] = String(key).split('-').map(Number); return `${MON[(m || 1) - 1]}'${String(y).slice(-2)}`; };

const HEAD = ['S.No', 'Month', 'DO No', 'DO Date', 'Quot. No', 'Client', 'Transporter', 'Movement', 'Route', 'Container', 'Size / Type', 'Vehicle', 'LR No', 'Status'];
const toRow = (r, i) => [i + 1, r.month, r.doNo, r.doDate, r.quotNo, r.client, r.transporter, r.movement, r.route, r.container, r.sizeType, r.vehicle, r.lrNo, r.status];
const plain = (v) => (v === null || v === undefined ? '' : String(v));
const statusTone = (s) => (s === 'Delivered' ? styles.pillGood : s === 'DO created' ? styles.pillBad : styles.pillWarn);

/* Filter keys: 'all', 'm:<movement>', 's:<status>'. */
const STATUS_LINES = [
  ['s:Delivered', 'Delivered (Stage 10 done)'],
  ['s:Vehicle placed', 'Vehicle placed, not yet delivered (Stage 9 done)'],
  ['s:DO created', 'Awaiting vehicle (DO created only)']
];
const keep = (key) => (r) => (key === 'all' ? true : key.startsWith('m:') ? r.movement === key.slice(2) : r.status === key.slice(2));

export function TransportTab({ data }) {
  const [category, setCategory] = useState('all');
  const all = data.transport?.rows || [];
  const movements = data.transport?.movements || [];
  const count = (key) => all.filter(keep(key)).length;
  const list = all.filter(keep(category));
  const rows = list.map(toRow);
  const mon = shortMonth(data.month);

  const lines = [
    [`Total Delivery Orders created in ${mon}`, 'all', true],
    ...movements.map((m) => [`${m} movement`, `m:${m}`, false]),
    ...STATUS_LINES.map(([k, label]) => [label, k, false])
  ];
  const labelOf = (key) => lines.find((l) => l[1] === key)?.[0] || key;
  const title = `${data.monthLabel} — ${category === 'all' ? 'All Delivery Orders' : labelOf(category)}`;
  const stamp = `${data.monthLabel.replace(' ', '-')}-Transportation-${category.replace(/[^A-Za-z]+/g, '-')}`;

  const excel = () => {
    const wb = XLSX.utils.book_new();
    const sum = XLSX.utils.aoa_to_sheet([[`Transportation — ${data.monthLabel}`], ...lines.map(([label, key]) => [label, count(key)])]);
    sum['!cols'] = [{ wch: 52 }, { wch: 10 }];
    XLSX.utils.book_append_sheet(wb, sum, 'Summary');
    const sheet = XLSX.utils.aoa_to_sheet([HEAD, ...rows.map((r) => r.map(plain))]);
    sheet['!cols'] = HEAD.map((h) => ({ wch: Math.max(12, h.length + 2) }));
    XLSX.utils.book_append_sheet(wb, sheet, 'Delivery Orders');
    XLSX.writeFile(wb, `${stamp}.xlsx`);
  };

  const pdf = () => {
    const doc = new jsPDF({ orientation: 'landscape' });
    doc.setFontSize(13);
    doc.text(`Transportation — ${data.monthLabel}`, 14, 15);
    autoTable(doc, {
      startY: 21,
      head: [[{ content: 'Summary', colSpan: 2 }]],
      body: lines.map(([label, key]) => [label, String(count(key))]),
      theme: 'grid',
      styles: { fontSize: 9 },
      headStyles: { fillColor: [241, 244, 249], textColor: [15, 23, 42], fontStyle: 'bold' },
      columnStyles: { 0: { cellWidth: 95 }, 1: { halign: 'right', fontStyle: 'bold', cellWidth: 20 } },
      margin: { left: 14 },
      tableWidth: 115
    });
    doc.addPage();
    doc.setFontSize(13);
    doc.text(`Delivery Orders — ${title}`, 14, 15);
    autoTable(doc, {
      startY: 21,
      head: [HEAD],
      body: rows.map((r) => r.map(plain)),
      styles: { fontSize: 6.5, cellPadding: 1.3, overflow: 'linebreak' },
      headStyles: { fillColor: [5, 35, 121] },
      margin: { left: 8, right: 8 }
    });
    doc.save(`${stamp}.pdf`);
  };

  return (
    <>
      <div className={styles.summaryBox}>
        <table className={styles.summaryTable}>
          <thead><tr><th colSpan={2}>Transportation — {data.monthLabel}</th></tr></thead>
          <tbody>
            {lines.map(([label, key, bold]) => (
              <tr key={key} className={category === key ? styles.sumPicked : ''}>
                <td className={bold ? styles.sumBoldLabel : ''}>{label}</td>
                <td className={styles.sumValue}>
                  <button type="button" className={styles.linkBtn} title="Show these Delivery Orders" onClick={() => setCategory(key)}>{count(key)}</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className={styles.hint} style={{ maxWidth: 520, marginTop: 8 }}>One row per container. A Delivery Order is counted in the month its DO was created.</p>
      </div>

      <Card
        title={title}
        actions={(
          <>
            <Button variant="secondary" size="sm" onClick={excel} disabled={!rows.length}>Export to Excel</Button>
            <Button variant="secondary" size="sm" onClick={pdf} disabled={!rows.length}>Export to PDF</Button>
          </>
        )}
      >
        <p className={styles.hint}>{rows.length} Delivery Order{rows.length === 1 ? '' : 's'} in {data.monthLabel}.</p>
        {!rows.length ? (
          <EmptyState message="No Delivery Orders for this month and selection" />
        ) : (
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <thead><tr>{HEAD.map((h) => <th key={h}>{h}</th>)}</tr></thead>
              <tbody>
                {list.map((r, i) => (
                  <tr key={`${r.doNo}-${r.container}-${i}`}>
                    {toRow(r, i).map((v, ci) => (
                      <td key={ci}>
                        {ci === 13 ? <span className={`${styles.pill} ${statusTone(v)}`}>{v}</span> : (v === '' || v === null || v === undefined ? '—' : v)}
                      </td>
                    ))}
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
