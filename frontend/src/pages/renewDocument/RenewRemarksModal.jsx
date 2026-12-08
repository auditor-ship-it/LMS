import { useState } from 'react';
import { Modal, Button, renderCellValue } from '../../components/ui/index.js';
import { apiErrorMessage } from '../../shared/auth/index.js';
import { submitApprovalDecision } from '../../services/renewDocument.service.js';
import { formatActionTimestamp } from '../../utils/formatDateTime.js';
import styles from './RenewRemarksModal.module.css';

/* The submission/draft fields ApprovalPendingPage.jsx's own table appends
   after the raw sheet columns — not part of `headers`/`row` (they're
   computed per-item in expiry.service.js), so listed explicitly here, same
   order as that table reads left to right. */
const EXTRA_FIELDS = [
  ['Submitted Date', (it) => formatActionTimestamp(it.renewalSubmittedDate)],
  ['Submitted By', (it) => it.submittedBy],
  /* BUG FOUND AND FIXED 2026-11-04 ("baki data dikh nahi raha hai" —
     "the rest of the data isn't showing"): on a real record (CAIU5422720)
     most of the Draft fields below genuinely were left blank — the
     submitter explained why in their own Remarks ("Customer has provided
     only PO for Sep 2026, following up on Oct/Nov...") — but that remark
     (already read into item.draftRemarks, expiry.service.js's own
     'approval' block) was never listed here, so the blanks looked like
     missing/broken data instead of an explained partial submission. */
  ['Draft Remarks', (it) => it.draftRemarks],
  ['Draft Renewed Date', (it) => it.draftRenewedDate && formatActionTimestamp(it.draftRenewedDate)],
  /* REVERTED 2026-10-09, same day: falling back to the record's existing
     "Agreement Valid Upto" when the draft had no valid-till of its own
     looked right in the abstract but was actively wrong on a real row — the
     OLD agreement's expiry can predate the NEW term's own Draft Renewed
     Date (a renewal submitted after the old term already lapsed), so the
     fallback displayed a "valid till" date earlier than the term it was
     supposedly describing. Blank means exactly what it says: not entered
     yet. */
  ['Draft Valid Till', (it) => it.draftValidTill && formatActionTimestamp(it.draftValidTill)],
  ['Draft Signed Copy', (it) => it.draftSignedCopyUrl],
  ['Draft Other File', (it) => it.draftOtherFileUrl],
  ['Draft Agreement Value', (it) => it.draftAgreementValue],
  ['Draft PO No', (it) => it.draftPoNo],
  ['Draft PO Renew Date', (it) => it.draftPoRenewDate && formatActionTimestamp(it.draftPoRenewDate)],
  ['Draft PO Validity', (it) => it.draftPoValidity],
  ['Draft PO Value', (it) => it.draftPoValue],
  ['Draft PO PDF', (it) => it.draftPoFileUrl],
  ['Draft Billing Cycle', (it) => it.draftBillingCycle]
];

/**
 * Renew Approval Pending's row detail + decision — explicit request
 * 2026-10-05 ("click the row and open then remarks comment option"), widened
 * 2026-10-07 ("click the row open and show all data") to show the full
 * record, then REWORKED the same day ("remove this and add approval reject
 * and remaks type option"): the open-ended comment thread (post/edit/delete,
 * kept indefinitely) is gone, replaced by a single inline decision — type a
 * remark, click Approve or Reject, it submits immediately right here, same
 * backend call (submitApprovalDecision) and same remark field the table's
 * own row buttons' ApprovalDecisionModal uses, just with no second popup.
 *
 * `target` is { item, headers, colIdx } (headers/colIdx = the page's own
 * visibleColIdx — every rate/amount-filtered column, which is MORE than the
 * compact table's own further-trimmed tableColIdx) — null closes the modal
 * (Modal itself unmounts its content then, so state resets for free on the
 * next open via the key prop below).
 *
 * `canApprove`/`onDecided` come from ApprovalPendingPage.jsx — the same
 * `canApprove` (renewApproval permission) gate the table's Approve/Reject
 * buttons use; onDecided reloads the list and closes this modal on success.
 */
export function RenewRemarksModal({ item: target, onClose, canApprove, onDecided }) {
  const containerNo = target?.item?.row?.[0];
  const rowNum = target?.item?._rowNum;
  return (
    <Modal open={!!target} onClose={onClose} title={target ? `${containerNo} — Details` : ''} width="640px">
      {target && (
        <ModalBody
          key={`${containerNo}::${rowNum}`}
          target={target} containerNo={containerNo} rowNum={rowNum}
          canApprove={canApprove} onDecided={onDecided}
        />
      )}
    </Modal>
  );
}

function ModalBody({ target, containerNo, rowNum, canApprove, onDecided }) {
  const { item, headers, colIdx } = target;

  return (
    <div className={styles.wrap}>
      <div className={styles.detail}>
        {colIdx.map((ci) => (
          <div className={styles.detailRow} key={ci}>
            <span className={styles.detailLabel}>{headers[ci]}</span>
            <span className={styles.detailValue}>{renderCellValue(item.row?.[ci])}</span>
          </div>
        ))}
      </div>
      {/* Explicit request 2026-10-07 ("this old data add the header renew
          update") — the fields above are the container's existing record;
          everything below is what THIS submission is asking to change it
          to, so they need their own heading rather than reading as one
          undivided block. */}
      <p className={styles.sectionTitle}>Renew Update</p>
      <div className={styles.detail}>
        {EXTRA_FIELDS.map(([label, get]) => {
          const val = get(item);
          return (
            <div className={styles.detailRow} key={label}>
              <span className={styles.detailLabel}>{label}</span>
              <span className={styles.detailValue}>{renderCellValue(val)}</span>
            </div>
          );
        })}
      </div>

      <TrackerSection entries={item.trackerEntries} />

      {canApprove ? (
        <DecisionSection containerNo={containerNo} rowNum={rowNum} onDecided={onDecided} />
      ) : (
        <p className={styles.meta}>View only — you do not have Renew Approval permission.</p>
      )}
    </div>
  );
}

/**
 * Every PO / Agreement period the PO & Agreement Tracker holds for THIS
 * container and THIS client — explicit request 2026-12-08 ("conatiner and
 * clicnt name wise po and sgremnet shoe pick data po & agreemnet tracker").
 *
 * The record block above shows only the container's ONE current PO and ONE
 * current Agreement, which is why PO PDF so often reads "—" here: documents
 * from earlier coverage periods have nowhere to live on the Deployed sheet.
 * This lists them, newest coverage first, so a reviewer can see what was
 * actually on file before approving.
 *
 * Rendered only when there is something to show — an empty section would
 * read as "no documents exist", when the honest meaning is "nothing has
 * been backfilled into the Tracker for this container yet". The matching is
 * done server-side (_trackerEntriesFor in expiry.service.js); client names
 * must agree, so a container re-leased to someone else never shows the
 * previous client's paperwork.
 */
function TrackerSection({ entries }) {
  if (!entries?.length) return null;
  return (
    <>
      <p className={styles.sectionTitle}>PO &amp; Agreement Tracker</p>
      <div className={styles.detail}>
        {entries.map((e, i) => (
          <div className={styles.detailRow} key={`${e.type}-${e.startDate}-${e.poNo}-${i}`}>
            <span className={styles.detailLabel}>
              {e.type}
              {e.poNo ? ` · ${e.poNo}` : ''}
            </span>
            <span className={styles.detailValue}>
              {[e.startDate, e.endDate].filter(Boolean).join(' → ') || '—'}
              {e.fileUrl ? <> · {renderCellValue(e.fileUrl)}</> : ''}
            </span>
          </div>
        ))}
      </div>
    </>
  );
}

function DecisionSection({ containerNo, rowNum, onDecided }) {
  const [remarks, setRemarks] = useState('');
  // 'approved' | 'rejected' while that decision's own request is in flight —
  // also disables the OTHER button, so one click can't fire both decisions.
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState('');

  const decide = async (decision) => {
    // Send Back (the 'rejected' decision — it reopens the record in Renew &
    // Document's own Pending list, not a terminal rejection) NEEDS a remark:
    // it's the submitter's only way to know what to fix. The label always
    // said "required to reject"; nothing actually enforced it until now.
    if (decision === 'rejected' && !remarks.trim()) {
      setError('Add a remark saying why this is being sent back.');
      return;
    }
    setError('');
    setBusy(decision);
    try {
      const result = await submitApprovalDecision({ containerNo, decision, remarks, rowNum });
      if (result === 'INVALID_STATE') setError('Already decided by someone else.');
      else onDecided();
    } catch (e) {
      setError(apiErrorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className={styles.remarksSection}>
      <p className={styles.sectionTitle}>Decision</p>
      <label className={styles.field}>
        <span className={styles.detailLabel}>Remarks (required to send back)</span>
        <textarea
          className={styles.textarea}
          value={remarks}
          onChange={(e) => { setRemarks(e.target.value); if (error) setError(''); }}
          rows={4}
          disabled={!!busy}
          placeholder="Add a remark…"
        />
      </label>
      {error && <p className={styles.error}>{error}</p>}
      <div className={styles.composerActions}>
        <Button size="sm" variant="primary" loading={busy === 'approved'} disabled={!!busy} onClick={() => decide('approved')}>Approve</Button>
        {/* Secondary, not danger — same colour convention Off-Lease's own
            Send Back uses: this reopens the record for correction, it
            doesn't terminate anything (unlike a true Reject elsewhere in
            this app). */}
        <Button size="sm" variant="secondary" loading={busy === 'rejected'} disabled={!!busy} onClick={() => decide('rejected')}>Send Back</Button>
      </div>
    </div>
  );
}
