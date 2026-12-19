import { FileUpload } from '../../components/ui/index.js';
import { renderCellValue } from '../../components/ui/CellValue.jsx';
import { isPiRow, isTaxRow } from '../../utils/finalConfirmationInvoice.js';

/* Stage 4.5 invoice step (explicit request 2026-12-19). In the table itself
   Christopher only ticks "PI raised" (Client Approval = No) / "Tax Invoice
   raised" (= Yes) — that mails Accounts. The rest (upload the invoice, and for
   a PI record Payment Received) lives in AccountsInvoicePanel under the table,
   shown only once something is ticked. Every change goes through `commit` so it
   saves at once: the tick is what sends the mail, and Accounts should not have
   to find Save Table. */
export function InvoiceCell({ row, i, readOnly, canTick, commit }) {
  if (!isPiRow(row) && !isTaxRow(row)) return <>—</>;
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
      <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: readOnly || !canTick ? 'default' : 'pointer', whiteSpace: 'nowrap' }}>
        <input
          type="checkbox"
          checked={!!row.invoiceRaised}
          disabled={readOnly || !canTick}
          onChange={(e) => commit(i, { invoiceRaised: e.target.checked })}
        />
        {isPiRow(row) ? 'PI raised' : 'Tax Invoice raised'}
      </label>
      {/* The PI / Tax Invoice Accounts uploaded (from the mail link or the panel below),
          shown right beside the tick — explicit request 2026-12-19. */}
      {row.invoiceRaised && row.invoiceFileUrl && <span>{renderCellValue(row.invoiceFileUrl)}</span>}
    </div>
  );
}

export function AccountsInvoicePanel({ table, readOnly, canAccounts, commit, onUpload }) {
  const rows = table
    .map((row, i) => ({ row, i }))
    .filter(({ row }) => row.invoiceRaised && (isPiRow(row) || isTaxRow(row)));
  const withHistory = table.filter((r) => Array.isArray(r?.invoiceHistory) && r.invoiceHistory.length);
  if (!rows.length && !withHistory.length) return null;
  return (
    <div style={{ margin: '12px 0', padding: 12, border: '1px solid var(--border, #e5e7eb)', borderRadius: 8, display: 'flex', flexDirection: 'column', gap: 10 }}>
      <strong>Accounts — invoice</strong>
      {!rows.length && <span style={{ fontSize: 12, opacity: 0.7 }}>No invoice is currently requested.</span>}
      {rows.map(({ row, i }) => {
        const pi = isPiRow(row);
        const kind = pi ? 'PI' : 'Tax Invoice';
        return (
          <div key={row.key} style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
            <span style={{ minWidth: 190 }}>{row.label} — {kind}</span>
            {row.invoiceFileUrl
              ? <span>{renderCellValue(row.invoiceFileUrl)}</span>
              : <span style={{ fontSize: 12, opacity: 0.7 }}>Waiting for Accounts to upload</span>}
            {!readOnly && canAccounts && (
              <FileUpload
                label={row.invoiceFileUrl ? `Replace ${kind}` : `Upload ${kind}`}
                onSelected={(file) => onUpload(i, file)}
              />
            )}
            <span style={{ flexBasis: '100%', fontSize: 12, display: 'flex', gap: 14, flexWrap: 'wrap' }}>
              <span style={{ opacity: 0.75 }}>Ticked {row.invoiceRaisedAt || '(time not recorded)'}{row.invoiceRaisedBy ? ` by ${row.invoiceRaisedBy}` : ''}</span>
              <span style={{ fontWeight: 600, color: /^Sent/.test(row.invoiceMailStatus || '') ? '#15803d' : /^Failed/.test(row.invoiceMailStatus || '') ? '#b91c1c' : '#6b7280' }}>
                Mail to Accounts: {row.invoiceMailStatus || 'not recorded'}{row.invoiceMailAt && /^(Sent|Failed)/.test(row.invoiceMailStatus || '') ? ` · ${row.invoiceMailAt}` : ''}
              </span>
            </span>
            {pi && (
              <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                Payment Received
                {readOnly || !canAccounts
                  ? <strong>{row.paymentReceived || 'Pending'}</strong>
                  : (
                    <select value={row.paymentReceived || ''} onChange={(e) => commit(i, { paymentReceived: e.target.value })}>
                      <option value="">—</option>
                      <option value="Yes">Yes</option>
                      <option value="No">No</option>
                    </select>
                  )}
              </label>
            )}
          </div>
        );
      })}
      {withHistory.map((r) => (
        <details key={`h-${r.key}`} style={{ fontSize: 12.5 }}>
          <summary style={{ cursor: 'pointer', fontWeight: 600 }}>History — {r.label} ({r.invoiceHistory.length})</summary>
          <ul style={{ margin: '6px 0 0', paddingLeft: 18, display: 'flex', flexDirection: 'column', gap: 3 }}>
            {r.invoiceHistory.map((h, hi) => (
              <li key={hi}><span style={{ opacity: 0.7 }}>{h.at}</span> · {h.event}{h.by ? <span style={{ opacity: 0.7 }}> · {h.by}</span> : null}</li>
            ))}
          </ul>
        </details>
      ))}
    </div>
  );
}
