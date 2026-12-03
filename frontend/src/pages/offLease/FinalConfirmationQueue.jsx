import { useMemo, useState } from 'react';
import { Card, Button, EmptyState, ErrorState } from '../../components/ui/index.js';
import { SkeletonTable } from '../../components/ui/Skeleton.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { apiErrorMessage } from '../../shared/auth/index.js';
import { fetchFinalConfirmationQueue, decideFinalConfirmation } from '../../services/offLease.service.js';
import styles from './InspectionApprovalQueue.module.css';

/**
 * Stage 4.5 — Final Confirmation, explicit request 2026-12-03 ("stage 4A
 * approval then stage 4.5 for final conformation for client"). An internal
 * team member confirms the final (Akash-approved) damage figure WITH the
 * client themselves (phone/email/WhatsApp, outside this app — confirmed
 * explicitly, no client-facing link) and records the outcome here.
 *
 * Two tabs inside this one stage (confirmed explicitly — not two separate
 * dashboard cards): "Final Confirmation" (still pending, actionable) and
 * "Send Back Pending" (client didn't confirm, Stage 4A reopened for Akash
 * — a read-only tracking view, since the actual correction happens on the
 * Stage 4A queue, not here; it moves itself back to Final Confirmation once
 * Akash re-approves).
 */
export function FinalConfirmationQueue() {
  const { data, loading, error, reload } = useAsync(fetchFinalConfirmationQueue, []);
  const [tab, setTab] = useState('pending');
  const [openKey, setOpenKey] = useState(null);

  const rows = data?.data || [];
  const pending = useMemo(() => rows.filter((r) => r.status === ''), [rows]);
  const sentBack = useMemo(() => rows.filter((r) => r.status === 'Sent Back'), [rows]);
  const shown = tab === 'pending' ? pending : sentBack;

  return (
    <Card>
      <div className={styles.list} style={{ marginBottom: 10 }}>
        <div style={{ display: 'flex', gap: 6 }}>
          <Button size="sm" variant={tab === 'pending' ? 'primary' : 'secondary'} onClick={() => setTab('pending')}>
            Final Confirmation ({pending.length})
          </Button>
          <Button size="sm" variant={tab === 'sentBack' ? 'primary' : 'secondary'} onClick={() => setTab('sentBack')}>
            Send Back Pending ({sentBack.length})
          </Button>
        </div>
      </div>

      {loading && <SkeletonTable columns={4} rows={6} />}
      {!loading && error && <ErrorState message={apiErrorMessage(error)} onRetry={reload} />}
      {!loading && !error && shown.length === 0 && (
        <EmptyState
          message={tab === 'pending' ? 'Nothing pending' : 'Nothing sent back'}
          hint={tab === 'pending'
            ? 'A container shows up here once Stage 4A (Akash) has Approved it.'
            : 'Containers sent back from here reappear in Stage 4A for Akash, then come back here once he re-approves.'}
        />
      )}
      {!loading && !error && shown.length > 0 && (
        <div className={styles.list}>
          {shown.map((r) => (
            <FinalConfirmationRow
              key={r._rowNum}
              row={r}
              readOnly={tab === 'sentBack'}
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

function FinalConfirmationRow({ row: r, readOnly, open, onToggle, onDone }) {
  const [remarks, setRemarks] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const decide = async (status) => {
    setBusy(true);
    setError('');
    try {
      const result = await decideFinalConfirmation(r.container, status, remarks, r._rowNum);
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
        <span className={styles.chevron}>{open ? '▲' : '▼'}</span>
      </button>

      {open && (
        <div className={styles.detail}>
          {readOnly && r.remark && <p><strong>Remark:</strong> {r.remark}</p>}
          {readOnly && (r.user || r.timestamp) && (
            <p className={styles.label}>{[r.timestamp, r.user].filter(Boolean).join(' · ')}</p>
          )}

          {!readOnly && (
            <>
              <label className={styles.field}>
                <span className={styles.label}>Remarks (optional)</span>
                <textarea rows={2} value={remarks} onChange={(e) => setRemarks(e.target.value)} />
              </label>

              {error && <p className={styles.error}>{error}</p>}

              <div className={styles.actions}>
                <Button variant="secondary" disabled={busy} onClick={() => decide('Rejected')}>Send Back</Button>
                <Button variant="primary" loading={busy} onClick={() => decide('Approved')}>Confirm</Button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
