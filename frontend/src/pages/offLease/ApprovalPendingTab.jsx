import { useEffect, useMemo, useState } from 'react';
import { Button } from '../../components/ui/index.js';
import { useAsync } from '../../hooks/useAsync.js';
import { usePolling } from '../../hooks/usePolling.js';
import { usePermission } from '../../hooks/usePermission.js';
import { apiErrorMessage } from '../../shared/auth/index.js';
import { fetchRefunds, submitRefundApprovalDecision } from '../../services/refunds.service.js';
import { fetchInspectionApprovalQueue, decideInspectionApproval } from '../../services/offLease.service.js';
import { finalAmountOf } from '../../utils/inspectionApprovalAmount.js';
import { formatActionTimestamp } from '../../utils/formatDateTime.js';
import { runBulkApprove } from '../../utils/bulkApprove.js';
import styles from './ApprovalPendingTab.module.css';

/**
 * "Approval Pending" — request 2026-12-25 (layout copied from the reference
 * "Pending Approvals" panel the user supplied): ONE table holding the two
 * queues that pile up on a single approver —
 *   · Refunds · CEO Approval  (Stage 6C)
 *   · Inspection Approval     (Stage 4A, Akash)
 * with filter tiles on top, a checkbox per row, and bulk Approve.
 *
 * Bulk approve calls the SAME single-item endpoints the per-stage screens use,
 * one after another, so every server-side rule (permission, the stage's turn,
 * remarks, mails, Mongo-first writes) applies to each item exactly as before;
 * the result is reported per item. Inspection items are approved AS STORED
 * (Stage 4's estimates) — "Review" opens the item's own screen to edit first.
 * Reject / Send Back stay on those per-stage screens.
 */
const money = (n) => `₹${Number(n || 0).toLocaleString('en-IN')}`;

export function ApprovalPendingTab({ onCountChange, onOpenTab }) {
  const { canAct } = usePermission();
  const canCeo = canAct('refundsApprovalCeo');
  const canInsp = canAct('offleaseinspectionapproval');

  const refunds = useAsync(() => (canCeo ? fetchRefunds() : Promise.resolve({ data: [] })), [canCeo]);
  const insp = useAsync(() => (canInsp ? fetchInspectionApprovalQueue() : Promise.resolve({ data: [] })), [canInsp]);
  usePolling(() => { refunds.reload({ silent: true }); insp.reload({ silent: true }); });

  // One flat, uniform list; `type` drives the Level pill, the Review target and the approve call.
  const items = useMemo(() => {
    const out = [];
    if (canCeo) {
      for (const r of (refunds.data?.data || []).filter((x) => x.currentStage === 'ceo')) {
        out.push({
          id: `ceo-${r._rowNum}`, type: 'ceo', raw: r,
          title: r.vendorName || r.clientName || '—', sub: [r.containerNo, r.clientName].filter(Boolean).join(' · '),
          dept: r.department || 'Refund', billId: r.invoiceNumber || '—',
          when: r.timestamp || '', amount: Number(r.amountToPay) || 0
        });
      }
    }
    if (canInsp) {
      for (const r of (insp.data?.data || [])) {
        out.push({
          id: `insp-${r._rowNum}`, type: 'insp', raw: r,
          title: r.clientName || '—', sub: r.container,
          dept: 'Inspection', billId: r.leaseId || '—',
          when: r.tat?.startedAt ? formatActionTimestamp(r.tat.startedAt) : '',
          amount: (r.items || []).reduce((s, it) => s + (Number(finalAmountOf(it)) || 0), 0)
        });
      }
    }
    return out;
  }, [refunds.data, insp.data, canCeo, canInsp]);

  const ceoCount = items.filter((i) => i.type === 'ceo').length;
  const inspCount = items.filter((i) => i.type === 'insp').length;
  useEffect(() => { onCountChange?.(items.length); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [items.length]);

  const [filter, setFilter] = useState('all'); // all | ceo | insp
  const shown = filter === 'all' ? items : items.filter((i) => i.type === filter);
  // Switching the filter clears the ticks, so a row hidden by the filter can never be approved by accident.
  const switchFilter = (f) => { setFilter(f); setSelected(new Set()); setReport(null); };

  const [selected, setSelected] = useState(() => new Set());
  useEffect(() => { // drop selections that no longer exist after a reload
    setSelected((prev) => {
      const live = new Set(items.map((i) => i.id));
      const next = new Set([...prev].filter((k) => live.has(k)));
      return next.size === prev.size ? prev : next;
    });
  }, [items]);
  const toggle = (id) => setSelected((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const allShownSelected = shown.length > 0 && shown.every((i) => selected.has(i.id));
  const toggleAll = () => setSelected((p) => {
    const n = new Set(p);
    shown.forEach((i) => (allShownSelected ? n.delete(i.id) : n.add(i.id)));
    return n;
  });

  const [remarks, setRemarks] = useState('Approved');
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState('');
  const [report, setReport] = useState(null);
  const chosen = items.filter((i) => selected.has(i.id));

  const approveSelected = async () => {
    if (!chosen.length) return;
    if (chosen.some((i) => i.type === 'ceo') && !remarks.trim()) {
      setReport({ ok: 0, skipped: 0, failed: [{ id: '—', msg: 'Remarks are required for refund approvals.' }] });
      return;
    }
    if (!window.confirm(`Approve ${chosen.length} item(s) now?`)) return;
    setBusy(true);
    setReport(null);
    const out = await runBulkApprove(
      chosen.map((it) => ({ type: it.type, raw: it.raw, label: it.billId !== '—' ? it.billId : it.sub })),
      {
        remarks,
        errorMessage: apiErrorMessage,
        onProgress: (i, n) => setProgress(`Approving ${i} of ${n}…`),
        approveRefund: (r, rm) => submitRefundApprovalDecision({ rowNum: r._rowNum, stage: 'ceo', decision: 'approved', remarks: rm }),
        approveInspection: (r, rm) => decideInspectionApproval(r.container, 'Approved', rm, r.items, r._rowNum)
      }
    );
    setProgress('');
    setBusy(false);
    setReport(out);
    setSelected(new Set());
    await Promise.all([refunds.reload({ silent: true }), insp.reload({ silent: true })]);
  };

  if (!canCeo && !canInsp) {
    return <div className={styles.panel}><p style={{ margin: 8, fontSize: 13 }}>This tab lists the CEO refund approvals (Stage 6C) and the Inspection approvals (Stage 4A) waiting to be approved. Your login has neither permission — ask an admin to turn on <strong>Refunds: Approval (CEO)</strong> and/or <strong>Off-Lease Stage 4A: Inspection Approval (Akash)</strong> for you in Roles &amp; Access.</p></div>;
  }

  const loading = (canCeo && refunds.loading && !refunds.data) && (canInsp ? (insp.loading && !insp.data) : true) && !items.length;
  const failedLoad = refunds.error || insp.error;

  return (
    <div className={styles.panel}>
      <h3 className={styles.title}>
        <span aria-hidden="true">⏳</span> Pending Approvals <span className={styles.badge}>{items.length}</span>
      </h3>

      <div className={styles.tiles}>
        <button type="button" className={`${styles.tile} ${styles.tileAll} ${filter === 'all' ? styles.tileActive : ''}`} onClick={() => switchFilter('all')}>
          <span className={styles.num}>{items.length}</span><span className={styles.lbl}>All Pending</span>
        </button>
        {canCeo && (
          <button type="button" className={`${styles.tile} ${styles.tileCeo} ${filter === 'ceo' ? styles.tileActive : ''}`} onClick={() => switchFilter('ceo')}>
            <span className={styles.num}>{ceoCount}</span><span className={styles.lbl}>Refunds · CEO (6C)</span>
          </button>
        )}
        {canInsp && (
          <button type="button" className={`${styles.tile} ${styles.tileInsp} ${filter === 'insp' ? styles.tileActive : ''}`} onClick={() => switchFilter('insp')}>
            <span className={styles.num}>{inspCount}</span><span className={styles.lbl}>Inspection (4A)</span>
          </button>
        )}
      </div>

      {selected.size > 0 && (
        <div className={styles.bulkBar}>
          <span className={styles.bulkCount}>{chosen.length} selected</span>
          <input
            type="text" className={styles.remarks} value={remarks} disabled={busy}
            onChange={(e) => setRemarks(e.target.value)} placeholder="Remarks (required for refunds)"
          />
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => setSelected(new Set())}>Clear</Button>
          <Button size="sm" variant="primary" loading={busy} onClick={approveSelected}>Approve selected ({chosen.length})</Button>
          {progress && <span className={styles.bulkCount}>{progress}</span>}
        </div>
      )}

      {report && (
        <p className={`${styles.report} ${report.failed.length ? styles.reportBad : ''}`}>
          Approved {report.ok}{report.skipped ? ` · skipped ${report.skipped} (already decided or not this stage's turn)` : ''}{report.failed.length ? ` · failed ${report.failed.length}` : ''}.
          {report.failed.map((f, i) => <span key={i} style={{ display: 'block' }}>{f.id}: {f.msg}</span>)}
        </p>
      )}

      {loading ? <div className={styles.empty}>Loading…</div> : failedLoad && !items.length ? (
        <div className={styles.empty}>
          {apiErrorMessage(failedLoad)} <Button size="sm" variant="secondary" onClick={() => { refunds.reload(); insp.reload(); }}>Retry</Button>
        </div>
      ) : !shown.length ? (
        <div className={styles.empty}>Nothing waiting for approval 🎉</div>
      ) : (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th className={styles.chk}><input type="checkbox" checked={allShownSelected} onChange={toggleAll} aria-label="Select all" /></th>
                <th>Vendor / Report</th>
                <th className={styles.center}>Dept</th>
                <th>Bill ID</th>
                <th className={styles.center}>Submitted On</th>
                <th>Amount</th>
                <th className={styles.center}>Level</th>
                <th className={styles.center}>Action</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((i) => (
                <tr key={i.id}>
                  <td className={styles.chk}><input type="checkbox" checked={selected.has(i.id)} onChange={() => toggle(i.id)} aria-label={`Select ${i.sub}`} /></td>
                  <td className={styles.vendor}>{i.title}{i.sub && <span className={styles.vendorSub}>{i.sub}</span>}</td>
                  <td className={styles.center}>{i.dept}</td>
                  <td className={styles.billId}>{i.billId}</td>
                  <td className={`${styles.center} ${styles.when}`}>{i.when || '—'}</td>
                  <td className={styles.amount}>{money(i.amount)}</td>
                  <td className={styles.center}>
                    <span className={`${styles.pill} ${i.type === 'ceo' ? styles.pillCeo : styles.pillInsp}`}>{i.type === 'ceo' ? 'CEO · 6C' : 'Akash · 4A'}</span>
                  </td>
                  <td className={styles.center}>
                    <button type="button" className={styles.review} onClick={() => onOpenTab?.(i.type === 'ceo' ? 'sdRefundsCeo' : 'inspectionApproval')}>Review ⚙</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
