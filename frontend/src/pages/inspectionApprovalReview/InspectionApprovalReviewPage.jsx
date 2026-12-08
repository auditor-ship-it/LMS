import { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { PageHeader, Card, Button, LoadingState, ErrorState } from '../../components/ui/index.js';
import { apiErrorMessage } from '../../shared/auth/index.js';
import { renderCellValue } from '../../components/ui/CellValue.jsx';
import { EstimateSummaryTable } from '../offLease/LookupResult.jsx';
import { fetchInspectionApprovalReviewEntry, decideInspectionApprovalViaReview } from '../../services/offLease.service.js';
import { finalAmountOf } from '../../utils/inspectionApprovalAmount.js';
import inspStyles from '../offLease/InspectionApprovalQueue.module.css';
import refundReviewStyles from '../refundReview/RefundReviewPage.module.css';
import wrapStyles from '../sso/EmbedShell.module.css';

/**
 * No-login Stage 4A (Inspection Approval) review — explicit request
 * 2026-12-04 ("link kiya tho bina login password ke dirct woh open hoye
 * and approval and edit kar skte hai"). Reached only via a signed
 * ?rowNum=&containerNo=&token= link minted by offlease.service.js's
 * _mintInspectionApprovalReviewLink (surfaced from the real InspectionApprovalQueue
 * page's own "Copy Review Link" button) — same no-session posture as
 * /refund-review: standalone, no AppShell/sidebar, mounted outside
 * <RequireAuth> in App.jsx, the token itself is the credential.
 */
export function InspectionApprovalReviewPage() {
  const [searchParams] = useSearchParams();
  const rowNum = Number(searchParams.get('rowNum'));
  const containerNo = searchParams.get('containerNo');
  const token = searchParams.get('token');

  const [entry, setEntry] = useState(null);
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  /* A 403 here means the token itself did not verify. Re-sending the same
     token can only fail the same way, so the Retry button is withheld —
     explicit report 2026-12-08, with two identical 403s in the console from
     one page and one Retry. Every other failure (network, 5xx, the Mongo
     mirror briefly missing the row) IS worth retrying, so the button stays
     for those. */
  const [tokenRejected, setTokenRejected] = useState(false);

  const load = useCallback(async () => {
    if (!rowNum || !containerNo || !token) {
      setError('This link is missing required information.');
      setLoading(false);
      return;
    }
    setLoading(true);
    setError('');
    setTokenRejected(false);
    try {
      const res = await fetchInspectionApprovalReviewEntry({ rowNum, containerNo, token });
      setEntry(res.entry);
      setItems(res.entry.items.map((it) => ({ ...it })));
    } catch (e) {
      setTokenRejected(e?.response?.status === 403);
      setError(apiErrorMessage(e));
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rowNum, containerNo, token]);

  useEffect(() => { load(); }, [load]);

  const [remarks, setRemarks] = useState('');
  const [busyDecision, setBusyDecision] = useState(null); // 'Approved' | 'Rejected' | null
  const [decisionError, setDecisionError] = useState('');
  const [done, setDone] = useState(null);

  const setItemField = (i, field, value) => setItems((prev) => prev.map((it, idx) => (idx === i ? { ...it, [field]: value } : it)));
  const addItem = () => setItems((prev) => [...prev, { section: 'Additional', item: '', status: '', originalEstimate: '', akashAmount: '', remark: '' }]);
  const removeItem = (i) => setItems((prev) => prev.filter((_, idx) => idx !== i));

  const submitDecision = async (status) => {
    setBusyDecision(status);
    setDecisionError('');
    try {
      const result = await decideInspectionApprovalViaReview({ rowNum, containerNo, token, status, remarks, items });
      if (result === 'ALREADY_PROCESSED') {
        setDecisionError('This one was already decided — reload and check.');
      } else {
        setDone(status);
      }
    } catch (e) {
      setDecisionError(apiErrorMessage(e));
    } finally {
      setBusyDecision(null);
    }
  };

  const alreadyDecided = entry && entry.status !== '';

  return (
    <div className={wrapStyles.wrap}>
      <PageHeader title="Inspection Approval Review" subtitle="Stage 4A" />

      {loading && <LoadingState label="Loading…" />}
      {!loading && error && <ErrorState message={error} onRetry={tokenRejected ? undefined : load} />}

      {!loading && !error && entry && (
        <Card title={`Container ${entry.container || containerNo}`}>
          {alreadyDecided ? (
            <p className={refundReviewStyles.sectionLabel} style={{ textTransform: 'none', letterSpacing: 0 }}>
              This container was already decided ({entry.status}). You can close this page.
            </p>
          ) : done ? (
            <p className={refundReviewStyles.sectionLabel} style={{ textTransform: 'none', letterSpacing: 0 }}>
              You {done === 'Approved' ? 'approved' : 'sent back'} this container. You can close this page.
            </p>
          ) : (
            <>
              <div className={refundReviewStyles.hero}>
                <div className={refundReviewStyles.heroMain}>
                  <span className={refundReviewStyles.heroContainer}>{entry.container}</span>
                  <span className={refundReviewStyles.heroClient}>{entry.clientName}</span>
                </div>
                <span className={refundReviewStyles.heroLeaseId}>{entry.leaseId || '—'}</span>
              </div>

              <EstimateSummaryTable totals={{
                lines: entry.items
                  .filter((it) => (Number(it.originalEstimate) || 0) > 0)
                  .map((it) => ({ section: it.section, item: it.item, status: it.status, remark: it.remark, amount: Number(it.originalEstimate) || 0 })),
                total: entry.items.reduce((sum, it) => sum + (Number(it.originalEstimate) || 0), 0)
              }}
              />

              <div className={inspStyles.tableWrap}>
                <table className={inspStyles.table}>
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
                          {i < entry.items.length
                            ? it.item
                            : <input type="text" value={it.item} onChange={(e) => setItemField(i, 'item', e.target.value)} placeholder="New item name" />}
                        </td>
                        <td>
                          {i < entry.items.length
                            ? (() => {
                                const st = String(it.status).toLowerCase();
                                const tone = st === 'damage' ? inspStyles.statusDamage : st === 'good' ? inspStyles.statusGood : null;
                                return tone ? <span className={`${inspStyles.statusPill} ${tone}`}>{it.status}</span> : (it.status || '—');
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
                          {i >= entry.items.length && (
                            <button type="button" className={inspStyles.removeBtn} onClick={() => removeItem(i)} aria-label="Remove item">✕</button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <Button size="sm" variant="secondary" onClick={addItem}>+ Add item</Button>

              <label className={refundReviewStyles.remarksField}>
                <span className={inspStyles.label}>Remarks (optional)</span>
                <textarea value={remarks} onChange={(e) => setRemarks(e.target.value)} rows={3} />
              </label>

              {decisionError && <p className={inspStyles.error}>{decisionError}</p>}

              <div className={inspStyles.actions} style={{ marginTop: 14 }}>
                <Button variant="secondary" loading={busyDecision === 'Rejected'} disabled={!!busyDecision} onClick={() => submitDecision('Rejected')}>Reject — send back to Stage 4</Button>
                <Button variant="primary" loading={busyDecision === 'Approved'} disabled={!!busyDecision} onClick={() => submitDecision('Approved')}>Approve</Button>
              </div>
            </>
          )}
        </Card>
      )}
    </div>
  );
}
