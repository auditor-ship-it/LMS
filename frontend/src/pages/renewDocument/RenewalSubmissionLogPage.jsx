import { useState } from 'react';
import { PageHeader, Card, Button, StatCard, DataGrid, renderCellValue } from '../../components/ui/index.js';
import { useAsync } from '../../hooks/useAsync.js';
import { usePermission } from '../../hooks/usePermission.js';
import { useAutoRefresh } from '../../hooks/useAutoRefresh.js';
import { invalidate } from '../../shared/dataBus.js';
import { apiErrorMessage } from '../../shared/auth/index.js';
import { fetchRenewalSubmissionLogPending, submitRenewalSubmissionLogDecision } from '../../services/renewDocument.service.js';
import { formatActionTimestamp } from '../../utils/formatDateTime.js';
import { ApprovalDecisionModal } from './ApprovalDecisionModal.jsx';
import styles from './RenewDocumentPage.module.css';

/**
 * Renewal Submission Log — explicit request 2026-12-03 (the SMPP case: a
 * container's Nov renewal Submit sat Pending approval, then got silently
 * overwritten when Dec's Submit reused the SAME single staging slot before
 * Pushpa decided Nov's — her Approval Pending page only ever shows whatever
 * CURRENTLY sits in that one slot, so Nov's own submission just vanished
 * with no trace).
 *
 * This page is additive, not a replacement: ApprovalPendingPage.jsx keeps
 * reading the ordinary single-slot draft exactly as before. This one reads
 * the append-only renewal_submission_log collection instead — every Submit
 * writes an entry here (completeDocStageFast) that is NEVER overwritten, so
 * a superseded submission (like Nov's) stays visible and independently
 * decidable here even after a newer one has taken over the live slot. See
 * expiry.service.js's getPendingRenewalSubmissionLog/
 * decideRenewalSubmissionLog for the full mechanics, including how approving
 * an entry detects whether it's still "live" (promotes into the real
 * Deployed columns either way, but only clears the ordinary Pending/
 * Approval Pending status if nothing newer has since overwritten the slot).
 */
export function RenewalSubmissionLogPage() {
  const { data, loading, error, reload } = useAsync(fetchRenewalSubmissionLogPending, []);
  // Same channel every other renewal action already invalidates on write —
  // a just-submitted renewal (or a decision made here) shows up everywhere
  // else without a manual refresh.
  useAutoRefresh('deployed-sheet', reload);
  const { canAct } = usePermission();
  // Same gate as the ordinary Approval Pending page — Pushpa (or whoever
  // Roles & Access grants this to) decides; everyone else sees the list
  // view-only, so a submitter can still see where their own request stands.
  const canApprove = canAct('renewApproval');

  const rows = data || [];

  const [decisionTarget, setDecisionTarget] = useState(null); // { id, containerNo, decision }
  const [decisionBusy, setDecisionBusy] = useState(false);
  const [decisionError, setDecisionError] = useState('');

  const openDecision = (item, decision) => {
    setDecisionError('');
    setDecisionTarget({ id: item.id, containerNo: item.containerNo, decision });
  };
  const handleDecisionSubmit = async (remarks) => {
    if (!decisionTarget) return;
    setDecisionBusy(true);
    setDecisionError('');
    try {
      const result = await submitRenewalSubmissionLogDecision(decisionTarget.id, decisionTarget.decision, remarks);
      if (result === 'ALREADY_DECIDED') setDecisionError('Already decided — refresh the list.');
      else {
        setDecisionTarget(null);
        await reload();
        invalidate('deployed-sheet');
      }
    } catch (e) {
      setDecisionError(apiErrorMessage(e));
    } finally {
      setDecisionBusy(false);
    }
  };

  const headers = [
    'Container No', 'Client Name', 'Submitted Date', 'Submitted By',
    'Renewed Date', 'Valid Till', 'Signed Copy', 'Other File',
    'PO No', 'PO File', 'PO Renew Date', 'PO Validity', 'PO Value', 'Agreement Value',
    'Billing Cycle', 'Remarks'
  ];

  return (
    <>
      <PageHeader
        title="Renewal Submission Log"
        subtitle="Every renewal Submit, kept even if a newer one later overwrote the same container's draft — so an earlier submission is never lost before it's decided"
        actions={<Button variant="secondary" size="sm" onClick={reload}>Refresh</Button>}
      />

      <div className={styles.kpiRow}>
        <StatCard
          icon="clock" label="Awaiting decision" value={rows.length} tint="info"
          footnote={rows.length > 0 ? "Includes any submission superseded by a newer one before it was decided" : undefined}
        />
      </div>

      <Card>
        <DataGrid
          className={styles.vTable}
          headers={headers}
          rows={rows}
          loading={loading}
          error={error}
          onRetry={reload}
          emptyMessage="No renewal submissions awaiting a decision"
          rowKey={(r) => r.id}
          renderRow={(item) => [
            <td key="cn">{item.containerNo || '—'}</td>,
            <td key="cl">{item.clientName || '—'}</td>,
            <td key="sd">{formatActionTimestamp(item.submittedAt) || '—'}</td>,
            <td key="sb">{item.submittedBy || '—'}</td>,
            <td key="rd">{item.renewedDate || '—'}</td>,
            <td key="vt">{item.validTill || '—'}</td>,
            <td key="sc">{renderCellValue(item.signedCopyUrl)}</td>,
            <td key="of">{renderCellValue(item.otherFileUrl)}</td>,
            <td key="pn">{item.poNo || '—'}</td>,
            <td key="pf">{renderCellValue(item.poFileUrl)}</td>,
            <td key="prd">{item.poRenewDate || '—'}</td>,
            <td key="pv">{item.poValidity || '—'}</td>,
            <td key="pval">{item.poValue || '—'}</td>,
            <td key="av">{item.agreementValue || '—'}</td>,
            <td key="bc">{item.billingCycle || '—'}</td>,
            <td key="rm">{item.remarks || '—'}</td>
          ]}
          renderActions={(item) => (
            canApprove ? (
              <div className={styles.approvalActions}>
                <Button size="sm" variant="primary" onClick={() => openDecision(item, 'approved')}>Approve</Button>
                <Button size="sm" variant="secondary" onClick={() => openDecision(item, 'rejected')}>Send Back</Button>
              </div>
            ) : <span className={styles.viewOnly}>View only</span>
          )}
        />
      </Card>

      <ApprovalDecisionModal
        open={!!decisionTarget}
        item={decisionTarget}
        decision={decisionTarget?.decision}
        submitting={decisionBusy}
        error={decisionError}
        onClose={() => setDecisionTarget(null)}
        onSubmit={handleDecisionSubmit}
      />
    </>
  );
}
