import { useState } from 'react';
import * as XLSX from 'xlsx';
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import { Card, Button, EmptyState } from '../../components/ui/index.js';
import styles from './MonthlyReportPage.module.css';

/**
 * Agreement and PO Renewal tab (request 2026-12-31): the renewals submitted in the
 * chosen month — Renewal Total, Pending Approval, Approved (and Sent Back, so
 * the three add up) — and the data behind whichever card is selected, with
 * Excel / PDF download. No rates, amounts or PO values.
 */
const CARDS = [
  { key: 'all', label: 'Renewal Total' },
  { key: 'agreement', label: 'Agreement Renewals' },
  { key: 'po', label: 'PO Renewals' },
  { key: 'Pending approval', label: 'Pending Approval', tone: 'warn' },
  { key: 'Approved', label: 'Approved', tone: 'good' },
  { key: 'Sent back', label: 'Sent Back', tone: 'bad' }
];
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const shortMonth = (key) => { const [y, m] = String(key).split('-').map(Number); return `${MON[(m || 1) - 1]}'${String(y).slice(-2)}`; };
const cardLabel = (k) => CARDS.find((c) => c.key === k)?.label || k;

const HEAD = ['Container', 'Customer', 'Sale Person', 'Submitted', 'Submitted by', 'Renewal of', 'Status', 'Decided on', 'Approver', 'Agreement valid upto', 'PO validity', 'Billing cycle'];
const toRow = (r) => [r.container, r.customer, r.salePerson, r.submitted, r.submittedBy, r.renews, r.status, r.approvalDate, r.approver, r.agreementValidUpto, r.poValidity, r.billingCycle];
const plain = (v) => (v === null || v === undefined ? '' : String(v));
const toneClass = (s) => (s === 'Approved' ? styles.pillGood : s === 'Sent back' ? styles.pillBad : styles.pillWarn);

export function AgreementTab({ data }) {
  const [category, setCategory] = useState('all');
  const all = data.agreement.rows || [];
  const keep = (key) => (r) => (key === 'all' ? true : key === 'agreement' ? r.hasAgreement : key === 'po' ? r.hasPo : r.status === key);
  const count = (key) => all.filter(keep(key)).length;
  const list = all.filter(keep(category));
  const rows = list.map(toRow);
  const title = `${data.monthLabel} — ${cardLabel(category)}`;
  const mon = shortMonth(data.month);
  /* Same boxed layout as the Deployed Summary table: the total, then what is
     still pending / sent back, then the approved figure. Every number opens its list. */
  const summary = [
    [`Total renewals submitted in ${mon}`, count('all'), 'all', true],
    ['Agreement renewals', count('agreement'), 'agreement', false],
    ['PO renewals', count('po'), 'po', false],
    ['Pending approval', count('Pending approval'), 'Pending approval', false],
    ['Sent back', count('Sent back'), 'Sent back', false],
    [`Total approved in ${mon}`, count('Approved'), 'Approved', true]
  ];
  const stamp = `${data.monthLabel.replace(' ', '-')}-Renewals-${cardLabel(category).replace(/[^A-Za-z]+/g, '-')}`;

  const excel = () => {
    const wb = XLSX.utils.book_new();
    const sum = XLSX.utils.aoa_to_sheet([[`Renewals submitted — ${data.monthLabel}`], ...CARDS.map((c) => [c.label, count(c.key)])]);
    sum['!cols'] = [{ wch: 24 }, { wch: 10 }];
    XLSX.utils.book_append_sheet(wb, sum, 'Summary');
    const sheet = XLSX.utils.aoa_to_sheet([HEAD, ...rows.map((r) => r.map(plain))]);
    sheet['!cols'] = HEAD.map((h) => ({ wch: Math.max(14, h.length + 2) }));
    XLSX.utils.book_append_sheet(wb, sheet, cardLabel(category).slice(0, 31));
    XLSX.writeFile(wb, `${stamp}.xlsx`);
  };

  const pdf = () => {
    const doc = new jsPDF({ orientation: 'landscape' });
    doc.setFontSize(13);
    doc.text(`Renewals submitted — ${data.monthLabel}`, 14, 15);
    autoTable(doc, {
      startY: 21,
      head: [[{ content: 'Renewal summary', colSpan: 2 }]],
      body: CARDS.map((c) => [c.label, String(count(c.key))]),
      theme: 'grid',
      styles: { fontSize: 9 },
      headStyles: { fillColor: [241, 244, 249], textColor: [15, 23, 42], fontStyle: 'bold' },
      columnStyles: { 0: { cellWidth: 50 }, 1: { halign: 'right', fontStyle: 'bold', cellWidth: 20 } },
      margin: { left: 14 },
      tableWidth: 70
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

  return (
    <>
      <div className={styles.summaryBox}>
        <table className={styles.summaryTable}>
          <thead><tr><th colSpan={2}>Agreement and PO Renewal — {data.monthLabel}</th></tr></thead>
          <tbody>
            {summary.map(([label, value, key, bold]) => (
              <tr key={key} className={category === key ? styles.sumPicked : ''}>
                <td className={bold ? styles.sumBoldLabel : ''}>{label}</td>
                <td className={styles.sumValue}>
                  <button type="button" className={styles.linkBtn} title="Show these renewals" onClick={() => setCategory(key)}>{value}</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className={styles.hint} style={{ maxWidth: 520, marginTop: 8 }}>A renewal can cover the agreement, the PO, or both, so Agreement + PO can add up to more than the total.</p>
      </div>

      <div className={styles.kpis}>
        {CARDS.map((c) => {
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
              <div className={styles.kpiValue}>{count(c.key)}</div>
            </button>
          );
        })}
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
        <p className={styles.hint}>
          {rows.length} renewal{rows.length === 1 ? '' : 's'} submitted in {data.monthLabel}
          {category === 'all' ? '.' : ` — ${cardLabel(category).toLowerCase()}.`}
        </p>
        {!rows.length ? (
          <EmptyState message="No renewals for this month and selection" />
        ) : (
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <thead><tr>{HEAD.map((h) => <th key={h}>{h}</th>)}</tr></thead>
              <tbody>
                {list.map((r, i) => (
                  <tr key={`${r.container}-${i}`}>
                    {toRow(r).map((v, ci) => (
                      <td key={ci}>
                        {ci === 6 ? <span className={`${styles.pill} ${toneClass(v)}`}>{v}</span> : (v || '—')}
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
