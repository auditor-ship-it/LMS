import styles from './RefundsPage.module.css';
import { calcRefund } from '../../utils/refundCalc.js';

/* The Stage 6 SD refund calculation block — inputs are typed, the three
   results (Net Payable, Total Received, Refund) are always calculated. See
   utils/refundCalc.js for the formula. `values` = the four calc inputs plus
   `sdAmount`; `onChange(key, value)`. */
const INPUTS = [
  ['totalBillsInvoice', 'Total Bills Invoice'],
  ['tdsDeducted', 'TDS Deducted'],
  ['transport', 'Transport'],
  ['totalInvoiceReceived', 'Total Invoice Received']
];

export function RefundCalcFields({ values, onChange }) {
  const c = calcRefund(values);
  const show = (n) => (c.active ? String(n) : '');
  return (
    <>
      <div className={styles.grid3}>
        {INPUTS.map(([key, label]) => (
          <label className={styles.field} key={key}>
            <span className={styles.label}>{label}</span>
            <input type="number" step="0.01" value={values[key]} onChange={(e) => onChange(key, e.target.value)} onWheel={(e) => e.target.blur()} />
          </label>
        ))}
      </div>
      <div className={styles.grid3}>
        <label className={styles.field}>
          <span className={styles.label}>Net Payable</span>
          <input type="text" value={show(c.netPayable)} readOnly disabled />
          <span className={styles.hint}>Total Bills Invoice − TDS Deducted</span>
        </label>
        <label className={styles.field}>
          <span className={styles.label}>Total Received</span>
          <input type="text" value={show(c.totalReceived)} readOnly disabled />
          <span className={styles.hint}>SD Amount + Transport + Total Invoice Received</span>
        </label>
        <label className={styles.field}>
          <span className={styles.label}>Refund</span>
          <input type="text" value={show(c.refund)} readOnly disabled />
          <span className={styles.hint}>Total Received − Net Payable</span>
        </label>
      </div>
    </>
  );
}
