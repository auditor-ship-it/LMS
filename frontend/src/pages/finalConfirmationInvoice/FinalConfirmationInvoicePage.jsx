import { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { PageHeader, Card, Button, LoadingState, ErrorState } from '../../components/ui/index.js';
import { apiErrorMessage } from '../../shared/auth/index.js';
import { renderCellValue } from '../../components/ui/CellValue.jsx';
import { fetchFinalConfirmationInvoiceEntry, saveFinalConfirmationInvoiceViaLink, addFinalConfirmationInvoiceNote } from '../../services/offLease.service.js';
import { isPiRow, isTaxRow } from '../../utils/finalConfirmationInvoice.js';
import inspStyles from '../offLease/InspectionApprovalQueue.module.css';
import refundReviewStyles from '../refundReview/RefundReviewPage.module.css';
import wrapStyles from '../sso/EmbedShell.module.css';

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({ base64Data: String(reader.result).split(',')[1] || '', mimeType: file.type || 'application/octet-stream', fileName: file.name });
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

const money = (v) => (String(v ?? '').trim() === '' ? '—' : `₹${Number(String(v).replace(/,/g, '')).toLocaleString('en-IN')}`);

/**
 * No-login Accounts page for Stage 4.5 invoices — explicit request 2026-12-19
 * ("bina login ke container ka data dikhe, inspection ka amount dikhe, woh PI
 * upload kare"). Reached only via the signed ?rowNum=&containerNo=&token= link
 * in the "please raise PI / Tax Invoice" mail; same no-session posture as
 * /inspection-approval-review. The upload and Payment Received are saved on the
 * Stage 4.5 table row, where the app shows them next to the Invoice tick box.
 */
export function FinalConfirmationInvoicePage() {
  const [searchParams] = useSearchParams();
  const rowNum = Number(searchParams.get('rowNum'));
  const containerNo = searchParams.get('containerNo');
  const token = searchParams.get('token');

  const [entry, setEntry] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [tokenRejected, setTokenRejected] = useState(false);
  const [busyKey, setBusyKey] = useState('');
  const [actionError, setActionError] = useState('');
  /* Accounts remark / query box (request 2027-01-01): saved on the record and CRM is mailed. */
  const [noteKind, setNoteKind] = useState('Remark');
  const [noteText, setNoteText] = useState('');
  const [noteBusy, setNoteBusy] = useState(false);
  const [noteError, setNoteError] = useState('');
  const [noteSent, setNoteSent] = useState(false);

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
      const res = await fetchFinalConfirmationInvoiceEntry({ rowNum, containerNo, token });
      setEntry(res.entry);
    } catch (e) {
      setTokenRejected(e?.response?.status === 403);
      setError(apiErrorMessage(e));
    } finally {
      setLoading(false);
    }
  }, [rowNum, containerNo, token]);

  useEffect(() => { load(); }, [load]);

  const act = async (rowKey, extra) => {
    setBusyKey(rowKey);
    setActionError('');
    try {
      const res = await saveFinalConfirmationInvoiceViaLink({ rowNum, containerNo, token, rowKey, ...extra });
      setEntry((prev) => ({ ...prev, table: prev.table.map((r) => (r.key === rowKey ? res.row : r)) }));
    } catch (e) {
      setActionError(apiErrorMessage(e));
    } finally {
      setBusyKey('');
    }
  };

  const addNote = async () => {
    const text = noteText.trim();
    if (!text) { setNoteError('Write the remark or query first.'); return; }
    setNoteBusy(true);
    setNoteError('');
    setNoteSent(false);
    try {
      const res = await addFinalConfirmationInvoiceNote({ rowNum, containerNo, token, kind: noteKind, text });
      setEntry((prev) => ({ ...prev, accountsNotes: [res.note, ...(prev.accountsNotes || [])] }));
      setNoteText('');
      setNoteSent(true);
    } catch (e) {
      setNoteError(apiErrorMessage(e));
    } finally {
      setNoteBusy(false);
    }
  };

  const onFile = async (rowKey, file) => {
    if (!file) return;
    try {
      await act(rowKey, await readFileAsBase64(file));
    } catch (e) {
      setActionError(apiErrorMessage(e));
    }
  };

  const ticked = (entry?.table || []).filter((r) => r.invoiceRaised && (isPiRow(r) || isTaxRow(r)));
  const amountRows = (entry?.table || []).filter((r) => String(r.amount ?? '').trim() !== '');

  return (
    <div className={wrapStyles.wrap}>
      <PageHeader title="Invoice Request" subtitle="Stage 4.5 · Accounts" />

      {loading && <LoadingState label="Loading…" />}
      {!loading && error && <ErrorState message={error} onRetry={tokenRejected ? undefined : load} />}

      {!loading && !error && entry && (
        <Card title={`Container ${entry.container || containerNo}`}>
          <div className={refundReviewStyles.hero}>
            <div className={refundReviewStyles.heroMain}>
              <span className={refundReviewStyles.heroContainer}>{entry.container}</span>
              <span className={refundReviewStyles.heroClient}>{entry.clientName}</span>
            </div>
            <span className={refundReviewStyles.heroLeaseId}>{entry.leaseId || '—'}</span>
          </div>

          <h4 style={{ margin: '14px 0 6px' }}>Invoice to raise</h4>
          {ticked.length === 0 && <p>No invoice has been requested for this container.</p>}
          {ticked.map((r) => {
            const pi = isPiRow(r);
            const kind = pi ? 'PI (Proforma Invoice)' : 'Tax Invoice';
            const busy = busyKey === r.key;
            return (
              <div key={r.key} style={{ border: '1px solid var(--border, #e5e7eb)', borderRadius: 8, padding: 12, marginBottom: 10, display: 'flex', flexDirection: 'column', gap: 8 }}>
                <strong>{kind} — {r.label} · {money(r.amount)}</strong>
                {r.invoiceRaisedAt && <span style={{ fontSize: 12, opacity: 0.75 }}>Requested {r.invoiceRaisedAt}</span>}
                <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
                  {r.invoiceFileUrl ? <span>{renderCellValue(r.invoiceFileUrl)}</span> : <span style={{ opacity: 0.7 }}>Not uploaded yet</span>}
                  <label style={{ cursor: busy ? 'wait' : 'pointer', border: '1px dashed #9ca3af', borderRadius: 6, padding: '6px 12px', fontWeight: 600 }}>
                    {busy ? 'Uploading…' : r.invoiceFileUrl ? `Replace ${pi ? 'PI' : 'Tax Invoice'}` : `Upload ${pi ? 'PI' : 'Tax Invoice'}`}
                    <input type="file" hidden disabled={!!busyKey} accept=".pdf,.jpg,.jpeg,.png,.xls,.xlsx" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; onFile(r.key, f); }} />
                  </label>
                </div>
              </div>
            );
          })}
          {actionError && <p className={inspStyles.error}>{actionError}</p>}

          {amountRows.length > 0 && (
            <>
              <h4 style={{ margin: '14px 0 6px' }}>Final amounts (Stage 4.5)</h4>
              <div className={inspStyles.tableWrap}>
                <table className={inspStyles.table}>
                  <thead><tr><th>Item</th><th>Amount</th></tr></thead>
                  <tbody>{amountRows.map((r) => <tr key={r.key}><td>{r.label}</td><td>{money(r.amount)}</td></tr>)}</tbody>
                </table>
              </div>
            </>
          )}

          <h4 style={{ margin: '14px 0 6px' }}>Accounts remarks and queries</h4>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 10 }}>
            <div style={{ display: 'flex', gap: 14, alignItems: 'center' }}>
              {['Remark', 'Query'].map((k) => (
                <label key={k} style={{ display: 'inline-flex', gap: 6, alignItems: 'center', cursor: 'pointer', fontWeight: 600 }}>
                  <input type="radio" name="accounts-note-kind" checked={noteKind === k} onChange={() => setNoteKind(k)} /> {k}
                </label>
              ))}
            </div>
            <textarea
              value={noteText}
              onChange={(e) => { setNoteText(e.target.value); setNoteSent(false); }}
              rows={3}
              maxLength={1000}
              placeholder={noteKind === 'Query' ? 'Write your query for CRM…' : 'Write your remark for CRM…'}
              style={{ width: '100%', padding: 8, borderRadius: 6, border: '1px solid var(--border, #d1d5db)', font: 'inherit', resize: 'vertical' }}
            />
            <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
              <Button variant="primary" onClick={addNote} disabled={noteBusy || !noteText.trim()}>{noteBusy ? 'Sending…' : `Add ${noteKind.toLowerCase()} and mail CRM`}</Button>
              {noteSent && <span style={{ color: 'var(--success, #15803d)', fontWeight: 600 }}>Saved — CRM has been emailed.</span>}
            </div>
            {noteError && <p className={inspStyles.error}>{noteError}</p>}
          </div>
          {(entry.accountsNotes || []).length > 0 ? (
            <div className={inspStyles.tableWrap}>
              <table className={inspStyles.table}>
                <thead><tr><th>Date</th><th>Type</th><th>Remark / query</th></tr></thead>
                <tbody>
                  {entry.accountsNotes.map((n) => (
                    <tr key={n.id}>
                      <td style={{ whiteSpace: 'nowrap' }}>{n.at}</td>
                      <td><strong>{n.kind}</strong></td>
                      <td style={{ whiteSpace: 'pre-wrap' }}>{n.text}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <p style={{ opacity: 0.7, margin: 0 }}>No remarks or queries yet.</p>}

          <h4 style={{ margin: '14px 0 6px' }}>Inspection report</h4>
          <p style={{ margin: '0 0 6px' }}>
            Sitaram's estimate total <strong>{money(entry.inspection.originalTotal)}</strong> · final approved total <strong>{money(entry.inspection.finalTotal)}</strong>
          </p>
          <div className={inspStyles.tableWrap}>
            <table className={inspStyles.table}>
              <thead>
                <tr><th>Section</th><th>Item</th><th>Status</th><th>Original Estimate</th><th>Photo</th><th>CEO Approval</th><th>Final Amount</th></tr>
              </thead>
              <tbody>
                {entry.inspection.lines.map((l, i) => (
                  <tr key={i}>
                    <td>{l.section || '—'}</td>
                    <td>{l.item}</td>
                    <td>{l.status || '—'}</td>
                    <td>{l.originalEstimate ? money(l.originalEstimate) : '—'}</td>
                    <td>{l.photo ? renderCellValue(l.photo) : '—'}</td>
                    <td>{l.akashAmount === '' ? '—' : money(l.akashAmount)}</td>
                    <td>{l.finalAmount === '' || l.finalAmount == null ? '—' : money(l.finalAmount)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </div>
  );
}
