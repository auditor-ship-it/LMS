import { useEffect, useRef, useState } from 'react';
import * as XLSX from 'xlsx';
import { PageHeader, Card, Button, Select, ErrorState } from '../../components/ui/index.js';
import { SkeletonTable } from '../../components/ui/Skeleton.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { getMonthlyReport } from '../../api/monthlyReport.api.js';
import { DeployedTab } from './DeployedTab.jsx';
import { OffLeaseTab } from './OffLeaseTab.jsx';
import { AgreementTab } from './AgreementTab.jsx';
import { TransportTab } from './TransportTab.jsx';
import styles from './MonthlyReportPage.module.css';

/**
 * Monthly Report (request 2026-12-31): one page, four tabs — Deployed Summary,
 * Renewal / Expiry, Off-Lease, Agreement Status. One call returns every tab for
 * the chosen month, so switching tabs is instant. Counts only: no rates,
 * amounts or PO values appear anywhere on this page.
 */
const TABS = [
  { key: 'deployed', label: 'Deployed Summary' },
  { key: 'renewal', label: 'Renewal / Expiry' },
  { key: 'offLease', label: 'Off-Lease' },
  { key: 'agreement', label: 'Agreement and PO Renewal' },
  { key: 'transport', label: 'Transportation' }
];

const dash = (v) => (v === '' || v === null || v === undefined ? '—' : v);

function Kpi({ label, value, tone }) {
  const t = tone === 'warn' ? styles.kpiWarn : tone === 'bad' ? styles.kpiBad : tone === 'good' ? styles.kpiGood : '';
  return (
    <div className={`${styles.kpi} ${t}`}>
      <div className={styles.kpiLabel}>{label}</div>
      <div className={styles.kpiValue}>{value}</div>
    </div>
  );
}

function Table({ head, rows, numericFrom = -1, activeRow = -1, empty = 'Nothing for this month.' }) {
  if (!rows.length) return <div className={styles.tableWrap}><div className={styles.empty}>{empty}</div></div>;
  return (
    <div className={styles.tableWrap}>
      <table className={styles.table}>
        <thead>
          <tr>{head.map((h, i) => <th key={h} className={numericFrom >= 0 && i >= numericFrom ? styles.num : ''}>{h}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((r, ri) => (
            <tr key={ri} className={ri === activeRow ? styles.rowActive : ''}>
              {r.map((c, ci) => <td key={ci} className={numericFrom >= 0 && ci >= numericFrom ? styles.num : ''}>{c}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const statusTone = (s) => (/renewed|approved/i.test(s) ? styles.pillGood : /sent back|not started/i.test(s) ? styles.pillBad : styles.pillWarn);

/* Each tab builds its table once; the same arrays feed the screen and the Excel file. */
function buildTab(key, data) {
  if (key === 'deployed') {
    const rows = data.deployed.rows;
    return {
      kpis: null,
      sections: [{
        title: 'Deployed containers, month by month',
        hint: 'Opening + Net + Final Billing = Closing. The full type and size breakdown is on the Deployed Summary page.',
        head: ['Month', 'Opening', 'Addition', 'Deletion', 'Net', 'Final Billing (Off-Lease)', 'Closing'],
        rows: rows.map((r) => [r.month, r.opening.total, r.addition.total, r.deletion.total, r.net.total, r.finalBilling.total, r.closing.total]),
        numericFrom: 1,
        active: rows.findIndex((r) => r.month === data.monthLabel)
      }]
    };
  }
  if (key === 'renewal') {
    const s = data.renewal.summary || {};
    return {
      kpis: [
        ['Expiring this month', s.expiring], ['Not started', s.notStarted, 'bad'], ['Pending approval', s.pending, 'warn'],
        ['Sent back', s.sentBack, 'bad'], ['Renewed', s.renewed, 'good'],
        ['Renewals approved this month', s.renewedInMonth, 'good'], ['Expired earlier, still deployed', s.overdueEarlier, 'bad']
      ],
      sections: [{
        title: `Contracts expiring in ${data.monthLabel}`,
        hint: `Status as on ${data.renewal.asOn || ''} (month end). "Days left" counts from that date; a negative number means already expired.`,
        head: ['Container', 'Customer', 'Type', 'Size', 'Location', 'Sale Person', 'Agreement Valid Upto', 'PO Validity', 'Days left', 'Renewal status', 'Submitted', 'Approver'],
        rows: data.renewal.rows.map((r) => [r.container, r.customer, dash(r.type), dash(r.size), dash(r.location), dash(r.salePerson), r.validUpto, dash(r.poValidity), r.daysLeft, r.status, dash(r.submitted), dash(r.approver)]),
        pillCol: 9
      }]
    };
  }
  if (key === 'offLease') {
    const ms = data.offLease.milestones;
    return {
      kpis: null,
      sections: [
        {
          title: 'Off-Lease activity, month by month',
          hint: 'Each column counts the containers that reached that step in the month (by the date the step was completed).',
          head: ['Month', ...ms.map((m) => m.label)],
          rows: data.offLease.trend.map((t) => [t.month, ...ms.map((m) => t[m.key])]),
          numericFrom: 1,
          active: data.offLease.trend.findIndex((t) => t.month === data.monthLabel)
        },
        {
          title: `Containers intimated in ${data.monthLabel}`,
          hint: 'Where each one stands today — a blank means that step has not happened yet.',
          head: ['Off-Lease ID', 'Container', 'Client', 'Size', 'Type', 'Location', ...ms.map((m) => m.label)],
          rows: data.offLease.rows.map((r) => [r.leaseId, r.container, r.client, dash(r.size), dash(r.type), dash(r.location), ...ms.map((m) => dash(r[m.key]))])
        }
      ]
    };
  }
  const snap = data.agreement.snapshot || {};
  return {
    kpis: [
      ['Deployed containers', snap.deployed], ['Agreement valid (30+ days)', snap.valid, 'good'],
      ['Expiring within 30 days', snap.expiring30, 'warn'], ['Expired', snap.expired, 'bad'], ['No valid-upto date', snap.noDate, 'warn']
    ],
    sections: [
      {
        title: 'Renewal submissions, month by month',
        hint: 'By the month each renewal was submitted.',
        head: ['Month', 'Submitted', 'Approved', 'Pending approval', 'Sent back'],
        rows: data.agreement.trend.map((t) => [t.month, t.submitted, t.approved, t.pending, t.sentBack]),
        numericFrom: 1,
        active: data.agreement.trend.findIndex((t) => t.month === data.monthLabel)
      },
      {
        title: `Renewals submitted in ${data.monthLabel}`,
        head: ['Container', 'Customer', 'Sale Person', 'Submitted', 'Submitted by', 'Status', 'Decided on', 'Approver', 'New valid upto', 'Billing cycle'],
        rows: data.agreement.rows.map((r) => [r.container, r.customer, dash(r.salePerson), r.submitted, dash(r.submittedBy), r.status, dash(r.approvalDate), dash(r.approver), dash(r.newValidUpto), dash(r.billingCycle)]),
        pillCol: 5
      }
    ]
  };
}

function exportTab(tab, data, built) {
  const wb = XLSX.utils.book_new();
  built.sections.forEach((s, i) => {
    const aoa = [[s.title], [], s.head, ...s.rows];
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    XLSX.utils.book_append_sheet(wb, ws, `${i + 1} ${s.title}`.replace(/[\\/?*[\]:]/g, ' ').slice(0, 31));
  });
  XLSX.writeFile(wb, `Monthly-Report-${tab.label.replace(/[^A-Za-z]+/g, '-')}-${data.month}.xlsx`);
}

export function MonthlyReportPage({ isActive = true }) {
  const [month, setMonth] = useState('');
  const [tabKey, setTabKey] = useState('deployed');
  const { data, loading, error, reload } = useAsync(() => getMonthlyReport(month), [month]);

  /* The page stays mounted when you leave it (KeepAlivePages), so a month picked
     earlier would still be showing the next time you come back. Each time it is
     opened again it goes back to the CURRENT month (the default), freshly loaded —
     the filter can still be changed from there. */
  const wasActive = useRef(isActive);
  useEffect(() => {
    if (isActive && !wasActive.current) {
      if (month !== '') setMonth(''); else reload({ silent: true });
    }
    wasActive.current = isActive;
  // eslint-disable-next-line react-hooks/exhaustive-deps -- only the activation edge matters
  }, [isActive]);

  const tab = TABS.find((t) => t.key === tabKey);
  const built = data && tabKey !== 'transport' ? buildTab(tabKey, data) : null;

  return (
    <>
      <PageHeader
        title="Monthly Report"
        subtitle="Deployed, renewal / expiry, off-lease, agreement and PO renewal and transportation — month by month"
        actions={(
          <>
            <Button variant="secondary" onClick={() => reload()}>Refresh</Button>
            {built && tabKey === 'renewal' && <Button variant="secondary" onClick={() => exportTab(tab, data, built)}>Download Excel</Button>}
          </>
        )}
      />

      <div className={styles.toolbar}>
        <span className={styles.monthLabel}>Month</span>
        <Select
          ariaLabel="Month"
          value={data?.month || month}
          onChange={(v) => setMonth(v)}
          options={(data?.months || []).map((m) => ({ value: m.key, label: m.label }))}
          placeholder="Current month"
        />
      </div>

      <div className={styles.tabs} role="tablist">
        {TABS.map((t) => (
          <button
            key={t.key}
            type="button"
            role="tab"
            aria-selected={tabKey === t.key}
            className={`${styles.tab} ${tabKey === t.key ? styles.tabActive : ''}`}
            onClick={() => setTabKey(t.key)}
          >
            {t.label}
          </button>
        ))}
      </div>

      {error && <ErrorState message={error} onRetry={() => reload()} />}
      {loading && !data && <Card><SkeletonTable rows={8} cols={6} /></Card>}

      {data && tabKey === 'deployed' && <DeployedTab data={data} />}
      {data && tabKey === 'offLease' && <OffLeaseTab data={data} />}
      {data && tabKey === 'agreement' && <AgreementTab data={data} />}
      {data && tabKey === 'transport' && <TransportTab data={data} />}
      {built && tabKey === 'renewal' && (
        <>
          {built.kpis && (
            <div className={styles.kpis}>
              {built.kpis.map(([label, value, tone]) => <Kpi key={label} label={label} value={value ?? 0} tone={tone} />)}
            </div>
          )}
          {built.sections.map((s) => (
            <section key={s.title}>
              <h3 className={styles.sectionTitle}>{s.title}</h3>
              {s.hint && <p className={styles.hint}>{s.hint}</p>}
              <Table
                head={s.head}
                numericFrom={s.numericFrom}
                activeRow={s.active ?? -1}
                rows={s.pillCol != null
                  ? s.rows.map((r) => r.map((c, ci) => (ci === s.pillCol ? <span className={`${styles.pill} ${statusTone(String(c))}`}>{c}</span> : c)))
                  : s.rows}
              />
            </section>
          ))}
        </>
      )}
    </>
  );
}
