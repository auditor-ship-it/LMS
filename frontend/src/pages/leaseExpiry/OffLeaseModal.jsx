import { useEffect, useRef, useState } from 'react';
import { Modal, Button, FileUpload } from '../../components/ui/index.js';
import { fetchNextLeaseId } from '../../services/stage.service.js';
import styles from './OffLeaseModal.module.css';

const ACCEPT = '.pdf,.jpg,.jpeg,.png,.gif,.eml,.msg';

/* Today in the yyyy-mm-dd shape a native date input needs, built from LOCAL
   parts rather than toISOString() — that converts to UTC first, which in IST
   hands back YESTERDAY for most of the evening. */
const todayStr = () => {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return [d.getFullYear(), pad(d.getMonth() + 1), pad(d.getDate())].join("-");
};

/** Both dates travel as 'YYYY-MM-DD' (what a native date input gives and
 *  what Stage 1 stores), so the arithmetic is done on UTC midnights built
 *  from the y/m/d parts — never `new Date(str)` plus a local subtraction,
 *  which can come back 29.96 days across a DST boundary and flip the
 *  30-day test below. */
const addDaysIso = (iso, n) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || '');
  if (!m) return '';
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  d.setUTCDate(d.getUTCDate() + n);
  const pad = (x) => String(x).padStart(2, '0');
  return [d.getUTCFullYear(), pad(d.getUTCMonth() + 1), pad(d.getUTCDate())].join('-');
};

const daysBetweenIso = (a, b) => {
  const x = /^(\d{4})-(\d{2})-(\d{2})$/.exec(a || '');
  const y = /^(\d{4})-(\d{2})-(\d{2})$/.exec(b || '');
  if (!x || !y) return null;
  return Math.round((Date.UTC(+y[1], +y[2] - 1, +y[3]) - Date.UTC(+x[1], +x[2] - 1, +x[3])) / 86400000);
};

/** The notice period the client is owed. Under this, Remarks stops being
 *  optional — see NOTICE_DAYS' use in handleSubmit. Mirrors Stage 1's own
 *  billingRemarkRequired (stageFields.js), deliberately the same number in
 *  both places so the two forms cannot disagree about when an explanation
 *  is needed. */
const NOTICE_DAYS = 30;

/**
 * Lease Expiry's "Off-Lease" confirmation — captures who requested/handled
 * it (Person Name, required) and an optional Remarks before the container
 * actually enters Off-Lease Stage 1. Same shape as Stage 1's own HoldModal
 * (frontend/src/pages/stages/HoldModal.jsx) and Stage 1A's RejectModal
 * (frontend/src/pages/offLease/RejectModal.jsx) — captured once, at
 * creation time, since Off-Lease Tracking has no other narrative field
 * until Stage 1's own form is filled in later.
 *
 * Doubles as the BULK version: pass `items` (array) instead of `item` and
 * the same Person Name/Remarks applies to every selected container — same
 * convention as RenewModal.jsx/RejectModal.jsx.
 *
 * Email Confirmation (required) — explicit request 2026-11-16 ("add the
 * one emails confirmation upload"): the client's own email confirming this
 * off-lease, uploaded here alongside Person Name/Remarks and written to
 * the SAME new tracking row (OL_EMAIL_CONFIRMATION_COL in
 * offlease.service.js). `onSubmit` receives the already-uploaded file's
 * URL as `emailConfirmationUrl` — uploading is this modal's own job so the
 * caller (LeaseExpiryPage.jsx) doesn't need its own upload step.
 *
 * "Location Change" checkbox — explicit follow-up 2026-11-16 ("location
 * change click check box agar yah click karuga tabhi new lease navigatio
 * add karo"): unchecked by default, a plain Off-Lease exactly as before.
 * Checked, this container ALSO gets queued into the new "New Lease"
 * sidebar page (pending redeployment at a new location) — see
 * newLeaseQueue.service.js on the backend. Bulk mode has no checkbox of
 * its own; it's single-container-only, same reasoning the Email
 * Confirmation upload already applies per-container in bulk (one shared
 * file for every selected container), kept simple since a location change
 * is inherently a one-container-at-a-time decision.
 */
export function OffLeaseModal({ open, item, items, submitting, error, onClose, onSubmit, onUploadFile }) {
  const [personName, setPersonName] = useState('');
  const [remarks, setRemarks] = useState('');
  /* Off-Lease Intimation Date — explicit request 2026-12-10. Captured here
     so the tracking row is created with col_10 already set and Stage 1 opens
     with it filled instead of being re-keyed. Defaults to today and stays
     editable: an intimation is often logged a day or two after the client
     actually raised it. */
  const [intimationDate, setIntimationDate] = useState(todayStr);
  /* Final Billing Date — explicit request 2026-12-10, defaulted to the
     intimation date plus the 30-day notice period. `billingTouched` keeps
     that default following the intimation date only until the user edits it
     by hand; after that their value stands, because silently resetting a
     date someone just typed is worse than a stale default. */
  const [finalBillingDate, setFinalBillingDate] = useState(() => addDaysIso(todayStr(), NOTICE_DAYS));
  const [billingTouched, setBillingTouched] = useState(false);
  /* The CLIENT's own email address(es) — explicit request 2026-12-10
     ("add the emails id type emails fromat"), made compulsory the same day
     ("complusory"). Distinct from the Email Confirmation upload below,
     which is the client's mail as a FILE; this is the address itself.
     Several are allowed, comma-separated, which is why the input carries
     `multiple` — without it the browser rejects anything with a comma. */
  const [clientEmailId, setClientEmailId] = useState('');
  const [emailConfirmationFile, setEmailConfirmationFile] = useState(null);
  const [locationChange, setLocationChange] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState('');
  const bulk = Array.isArray(items);
  /* Off-Lease ID preview — explicit request 2026-12-28 (the ID must be
     generated when the form is opened). Preview only: the real number is taken
     at submit, so opening and cancelling never burns one. Two people opening at
     the same moment can see the same preview; whoever submits second gets the
     next number, and the record shows the real one. */
  const [leaseIdPreview, setLeaseIdPreview] = useState('');
  /* BUG FOUND AND FIXED 2026-11-24 (live report — "Could not upload the
     email confirmation" shown even though the upload succeeded): the Submit
     button is only disabled once `uploading` state is set, and React state
     updates are not synchronous — a quick double-click on a slow network
     could fire handleSubmit twice before the first render re-disables the
     button, sending the SAME file to Drive twice at once. The second of the
     two concurrent submits then raced the first one's record creation
     (onSubmit), and its own failure was reported as an upload failure even
     though the Drive upload itself had gone through fine. A plain ref (not
     state) blocks re-entry the instant the first click starts, with no
     render delay to race. */
  const submittingRef = useRef(false);

  useEffect(() => {
    if (!open || bulk) { setLeaseIdPreview(''); return undefined; }
    let live = true;
    setLeaseIdPreview('');
    fetchNextLeaseId().then((id) => { if (live) setLeaseIdPreview(id || ''); }).catch(() => {});
    return () => { live = false; };
  }, [open, item, bulk]);

  useEffect(() => {
    if (open) { setPersonName(''); setRemarks(''); setIntimationDate(todayStr()); setFinalBillingDate(addDaysIso(todayStr(), NOTICE_DAYS)); setBillingTouched(false); setClientEmailId(''); setEmailConfirmationFile(null); setLocationChange(false); setUploadError(''); submittingRef.current = false; }
  }, [open, item, items]);

  if (!bulk && !item) return null;
  if (bulk && !items.length) return null;

  /* Recomputed every render rather than stored: derived state that can go
     stale is how a form ends up demanding a remark it no longer needs. */
  const noticeDays = daysBetweenIso(intimationDate, finalBillingDate);
  const shortNotice = noticeDays !== null && noticeDays < NOTICE_DAYS;

  /* The default tracks the intimation date until the user edits the billing
     date themselves — then it is theirs and we leave it alone. */
  const handleIntimationChange = (v) => {
    setIntimationDate(v);
    if (!billingTouched) setFinalBillingDate(addDaysIso(v, NOTICE_DAYS));
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (submittingRef.current) return;
    if (!personName.trim()) return;
    if (!intimationDate) { setUploadError('Off-Lease Intimation Date is required.'); return; }
    if (!finalBillingDate) { setUploadError('Final Billing Date is required.'); return; }
    /* Made compulsory 2026-12-10 ("complusory"). Checked here as well as via
       the input's own `required`: native validation only fires on a real form
       submit, and this modal reports every other problem through uploadError,
       so one path keeps the messages consistent. */
    if (!clientEmailId.trim()) { setUploadError('Client Email is required.'); return; }
    if (shortNotice && !remarks.trim()) {
      setUploadError(`Final Billing Date is only ${noticeDays} day${noticeDays === 1 ? '' : 's'} after the intimation date — add a remark explaining why the client is getting less than ${NOTICE_DAYS} days' notice.`);
      return;
    }
    if (!emailConfirmationFile) { setUploadError('Email confirmation is required.'); return; }
    submittingRef.current = true;
    setUploadError('');
    setUploading(true);
    try {
      /* The container numbers travel WITH the upload — BUG FOUND AND FIXED
         2026-12-11 (SZLU9656796 / SZLU9181601 raised with a file attached,
         both landing blank; the file itself reached Drive, queued with
         attachTo: null because this call named no target at all).

         Every other upload in the app attaches by row number, which this
         one cannot: the Off-Lease Tracking row does not exist yet — it is
         created from the onSubmit below, using the URL this returns. So it
         attaches by CONTAINER instead, and the retry worker resolves the
         row once the upload finally succeeds (see upload.controller.js's
         offleaseEmailConfirmation target). Without this, a quota outage at
         exactly this moment loses the file silently and the user is never
         told — they see a container raised with no mail against it. */
      const containerNos = (bulk ? items : [item])
        .map((it) => String(it?.row?.[0] || '').trim())
        .filter(Boolean);
      const emailConfirmationUrl = await onUploadFile(emailConfirmationFile, {
        attach: 'offleaseEmailConfirmation',
        containerNos
      });
      onSubmit({ personName: personName.trim(), remarks: remarks.trim(), emailConfirmationUrl, locationChange, intimationDate, finalBillingDate, clientEmailId: clientEmailId.trim() });
    } catch (e2) {
      setUploadError('Could not upload the email confirmation — try again.');
      submittingRef.current = false;
    } finally {
      setUploading(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={bulk ? `Off-Lease — ${items.length} containers` : 'Off-Lease Container'}
      width="440px"
    >
      <form onSubmit={handleSubmit} className={styles.form}>
        {bulk ? (
          <div className={styles.field}>
            <span className={styles.label}>Containers ({items.length})</span>
            <div className={styles.bulkList}>{items.map((it) => it.row?.[0]).join(', ')}</div>
          </div>
        ) : (
          <label className={styles.field}>
            <span className={styles.label}>Container</span>
            <input type="text" value={item.row?.[0] || ''} disabled />
          </label>
        )}
        {bulk ? (
          <p className={styles.hint}>An Off-Lease ID is assigned to each container automatically.</p>
        ) : (
          <label className={styles.field}>
            <span className={styles.label}>Off-Lease ID</span>
            <input type="text" value={leaseIdPreview || 'Generating…'} disabled />
          </label>
        )}
        <label className={styles.field}>
          <span className={styles.label}>Person Name *</span>
          <input
            type="text"
            value={personName}
            onChange={(e) => setPersonName(e.target.value)}
            placeholder="Who requested this off-lease?"
            required
            autoFocus
          />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>Off-Lease Intimation Date *</span>
          <input
            type="date"
            value={intimationDate}
            onChange={(e) => handleIntimationChange(e.target.value)}
            required
          />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>Final Billing Date *</span>
          <input
            type="date"
            value={finalBillingDate}
            onChange={(e) => { setFinalBillingDate(e.target.value); setBillingTouched(true); }}
            required
          />
          {noticeDays !== null && (
            <span className={shortNotice ? styles.warnHint : styles.hint}>
              {shortNotice
                ? `${noticeDays} day${noticeDays === 1 ? '' : 's'} notice — under ${NOTICE_DAYS}, so a remark is required below.`
                : `${noticeDays} days notice.`}
            </span>
          )}
        </label>
        <label className={styles.field}>
          <span className={styles.label}>{shortNotice ? 'Remarks / Comment *' : 'Remarks / Comment'}</span>
          <textarea
            rows={3}
            value={remarks}
            onChange={(e) => setRemarks(e.target.value)}
            placeholder={shortNotice ? 'Why is the client getting less than 30 days notice?' : 'Optional'}
          />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>Client Email *</span>
          <input
            type="email"
            multiple
            required
            value={clientEmailId}
            onChange={(e) => setClientEmailId(e.target.value)}
            placeholder="client@example.com (comma-separate several)"
          />
        </label>
        <div className={styles.field}>
          <span className={styles.label}>Email Confirmation *</span>
          <FileUpload
            label={emailConfirmationFile ? `Selected: ${emailConfirmationFile.fileName}` : 'Upload email confirmation'}
            accept={ACCEPT}
            onSelected={setEmailConfirmationFile}
          />
        </div>
        {!bulk && (
          <label className={styles.checkboxField}>
            <input type="checkbox" checked={locationChange} onChange={(e) => setLocationChange(e.target.checked)} />
            <span>Location Change — this container will be redeployed at a new location once off-leased</span>
          </label>
        )}

        {(error || uploadError) && <p className={styles.error}>{error || uploadError}</p>}

        <div className={styles.footer}>
          <Button type="button" variant="secondary" onClick={onClose} disabled={submitting || uploading}>Cancel</Button>
          <Button type="submit" variant="primary" loading={submitting || uploading}>
            {bulk ? `Off-Lease ${items.length}` : 'Off-Lease'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
