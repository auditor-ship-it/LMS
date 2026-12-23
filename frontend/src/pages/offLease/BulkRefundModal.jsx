import { useEffect, useState } from 'react';
import { Modal } from '../../components/ui/Modal.jsx';
import { Button, FileUpload } from '../../components/ui/index.js';
import { apiErrorMessage } from '../../shared/auth/index.js';
import { uploadStageFile } from '../../services/upload.service.js';
import { submitRefund } from '../../services/refunds.service.js';
import { fetchStageDetail } from '../../services/stage.service.js';
import { FIXED_LEDGER_HEAD, FIXED_DEPARTMENT } from '../refunds/RefundSubmitForm.jsx';
import { RefundCalcFields } from '../refunds/RefundCalcFields.jsx';
import { calcRefund, calcError, emptyCalcInputs } from '../../utils/refundCalc.js';

/** Same stage number PipelineDashboard.jsx's own SD_REFUNDS_STAGE_KEY /
 *  StageDetailModal.jsx's own SD_REFUNDS_STAGE use — the single-container
 *  RefundSubmitForm fetches this stage's detail for its own `defaultSdAmount`
 *  prop (`data?._stage5Data?.securityDepositAmount`, set back at Stage 5 /
 *  Billing Reconciliation — see offlease.service.js's own field). */
const SD_REFUNDS_STAGE = 11;
import formStyles from '../refunds/RefundsPage.module.css';
import styles from './PipelineDashboard.module.css';

const ACCEPT = '.pdf,.jpg,.jpeg,.png,.gif,.xls,.xlsx';

function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function addDays(dateStr, days) {
  if (!dateStr) return '';
  const d = new Date(`${dateStr}T00:00:00`);
  if (Number.isNaN(d.getTime())) return '';
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * Same SD Refund submission as RefundSubmitForm (same sheet, same
 * addRefundEntry call, same approval flow) — but one form fill creates ONE
 * entry PER selected container, reusing the same vendor/amount/files across
 * all of them. Explicit request 2026-11-10 ("MULTIPLE SELCT KAR KE EK HI
 * FROM FIR KAR NA HAI... SAME CLIENT NAME BUT DIFFRENST CONTAINER NO MUJHE
 * SAME FROM BHARNA HAI"): several containers under the same client, same
 * refund bill, raised once instead of re-typing the identical form N times.
 * `entries`: the selected PipelineDashboard rows, each
 * `{ container, clientName, leaseId }`. Container/Lease ID are per-entry and
 * locked (shown as a read-only list) — everything else is one shared form.
 */
export function BulkRefundModal({ entries, onClose, onSubmitted }) {
  const [vendorName, setVendorName] = useState(entries[0]?.clientName || '');
  const [invoiceAmount, setInvoiceAmount] = useState('');
  const [amountToPay, setAmountToPay] = useState('');
  const [calcInputs, setCalcInputs] = useState(emptyCalcInputs);
  const [paymentDueDate, setPaymentDueDate] = useState(addDays(todayStr(), 7));
  const [cancelledChequeFile, setCancelledChequeFile] = useState(null);
  const [clientEmailConfirmationFile, setClientEmailConfirmationFile] = useState(null);
  const [clientLedgerFile, setClientLedgerFile] = useState(null);
  const [invoiceFile, setInvoiceFile] = useState(null);
  const [piFile, setPiFile] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const [sdAmountAutoFilled, setSdAmountAutoFilled] = useState(false);
  const [amountToPayAutoFilled, setAmountToPayAutoFilled] = useState(false);
  /* How many of the selected containers were folded into a batch they share
     with another, rather than added again — drives the hint explaining why
     the totals are smaller than "one amount per container". */
  const [batchCollapsed, setBatchCollapsed] = useState(0);

  /* Explicit report 2026-11-17 ("yah sd amount yah sab fetch kyu nahi ho
   * raha hai" — screenshotted on a 2-container bulk refund, Vendor Name
   * pre-filled but SD Amount blank, cursor sitting in it): the
   * single-container RefundSubmitForm auto-fills SD Amount from that one
   * container's own Security Deposit Amount (Stage 5/Billing Reconciliation
   * — see this file's SD_REFUNDS_STAGE comment); this bulk form never
   * fetched anything for ANY of its containers, leaving it blank no matter
   * how many were selected. Fixed the same way BulkStage5Modal already
   * fetches per-container reference data: each entry's own Stage 5 detail,
   * in parallel, then SUMMED into one combined default — this form writes
   * the SAME invoiceAmount to every selected container's own refund row (see
   * handleSubmit below), so "SD Amount" here means the combined bill total,
   * not any one container's own deposit. Only fills invoiceAmount if it is
   * still blank once the fetch resolves — never clobbers something the user
   * already started typing while this was loading. */
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const amounts = await Promise.all(entries.map(async (en) => {
        try {
          const detail = await fetchStageDetail(en.container, SD_REFUNDS_STAGE, en.rowNum);
          const num = (v) => {
            const n = Number(String(v ?? '').replace(/[^0-9.-]/g, '').trim());
            return Number.isFinite(n) ? n : 0;
          };
          return {
            code: (en.billingMultiple || '').trim(),
            deposit: num(detail?._stage5Data?.securityDepositAmount),
            /* "SD Amount to be Refunded" — explicit request 2026-12-09 ("sd
               amount mai hai na automaticlly yah fethc hona chhaiye hai"),
               pointing at Stage 5's "Final Payable Amount (post adjustment,
               if any)". That is the post-adjustment figure, which is what
               actually gets refunded; Stage 5's own col_416 "SD Refund
               Amount to Pay" is deliberately NOT used — its doc comment
               states it is a standalone field, explicitly not linked to the
               SD Refunds module's own Amount to Pay. */
            payable: num(detail?._stage5Data?.finalPayableAmount)
          };
        } catch (e) {
          return { code: '', deposit: 0, payable: 0 }; // One container's lookup failing must not block the rest.
        }
      }));
      if (cancelled) return;

      /* COUNT EACH BILLING BATCH ONCE — explicit request 2026-12-09 ("pls
         unique id karo na fir ek hi amount aayega ek hi entry ka", after
         seeing 898660 summed into 2,695,980 across three containers).

         A bulk Stage 5 submission writes the SAME figures to every container
         it covers (one form, one set of values — it replicates, it does not
         split). So when several of the containers selected here belong to
         one batch, their Final Payable / Security Deposit cells all hold the
         same single amount, and adding them up multiplies one real figure by
         the size of the batch. Confirmed live on SJKU4000104 / TITU9930006 /
         TITU9930069: identical 900000, identical 898660, even the identical
         Ledger URL on all three rows.

         Keyed on the batch code, NOT on equal values: two containers can
         legitimately carry the same deposit without being one bill, and
         collapsing those would under-count a genuine total. A container with
         no code is always counted on its own, exactly as before. */
      const seenCodes = new Set();
      let total = 0;
      let payableTotal = 0;
      let collapsed = 0;
      for (const a of amounts) {
        if (a.code) {
          if (seenCodes.has(a.code)) { collapsed++; continue; }
          seenCodes.add(a.code);
        }
        total += a.deposit;
        payableTotal += a.payable;
      }
      setBatchCollapsed(collapsed);
      if (total > 0) {
        setInvoiceAmount((cur) => (cur.trim() === '' ? String(total) : cur));
        setSdAmountAutoFilled(true);
      }
      // Same "never clobber what the user already typed" rule as SD Amount.
      if (payableTotal > 0) {
        setAmountToPay((cur) => (cur.trim() === '' ? String(payableTotal) : cur));
        setAmountToPayAutoFilled(true);
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* Same rule as the single form: once any calculation input is filled the
     refund is calculated and read-only; otherwise the Stage 5 auto-fill / typed
     value above is kept. */
  const calcValues = { ...calcInputs, sdAmount: invoiceAmount };
  const calc = calcRefund(calcValues);
  const refundValue = calc.active ? String(calc.refund) : amountToPay;

  const handleSubmit = async (e) => {
    e.preventDefault();
    const missing = [];
    if (!vendorName.trim()) missing.push('Vendor Name');
    if (!invoiceAmount.trim()) missing.push('SD Amount');
    if (!refundValue.trim()) missing.push('SD Amount to be Refunded');
    if (missing.length) {
      setSubmitError(`Please fill in: ${missing.join(', ')}.`);
      return;
    }
    const ce = calcError(calcValues);
    if (ce) { setSubmitError(ce); return; }

    setSubmitting(true);
    setSubmitError('');
    try {
      // Uploaded once — the same bill/documents apply to every selected container.
      const [invoiceFileUrl, piFileUrl, cancelledChequeUrl, clientEmailConfirmationUrl, clientLedgerUrl] = await Promise.all([
        invoiceFile ? uploadStageFile(invoiceFile) : '',
        piFile ? uploadStageFile(piFile) : '',
        cancelledChequeFile ? uploadStageFile(cancelledChequeFile) : '',
        clientEmailConfirmationFile ? uploadStageFile(clientEmailConfirmationFile) : '',
        clientLedgerFile ? uploadStageFile(clientLedgerFile) : ''
      ]);

      for (const entry of entries) {
        await submitRefund({
          containerNo: entry.container,
          clientName: entry.clientName || '',
          offLeaseId: entry.leaseId || '',
          vendorName,
          invoiceAmount,
          amountToPay: refundValue,
          ...(calc.active ? calcInputs : {}),
          paymentDueDate,
          ledgerHead: FIXED_LEDGER_HEAD,
          department: FIXED_DEPARTMENT,
          invoiceFileUrl, piFileUrl,
          cancelledChequeUrl, clientEmailConfirmationUrl, clientLedgerUrl
        });
      }
      await onSubmitted?.();
      onClose();
    } catch (e2) {
      setSubmitError(apiErrorMessage(e2));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal open onClose={onClose} title={`SD Refund — ${entries.length} containers`} width="640px">
      <form onSubmit={handleSubmit} className={formStyles.form}>
        <div className={styles.bulkEntryList}>
          <span className={formStyles.label}>Containers in this refund</span>
          <ul>
            {entries.map((en) => (
              <li key={`${en.leaseId || ''}-${en.container}`}>
                {en.container}{en.clientName ? ` — ${en.clientName}` : ''}
                {/* Batch code these containers already carry from their bulk
                    Stage 5 submission — explicit request 2026-12-09 ("idhar
                    B0002 dikh na chhaoye hai sab no ka"). Shown per row, not
                    once at the top, because a selection can legitimately mix
                    containers from different batches (or none at all) and a
                    single header would imply they are all one group. */}
                {en.billingMultiple && (
                  <span className={styles.billingMultiple}>{en.billingMultiple}</span>
                )}
              </li>
            ))}
          </ul>
        </div>

        <div className={formStyles.grid3}>
          <label className={formStyles.field}>
            <span className={formStyles.label}>Vendor Name *</span>
            <input type="text" value={vendorName} onChange={(e) => setVendorName(e.target.value)} required />
          </label>
          <label className={formStyles.field}>
            <span className={formStyles.label}>SD Amount *</span>
            <input type="number" step="0.01" value={invoiceAmount} onChange={(e) => { setInvoiceAmount(e.target.value); setSdAmountAutoFilled(false); }} onWheel={(e) => e.target.blur()} required />
            {sdAmountAutoFilled && (
              <span className={formStyles.hint}>
                {batchCollapsed > 0
                  ? `Auto-filled: Security Deposit Amount (Stage 5), counted once per billing batch — ${batchCollapsed} container${batchCollapsed === 1 ? '' : 's'} share a batch and ${batchCollapsed === 1 ? 'was' : 'were'} not added again. Adjust if needed.`
                  : 'Auto-filled: sum of each container’s own Security Deposit Amount (Stage 5) — adjust if needed.'}
              </span>
            )}
          </label>
          <label className={formStyles.field}>
            <span className={formStyles.label}>SD Amount to be Refunded *</span>
            <input type="number" step="0.01" value={refundValue} onChange={(e) => { setAmountToPay(e.target.value); setAmountToPayAutoFilled(false); }} onWheel={(e) => e.target.blur()} readOnly={calc.active} required />
            {calc.active && <span className={formStyles.hint}>Calculated: Total Received − Net Payable</span>}
            {!calc.active && amountToPayAutoFilled && (
              <span className={formStyles.hint}>
                {batchCollapsed > 0
                  ? `Auto-filled: Final Payable Amount (Stage 5), counted once per billing batch — ${batchCollapsed} container${batchCollapsed === 1 ? '' : 's'} share a batch and ${batchCollapsed === 1 ? 'was' : 'were'} not added again. Adjust if needed.`
                  : 'Auto-filled: sum of each container’s own Final Payable Amount (Stage 5) — adjust if needed.'}
              </span>
            )}
          </label>
        </div>

        <RefundCalcFields values={calcValues} onChange={(k, v) => setCalcInputs((c) => ({ ...c, [k]: v }))} />

        <div className={formStyles.grid3}>
          <label className={formStyles.field}>
            <span className={formStyles.label}>Payment Due Date</span>
            <input type="date" value={paymentDueDate} onChange={(e) => setPaymentDueDate(e.target.value)} />
            <span className={formStyles.hint}>Auto-filled as 7 days from today — adjust if needed.</span>
          </label>
          <label className={formStyles.field}>
            <span className={formStyles.label}>Ledger Head</span>
            <input type="text" value={FIXED_LEDGER_HEAD} disabled />
          </label>
        </div>

        <div className={formStyles.grid3}>
          <label className={formStyles.field}>
            <span className={formStyles.label}>Cancelled Cheque</span>
            <FileUpload
              label={cancelledChequeFile ? `Selected: ${cancelledChequeFile.fileName}` : 'Upload cancelled cheque'}
              accept={ACCEPT}
              onSelected={setCancelledChequeFile}
            />
          </label>
          <label className={formStyles.field}>
            <span className={formStyles.label}>Client Email Confirmation</span>
            <FileUpload
              label={clientEmailConfirmationFile ? `Selected: ${clientEmailConfirmationFile.fileName}` : 'Upload email confirmation'}
              accept={ACCEPT}
              onSelected={setClientEmailConfirmationFile}
            />
          </label>
          <label className={formStyles.field}>
            <span className={formStyles.label}>Client Ledger</span>
            <FileUpload
              label={clientLedgerFile ? `Selected: ${clientLedgerFile.fileName}` : 'Upload client ledger'}
              accept={ACCEPT}
              onSelected={setClientLedgerFile}
            />
          </label>
        </div>

        <div className={formStyles.grid3}>
          <label className={formStyles.field}>
            <span className={formStyles.label}>SD Calculation</span>
            <FileUpload
              label={invoiceFile ? `Selected: ${invoiceFile.fileName}` : 'Choose SD calculation file'}
              accept={ACCEPT}
              onSelected={setInvoiceFile}
            />
          </label>
          <label className={formStyles.field}>
            <span className={formStyles.label}>Quatre Ledger</span>
            <FileUpload
              label={piFile ? `Selected: ${piFile.fileName}` : 'Choose quatre ledger file'}
              accept={ACCEPT}
              onSelected={setPiFile}
            />
          </label>
        </div>

        {submitError && <p className={formStyles.error}>{submitError}</p>}

        <div className={formStyles.footer}>
          <Button type="button" variant="secondary" onClick={onClose} disabled={submitting}>Cancel</Button>
          <Button type="submit" variant="primary" loading={submitting}>
            {submitting ? 'Submitting…' : `Submit for ${entries.length} containers`}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
