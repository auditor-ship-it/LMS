import { useMemo, useState } from 'react';
import { Card, Button, FileUpload, EmptyState, ErrorState } from '../../components/ui/index.js';
import { SkeletonTable } from '../../components/ui/Skeleton.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { apiErrorMessage } from '../../shared/auth/index.js';
import { uploadStageFile } from '../../services/upload.service.js';
import { renderCellValue } from '../../components/ui/CellValue.jsx';
import { InvoiceCell, AccountsInvoicePanel } from './FinalConfirmationInvoiceCells.jsx';
import { invoiceBlockers, mergeInvoiceStamps } from '../../utils/finalConfirmationInvoice.js';
import { usePermission } from '../../hooks/usePermission.js';
import { fetchFinalConfirmationQueue, decideFinalConfirmation, saveFinalConfirmationTableData, fetchFinalConfirmationTable } from '../../services/offLease.service.js';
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
 *
 * Explicit follow-up 2026-12-04 (table screenshot: Repair Estimate
 * (Inspection) / Transport Bill / SD Amount / Outstanding Amount rows, each
 * with Amount / Client Emails Send / Client Approval / File Upload /
 * Invoice columns) — this same stage also carries that 4-row cost table,
 * saved on its own (see saveOffLeaseFinalConfirmationTable's own doc
 * comment in offlease.service.js for why it's a separate save from
 * Confirm/Send Back below).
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
  const { canAct } = usePermission();
  const canTick = canAct('offleasefinalconfirmation');
  const canAccounts = canTick || canAct('offlease12');
  const [table, setTable] = useState(() => r.table.map((row) => ({ ...row })));
  const [remarks, setRemarks] = useState('');
  const [busy, setBusy] = useState(false);
  const [tableBusy, setTableBusy] = useState(false);
  const [tableSaved, setTableSaved] = useState(false);
  const [error, setError] = useState('');

  const setTableField = (i, field, value) => {
    setTableSaved(false);
    setTable((prev) => prev.map((row, idx) => (idx === i ? { ...row, [field]: value } : row)));
  };

  const uploadFileFor = async (i, field, file) => {
    try {
      const url = await uploadStageFile(file);
      setTableField(i, field, url);
    } catch (e) {
      setError(apiErrorMessage(e));
    }
  };

  /* Tick / invoice upload / Payment Received save at once: the tick is what
     mails Accounts, and Accounts should not have to find Save Table. */
  const commit = (i, patch) => {
    const next = table.map((row, idx) => (idx === i ? { ...row, ...patch } : row));
    setTable(next);
    return saveTable(next);
  };
  const uploadInvoiceFor = async (i, file) => {
    try {
      const url = await uploadStageFile(file);
      await commit(i, { invoiceFileUrl: url });
    } catch (e) {
      setError(apiErrorMessage(e));
    }
  };
  const blockers = invoiceBlockers(table);

  const saveTable = async (tableToSave = table) => {
    setTableBusy(true);
    setError('');
    try {
      const saved = await saveFinalConfirmationTableData(r.container, tableToSave, r._rowNum);
      // The server stamps who/when a box was ticked and, a moment later, whether the mail went out.
      if (saved?.table) setTable((prev) => mergeInvoiceStamps(prev, saved.table));
      if ((saved?.table || []).some((x) => x.invoiceMailStatus === 'Sending…')) {
        for (const ms of [4000, 12000]) {
          setTimeout(() => {
            fetchFinalConfirmationTable(r.container, r._rowNum).then((t) => setTable((prev) => mergeInvoiceStamps(prev, t))).catch(() => {});
          }, ms);
        }
      }
      setTableSaved(true);
    } catch (e) {
      setError(apiErrorMessage(e));
    } finally {
      setTableBusy(false);
    }
  };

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

          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>All</th>
                  <th>Amount</th>
                  <th>Client Emails Send</th>
                  <th>Client Approval</th>
                  <th>File Upload</th>
                  <th>Invoice</th>
                </tr>
              </thead>
              <tbody>
                {table.map((row, i) => (
                  <tr key={row.key}>
                    <td>{row.label}</td>
                    <td>
                      {readOnly
                        ? (row.amount || '—')
                        : <input type="number" step="0.01" value={row.amount} onChange={(e) => setTableField(i, 'amount', e.target.value)} onWheel={(e) => e.target.blur()} />}
                    </td>
                    <td>{row.key !== 'repairEstimate' ? '—' : (<>
                      {readOnly
                        ? (row.clientEmailSent || '—')
                        : (
                          <select value={row.clientEmailSent} onChange={(e) => setTableField(i, 'clientEmailSent', e.target.value)}>
                            <option value="">—</option>
                            <option value="Yes">Yes</option>
                            <option value="No">No</option>
                          </select>
                        )}
                    </>)}</td>
                    <td>{row.key !== 'repairEstimate' ? '—' : (<>
                      {readOnly
                        ? (row.clientApproval || '—')
                        : (
                          <select value={row.clientApproval} onChange={(e) => { setTableField(i, 'clientApproval', e.target.value); setTableField(i, 'invoiceRaised', false); }}>
                            <option value="">—</option>
                            <option value="Yes">Yes</option>
                            <option value="No">No</option>
                          </select>
                        )}
                    </>)}</td>
                    <td>{row.key !== 'repairEstimate' ? '—' : (<>
                      {row.fileUrl && <div>{renderCellValue(row.fileUrl)}</div>}
                      {!readOnly && (
                        <FileUpload
                          label={row.fileUrl ? 'Replace file' : 'Upload file'}
                          onSelected={(file) => uploadFileFor(i, 'fileUrl', file)}
                        />
                      )}
                    </>)}</td>
                    <td>
                      <InvoiceCell row={row} i={i} readOnly={readOnly} canTick={canTick} commit={commit} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <AccountsInvoicePanel table={table} readOnly={readOnly} canAccounts={canAccounts} commit={commit} onUpload={uploadInvoiceFor} />

          {!readOnly && (
            <div className={styles.actions} style={{ justifyContent: 'flex-start' }}>
              <Button size="sm" variant="secondary" loading={tableBusy} onClick={saveTable}>
                {tableSaved ? 'Saved' : 'Save Table'}
              </Button>
            </div>
          )}

          {!readOnly && (
            <>
              <label className={styles.field}>
                <span className={styles.label}>Remarks (optional)</span>
                <textarea rows={2} value={remarks} onChange={(e) => setRemarks(e.target.value)} />
              </label>

              {error && <p className={styles.error}>{error}</p>}

              {blockers.length > 0 && <p style={{ fontSize: 12.5, opacity: 0.75, margin: 0 }}>Waiting for Accounts — {blockers.join("; ")}</p>}
              <div className={styles.actions}>
                <Button variant="secondary" disabled={busy} onClick={() => decide('Rejected')}>Send Back</Button>
                <Button variant="primary" loading={busy} disabled={blockers.length > 0} onClick={() => decide('Approved')}>Confirm</Button>
              </div>
            </>
          )}
          {readOnly && error && <p className={styles.error}>{error}</p>}
        </div>
      )}
    </div>
  );
}
