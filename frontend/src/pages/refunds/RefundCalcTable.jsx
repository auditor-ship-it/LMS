/* Read-only Stage 6 refund calculation table (explicit request 2026-12-23),
   shown wherever a refund is reviewed. Renders nothing for a refund that was
   typed by hand (none of the four calculation inputs on the row).
     Net Payable    = Total Bills Invoice - TDS Deducted
     Total Received = SD Amount + Transport + Total Invoice Received
     Refund         = Total Received - Net Payable */
const has = (v) => String(v ?? '').trim() !== '';

export function hasRefundCalc(entry) {
  return !!entry && ['totalBillsInvoice', 'tdsDeducted', 'transport', 'totalInvoiceReceived'].some((k) => has(entry[k]));
}

export function RefundCalcTable({ entry }) {
  if (!hasRefundCalc(entry)) return null;
  const val = (k) => (has(entry[k]) ? entry[k] : '0');
  const rows = [
    ['', 'Total Bills Invoice', val('totalBillsInvoice')],
    ['−', 'TDS Deducted', val('tdsDeducted')],
    ['=', 'Net Payable', entry.netPayable || '—', true],
    ['', 'SD Amount', entry.invoiceAmount || '—'],
    ['+', 'Transport', val('transport')],
    ['+', 'Total Invoice Received', val('totalInvoiceReceived')],
    ['=', 'Total Received', entry.totalReceived || '—', true],
    ['', 'Refund (Total Received − Net Payable)', entry.amountToPay || entry.sdAmountToBeRefunded || '—', true, true]
  ];
  const cell = { padding: '6px 12px', borderBottom: '1px solid var(--border, #e5e7eb)', fontSize: 13 };
  return (
    <div style={{ gridColumn: '1 / -1', margin: '12px 0' }}>
      <div style={{ fontSize: 10, textTransform: 'uppercase', letterSpacing: 0.4, fontWeight: 700, color: 'var(--text-3)', marginBottom: 6 }}>Refund calculation</div>
      <table style={{ borderCollapse: 'collapse', minWidth: 360, maxWidth: 520, width: '100%', textAlign: 'left' }}>
        <tbody>
          {rows.map(([op, label, value, bold, strong]) => (
            <tr key={label} style={strong ? { background: 'var(--surface-2, #f3f4f6)' } : undefined}>
              <td style={{ ...cell, width: 24, textAlign: 'center', opacity: 0.7 }}>{op}</td>
              <td style={{ ...cell, fontWeight: bold ? 700 : 500 }}>{label}</td>
              <td style={{ ...cell, textAlign: 'right', fontWeight: bold ? 700 : 500 }}>{value}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
