import { useState } from 'react';
import { Card, Button, EmptyState, ErrorState } from '../../components/ui/index.js';
import { SkeletonTable } from '../../components/ui/Skeleton.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { apiErrorMessage } from '../../shared/auth/index.js';
import { fetchInspectionApprovalQueue, decideInspectionApproval, fetchInspectionApprovalReviewLink } from '../../services/offLease.service.js';
import { renderCellValue } from '../../components/ui/CellValue.jsx';
import { EstimateSummaryTable } from './LookupResult.jsx';
import { finalAmountOf } from '../../utils/inspectionApprovalAmount.js';
import styles from './InspectionApprovalQueue.module.css';

/**
 * Stage 4A — Inspection Approval, explicit request 2026-12-02 ("stage 4 ke
 * baad stage 4A inspection approval stage add", then "same table and
 * inspection rahega, akash sir ek col aayega edit, fir yah amount bhi apna
 * daal sakte hai and add filed bhi kar sakt ehai"). Shows the SAME
 * Inspection/Machine Check points Stage 4 already submitted (item name +
 * status + original estimate, read-only) plus Akash's own editable amount
 * per point, a remark, and a free "+ Add item" row for anything the fixed
 * checklist has no column for. Akash is the sole approver (confirmed
 * explicitly) — Approve just moves on (NOT a hard gate on Stage 5, unlike
 * Stage 1A blocking Stage 2); Reject reopens Stage 4 for correction.
 */
export function InspectionApprovalQueue() {
  const { data, loading, error, reload } = useAsync(fetchInspectionApprovalQueue, []);
  const [openKey, setOpenKey] = useState(null);

  const rows = data?.data || [];

  return (
    <Card>
      {loading && <SkeletonTable columns={4} rows={6} />}
      {!loading && error && <ErrorState message={apiErrorMessage(error)} onRetry={reload} />}
      {!loading && !error && rows.length === 0 && (
        <EmptyState message="Nothing pending" hint="A container shows up here once Stage 4 (Inspection Checklist) is completed." />
      )}
      {!loading && !error && rows.length > 0 && (
        <div className={styles.list}>
          {rows.map((r) => (
            <InspectionApprovalRow
              key={r._rowNum}
              row={r}
              open={openKey === r._rowNum}
              onToggle={() => setOpenKey((k) => (k === r._rowNum ? null : r._rowNum))}
              onDone={() => { setOpenKey(null); reload(); }}
            />
          ))}
        </div>
      )}
    </Card>
  );
}

function InspectionApprovalRow({ row: r, open, onToggle, onDone }) {
  const [items, setItems] = useState(() => r.items.map((it) => ({ ...it })));
  const [remarks, setRemarks] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [linkBusy, setLinkBusy] = useState(false);
  const [linkCopied, setLinkCopied] = useState(false);

  const setItemField = (i, field, value) => setItems((prev) => prev.map((it, idx) => (idx === i ? { ...it, [field]: value } : it)));
  const addItem = () => setItems((prev) => [...prev, { section: 'Additional', item: '', status: '', originalEstimate: '', akashAmount: '', remark: '' }]);
  const removeItem = (i) => setItems((prev) => prev.filter((_, idx) => idx !== i));

  /* "Copy Review Link" — explicit request 2026-12-04 ("link kiya tho bina
     login password ke dirct woh open hoye and approval and edit kar skte
     hai"): a no-login link to this exact row's InspectionApprovalReviewPage,
     so Akash can act on it without an LMS session at all. */
  const copyReviewLink = async () => {
    setLinkBusy(true);
    setError('');
    setLinkCopied(false);
    try {
      const link = await fetchInspectionApprovalReviewLink(r.container, r._rowNum);
      await navigator.clipboard.writeText(link);
      setLinkCopied(true);
    } catch (e) {
      setError(apiErrorMessage(e));
    } finally {
      setLinkBusy(false);
    }
  };

  const decide = async (status) => {
    setBusy(true);
    setError('');
    try {
      const result = await decideInspectionApproval(r.container, status, remarks, items, r._rowNum);
      if (result === 'ALREADY_PROCESSED') { setError('This one was already decided.'); setBusy(false); return; }
      onDone();
    } catch (e) {
      setError(apiErrorMessage(e));
      setBusy(false);
    }
  };

  return (
    <div className={styles.row}>
      <button type="button" className={styles.rowHeader} onClick={onToggle}>
        <span className={styles.container}>{r.container}</span>
        <span className={styles.client}>{r.clientName}</span>
        <span className={styles.lease}>{r.leaseId}</span>
        {r.tat?.delayed && <span className={styles.delayed}>{r.tat.overdueBy} overdue</span>}
        <span className={styles.chevron}>{open ? '▲' : '▼'}</span>
      </button>

      {open && (
        <div className={styles.detail}>
          {/* Explicit follow-up 2026-12-02 ("yah bhi dikh na chhaiye hai
              yaha pe show hona chhaiye", pointing at the record page's own
              "Repair Estimate Summary" table) — the SAME component, fed
              Stage 4's own ORIGINAL figures (r.items, never the edited
              `items` state below), so Akash sees the exact familiar
              Section/Item/Condition/Remarks/Amount breakdown before editing
              anything. */}
          <EstimateSummaryTable totals={{
            // Only chargeable lines — same filter buildEstimateTotals itself
            // uses (amount > 0), so this matches the record page's own
            // "Repair Estimate Summary" row-for-row, not every "Good" point
            // the full editable table below still lists for Akash to review.
            lines: r.items
              .filter((it) => (Number(it.originalEstimate) || 0) > 0)
              .map((it) => ({ section: it.section, item: it.item, status: it.status, remark: it.remark, amount: Number(it.originalEstimate) || 0 })),
            total: r.items.reduce((sum, it) => sum + (Number(it.originalEstimate) || 0), 0)
          }}
          />

          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>Section</th>
                  <th>Item</th>
                  <th>Status</th>
                  <th>Original Estimate</th>
                  <th>Photo</th>
                  <th>Akash's Amount</th>
                  {/* Final Amount — see utils/inspectionApprovalAmount.js:
                      a blank approver cell keeps the inspector's estimate. */}
                  <th>Final Amount</th>
                  <th>Remark</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {items.map((it, i) => (
                  <tr key={i}>
                    <td>{it.section || '—'}</td>
                    <td>
                      {i < r.items.length
                        ? it.item
                        : <input type="text" value={it.item} onChange={(e) => setItemField(i, 'item', e.target.value)} placeholder="New item name" />}
                    </td>
                    <td>
                      {i < r.items.length
                        ? (() => {
                            const st = String(it.status).toLowerCase();
                            const tone = st === 'damage' ? styles.statusDamage : st === 'good' ? styles.statusGood : null;
                            return tone ? <span className={`${styles.statusPill} ${tone}`}>{it.status}</span> : (it.status || '—');
                          })()
                        : '—'}
                    </td>
                    <td>{it.originalEstimate || '—'}</td>
                    <td>{it.photo ? renderCellValue(it.photo) : '—'}</td>
                    <td>
                      <input type="number" step="0.01" value={it.akashAmount} onChange={(e) => setItemField(i, 'akashAmount', e.target.value)} onWheel={(e) => e.target.blur()} />
                    </td>
                    <td>{finalAmountOf(it)}</td>
                    <td>
                      <input type="text" value={it.remark} onChange={(e) => setItemField(i, 'remark', e.target.value)} />
                    </td>
                    <td>
                      {i >= r.items.length && (
                        <button type="button" className={styles.removeBtn} onClick={() => removeItem(i)} aria-label="Remove item">✕</button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <Button size="sm" variant="secondary" onClick={addItem}>+ Add item</Button>
            <Button size="sm" variant="secondary" loading={linkBusy} onClick={copyReviewLink}>
              {linkCopied ? 'Link copied!' : 'Copy Review Link (no login)'}
            </Button>
          </div>

          <label className={styles.field}>
            <span className={styles.label}>Remarks (optional)</span>
            <textarea rows={2} value={remarks} onChange={(e) => setRemarks(e.target.value)} />
          </label>

          {error && <p className={styles.error}>{error}</p>}

          <div className={styles.actions}>
            <Button variant="secondary" disabled={busy} onClick={() => decide('Rejected')}>Reject — send back to Stage 4</Button>
            <Button variant="primary" loading={busy} onClick={() => decide('Approved')}>Approve</Button>
          </div>
        </div>
      )}
    </div>
  );
}
