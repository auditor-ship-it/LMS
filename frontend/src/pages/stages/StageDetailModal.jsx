import { RefundCalcTable } from '../refunds/RefundCalcTable.jsx';
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { jsPDF } from 'jspdf';
import { Button } from '../../components/ui/Button.jsx';
import { FileUpload } from '../../components/ui/FileUpload.jsx';
import { renderCellValue } from '../../components/ui/CellValue.jsx';
import { Icon } from '../../components/ui/Icon.jsx';
import { StatusBadge } from '../../components/ui/StatusBadge.jsx';
import { LoadingState } from '../../components/ui/LoadingState.jsx';
import { ErrorState } from '../../components/ui/ErrorState.jsx';
import { RichTextEditor } from '../../components/ui/RichTextEditor.jsx';
import { apiErrorMessage, apiQuotaRetrySeconds } from '../../shared/auth/index.js';
import { fetchStageDetail, fetchCardEnrichment, fetchAgreementPoPdf, fetchNextLeaseId, fetchSdRefundsForContainer, submitStage, submitMoveToStage, submitMoveToStageClientToClientPending, submitSendBack, submitSendBackFromBilling, submitVoucherRaised, submitPaymentDone, submitHold, submitDispute } from '../../services/stage.service.js';
import { lookupContainer, fetchRemarkThread, postRemark, editRemark, removeRemark, saveFinalConfirmationTableData } from '../../services/offLease.service.js';
import { RejectModal } from '../offLease/RejectModal.jsx';
import { GateOutPhotos } from '../offLease/GateOutPhotos.jsx';
import { HoldModal } from './HoldModal.jsx';

import { RefundSubmitForm } from '../refunds/RefundSubmitForm.jsx';
import { exportLookupToPdf } from '../offLease/lookupExport.js';
import { getOutstanding, getOffLeaseContainerDetail } from '../../api/offlease.api.js';
import { usePermission } from '../../hooks/usePermission.js';
import { uploadStageFile } from '../../services/upload.service.js';
import { useAsync } from '../../hooks/useAsync.js';
import { lazy, Suspense } from 'react';

/* Lazy, not a static import — Three.js alone is ~600KB minified, and a
   static import pulled it into THIS file's own chunk, which every Off-Lease
   page loads (StageDetailModal is shared by every stage, not just this
   one). Deferred so that weight only downloads the moment Stage 4 is
   actually opened. */
const Inspection3DView = lazy(() => import('./Inspection3DView.jsx').then((m) => ({ default: m.Inspection3DView })));
import { BASE_FIELDS, STAGE_FIELDS, cabinExpectedQty, normaliseSize, sanitizeCabinAvailable, isFaultStatus, SOUND_STATUSES } from './stageFields.js';
import { stageCaption, PARK_STAGES } from '../../constants/stages.js';
import { formatActionTimestamp } from '../../utils/formatDateTime.js';
import styles from './StageDetailModal.module.css';

/** Invoice numbers are spelled with different separators and case across the
 *  two systems; compared on alphanumerics alone so they still match. */
const normInvoiceNo = (v) => String(v ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

/* Shared with the Billing form's own Outstanding Amount / Estimated repair
   charges billed prefill below — the Gate-In form's "Estimated repair
   budget" is free text ("INR 3000", "25K", "arround 2000/-"), not a number
   field, so a plain Number(v) only matched a handful of clean digit-only
   rows. Strip currency words/commas, expand a trailing K/k as thousands,
   then take the first number in whatever's left — genuinely non-numeric text
   (NA, No, "will know after inspection") still has no digit to find and
   stays null. */
function parseCostFigure(v) {
  let s = String(v ?? '').trim();
  if (!s) return null;
  s = s.replace(/₹|inr|rs\.?/gi, '').trim();
  const k = s.match(/^(\d+(?:\.\d+)?)\s*k$/i);
  if (k) return Number(k[1]) * 1000;
  const m = s.replace(/,/g, '').match(/\d+(?:\.\d+)?/);
  if (!m) return null;
  const n = Number(m[0]);
  return Number.isFinite(n) ? n : null;
}

/**
 * Detail/edit form for one Off-Lease row at one stage. Fields shown are
 * exactly STAGE_FIELDS[stageNumber] (never hand-written per stage — Stage 6
 * alone has 53). Pre-filled via GET /offlease/:containerNo/stage/:stage; submits
 * only the visible field keys back to POST /offlease/:containerNo/stage/:stage.
 */
// The heading comes from stageCaption(stageNumber), so no label prop is needed.
export function StageDetailModal({ stageNumber, containerNo, rowNum, readOnly, identityOnly, movement, transport, delivery, inline, onClose, onSaved }) {
  const { canAct } = usePermission();
  const fields = STAGE_FIELDS[stageNumber] || [];
  const { data, loading, error, reload } = useAsync(() => fetchStageDetail(containerNo, stageNumber, rowNum), [containerNo, stageNumber, rowNum]);
  const { data: leaseIdPreview } = useAsync(
    () => (stageNumber === 1 ? fetchNextLeaseId() : Promise.resolve(null)),
    [stageNumber]
  );
  /* Order No / Transportation One Way & Return Way — explicit report
     2026-10-01: fetching these inline with the stage detail above made the
     modal slow to open. Fetched separately so the modal opens immediately on
     `data` and these fill in a moment later (BASE_FIELDS reads
     `enrichment?.[f.key] ?? data?.[f.key]` below) — same
     fetch-alongside-not-blocking pattern as billingDetail/kamLookup further
     down in this file. Genuinely SLOW on a container with no STAGE-9 record
     yet (a multi-sheet fallback scan, confirmed live up to a minute) — kept
     separate from fastEnrichment below for exactly that reason. */
  const { data: enrichment } = useAsync(() => fetchCardEnrichment(containerNo, rowNum), [containerNo, rowNum]);
  /* Agreement PDF / PO PDF / Email ID — split out 2026-10-03 (explicit
     request: "same this", after Pending Approval's identical fields were
     found stuck waiting on the slow lookup above) into their own fast,
     Deployed-sheet-only fetch — see getOffLeaseAgreementPoPdf's own doc
     comment on the backend. */
  const { data: fastEnrichment } = useAsync(() => fetchAgreementPoPdf(containerNo), [containerNo]);

  const [values, setValues] = useState({});
  const [pendingFiles, setPendingFiles] = useState({});
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [reportBusy, setReportBusy] = useState(false);


  /* Stage 1 (Intimation) "Hold" — explicit bug report 2026-10-30 ("HOLD
     button not show"): this action already existed from the Stage 1
     pending-queue LIST (StagePageBase.jsx's row-level Hold button, same
     HoldModal/submitHold), but was never offered from inside this
     per-container detail form — the only way to hold a record was to find
     it in that separate list view first. Same capture-a-remark-first shape
     as Send Back below, reusing the same HoldModal the list view uses. */
  const [holdOpen, setHoldOpen] = useState(false);
  const [holdBusy, setHoldBusy] = useState(false);
  const [holdError, setHoldError] = useState('');
  // 'hold' | 'dispute' — see StagePageBase's own holdMode comment.
  const [holdMode, setHoldMode] = useState('hold');
  const handleHoldSubmit = async (remarks) => {
    setHoldBusy(true);
    setHoldError('');
    try {
      await (holdMode === 'dispute' ? submitDispute : submitHold)(containerNo, remarks, rowNum, stageNumber);
      setHoldOpen(false);
      onSaved?.();
      onClose();
    } catch (e) {
      setHoldError(apiErrorMessage(e));
    } finally {
      setHoldBusy(false);
    }
  };

  /* Stage 5 (Billing Reconciliation) "Send Back" to Stage 1 — reopens both
     stages for correction (see backend saveOffLeaseSendBackFromBilling's
     doc comment). Same capture-a-remark-first shape as the Approval desk's
     own Send Back (OffLeasePage.jsx), reusing the same modal. */
  const [sendBackOpen, setSendBackOpen] = useState(false);
  const [sendBackBusy, setSendBackBusy] = useState(false);
  const [sendBackError, setSendBackError] = useState('');
  const handleSendBackSubmit = async (remarks) => {
    setSendBackBusy(true);
    setSendBackError('');
    try {
      await submitSendBackFromBilling(containerNo, remarks, rowNum);
      setSendBackOpen(false);
      onSaved?.();
      onClose();
    } catch (e) {
      setSendBackError(apiErrorMessage(e));
    } finally {
      setSendBackBusy(false);
    }
  };

  /* Invoices for this container, from the Billing Sales sheet. Fetched only on
     the Billing stage, and scoped by Lease ID so a container off-leased twice
     resolves to this record rather than the "which one?" response. */
  const { data: billingDetail } = useAsync(
    () => (stageNumber === BILLING_STAGE && containerNo
      ? lookupContainer(containerNo, data?.col_1 || '')
      : Promise.resolve(null)),
    [stageNumber, containerNo, data?.col_1]
  );
  const billing = billingDetail?.billing?.records?.length ? billingDetail.billing : null;

  /* Stage 6 (SD Refunds) AND Stage 7 (Payment Status) both need this
     container's SD Refund entries — Stage 6 to show the submission form/
     status, Stage 7 to display that SAME HOD/CEO decision again as the first
     two steps of its own payment pipeline (explicit request 2026-10-03 —
     NOT a second approval, just the same one shown here too; see
     PAYMENT_STATUS_STAGE's own doc comment). Reloaded via `reload` after a
     fresh VR/UTR submission, same as the main stage-detail data. */
  const { data: sdRefunds, reload: reloadSdRefunds } = useAsync(
    () => ((stageNumber === SD_REFUNDS_STAGE || stageNumber === PAYMENT_STATUS_STAGE) && containerNo ? fetchSdRefundsForContainer(containerNo) : Promise.resolve(null)),
    [stageNumber, containerNo]
  );
  /* fetchSdRefundsForContainer is keyed by CONTAINER NUMBER alone — it can
     hold entries for a DIFFERENT lease of the same container (a re-lease to
     a different client after an earlier lease ended). BUG FOUND AND FIXED
     2026-11-04 (explicit report, live on TRIU6617353 — same root cause as
     OrderBookView.jsx/PipelineDashboard.jsx's own fixes earlier today):
     every use below used to take sdRefunds[0] (the single most-recent entry
     for the container) completely unscoped, so OF0048/Kirloskar — which
     has never even reached Stage 6 — showed OF0090/Zenfold's real pending
     refund as its own. Scoped here once, reused everywhere below instead of
     the raw `sdRefunds`.
     SECOND BUG FOUND AND FIXED 2026-11-10 (explicit report, same
     TRIU6617353/OF0048, reached via ContainerDetailPage.jsx's inline Stage
     6 — see ContainerDetailPage.jsx's own `refund` doc comment for the
     identical mistake found there first): the "exactly one entry for the
     whole container" fallback fired even when that one entry carried an
     EXPLICIT, non-matching offLeaseId (Zenfold's own OF0090) — it was meant
     only for genuinely ambiguous legacy data (no offLeaseId captured at
     all). An entry tagged for a different, real lease can never belong to
     this one, so it must not be borrowed either. */
  const scopedSdRefunds = sdRefunds == null ? sdRefunds : (() => {
    const exact = sdRefunds.filter((r) => r.offLeaseId && data?.col_1 && r.offLeaseId === data.col_1);
    if (exact.length) return exact;
    return (sdRefunds.length === 1 && !sdRefunds[0].offLeaseId) ? sdRefunds : [];
  })();

  /* Stage 7 (Payment Status)'s "Voucher Raised" — explicit request
     2026-10-03. Originally a plain button with no field of its own (see
     PAYMENT_STATUS_STAGE's doc comment); a Voucher Number was added
     2026-11-19 ("vr no show hone chhaiye hai" — VR showed "Completed" with
     no number next to it, unlike UTR's own real number right below it) —
     same busy/error-handling shape as the Hold/Send Back actions elsewhere
     in this file. `reload` (not reloadSdRefunds) because VR lives on
     OL_SHEET's own row (`data`), not the Refunds sheet. A record marked VR
     Completed BEFORE this field existed has no number on file — shows "—",
     same as any other blank historical field, not re-askable after the fact.
     SAME DAY, follow-up ("vr no bhi hai and utr bhi hai... yah vr no fetch
     ho raha hai"): pre-fill this input from Accounts' own "A/C FMS"
     workbook (data._acFmsVoucher.vrNumber) once it's there, same blank-only
     pattern the col_306/col_308/col_351 effects above use — still editable
     (Accounts may not have recorded it there yet), just no longer a blank
     box someone has to retype a number into that's already on file
     elsewhere. */
  const [vrBusy, setVrBusy] = useState(false);
  const [vrError, setVrError] = useState('');
  const [vrNumberInput, setVrNumberInput] = useState('');
  useEffect(() => {
    const fetched = String(data?._acFmsVoucher?.vrNumber ?? '').trim();
    if (fetched) setVrNumberInput((prev) => (prev.trim() ? prev : fetched));
  }, [data]);
  const handleVoucherRaised = async () => {
    const vrNo = vrNumberInput.trim();
    if (!vrNo) { setVrError('Voucher Number is required.'); return; }
    setVrBusy(true);
    setVrError('');
    try {
      await submitVoucherRaised(containerNo, rowNum, vrNo);
      await reload();
    } catch (err) {
      setVrError(apiErrorMessage(err));
    } finally {
      setVrBusy(false);
    }
  };

  /* Stage 7 full auto-complete — explicit request 2026-11-19 ("vr and utr
     fethc ho gya tho automaticlly next stage pe jayega samjhe"), confirmed
     via AskUserQuestion ("auto-save silently the moment both are fetched"):
     once Accounts' own A/C FMS already has BOTH a VR Number and a UTR
     reference for this container, nobody needs to click Mark Voucher
     Raised or Save Stage by hand — this stage completes itself the moment
     that data is confirmed, the same two actions a person would otherwise
     take one at a time. Runs VR first, then (once the reload after it
     shows VR Completed) UTR, so this reuses the exact same submit calls
     and the exact same backend guards (Stage 6 CEO-approved, etc.) manual
     entry does — nothing about the validation path is skipped, only the
     button clicks are.
     autoCompleteBusyRef (a ref, not state) only stops a SECOND, concurrent
     attempt from firing while one is already in flight — it is NOT a
     per-container "already ran once" latch. BUG FOUND AND FIXED 2026-11-21
     (explicit report, live on SZLU2011901/OF0029 — VR genuinely completed
     on its own, but UTR never followed even after reload): the original
     version set a ref keyed to `containerNo` on the VR branch and never
     cleared it on SUCCESS, only on error — so the very next render (after
     VR's own reload() brought back data.col_348 === 'Completed') hit the
     top-level guard and returned immediately, before ever reaching the UTR
     branch below it. Always reset in `finally` now, so each render is free
     to advance to whichever step is still outstanding. */
  const autoCompleteBusyRef = useRef(false);
  useEffect(() => {
    if (stageNumber !== PAYMENT_STATUS_STAGE || !data) return;
    if (autoCompleteBusyRef.current) return;
    const fetchedVr = String(data._acFmsVoucher?.vrNumber ?? '').trim();
    const fetchedUtr = String(data._acFmsVoucher?.utr ?? '').trim();
    if (!fetchedVr || !fetchedUtr) return; // need BOTH known before auto-completing

    if (data.col_348 !== 'Completed') {
      autoCompleteBusyRef.current = true;
      (async () => {
        try {
          await submitVoucherRaised(containerNo, rowNum, fetchedVr);
          await reload();
        } catch (err) {
          setVrError(apiErrorMessage(err));
        } finally {
          autoCompleteBusyRef.current = false;
        }
      })();
      return;
    }

    if (!String(data.col_351 ?? '').trim()) {
      autoCompleteBusyRef.current = true;
      (async () => {
        try {
          await submitStage(containerNo, stageNumber, { col_351: fetchedUtr }, rowNum);
          await reload();
        } catch (err) {
          setSaveError(apiErrorMessage(err));
        } finally {
          autoCompleteBusyRef.current = false;
        }
      })();
    }
  }, [stageNumber, data, containerNo, rowNum]);

  /* Stage 8 (Payment Done) — explicit request 2026-11-19 ("add the one
     stage add stage 8 paymnet done"), confirmed via AskUserQuestion:
     Accounts/Finance's own confirmation that the bank transfer actually
     cleared, after Stage 7 (internal 8, data?.col_106) is Completed. Same
     shape as VR's own custom action above — no required field, remark is
     optional. */
  const [pdBusy, setPdBusy] = useState(false);
  const [pdError, setPdError] = useState('');
  const [pdRemark, setPdRemark] = useState('');
  const handlePaymentDone = async () => {
    setPdBusy(true);
    setPdError('');
    try {
      await submitPaymentDone(containerNo, rowNum, pdRemark.trim());
      await reload();
    } catch (err) {
      setPdError(apiErrorMessage(err));
    } finally {
      setPdBusy(false);
    }
  };

  /* Tally outstanding for this container + client, from the Accounts &
     Collection app via our own proxy. Stage 1 only — the figure the
     intimation decision is made against. Removed from Billing (BILLING_STAGE)
     2026-09-23 (explicit request): that app's own login kept failing
     ("Accounts API login failed"), and the resulting error text on the
     Billing form was unwanted noise, not a useful reconciliation aid. */
  const { data: outstanding, loading: outstandingLoading } = useAsync(
    () => (stageNumber === 1 && containerNo
      ? getOutstanding(containerNo, data?.col_5 || '')
      : Promise.resolve(null)),
    [stageNumber, containerNo, data?.col_5]
  );
  /* STAGE-8/9/10 (Movement/Transport/Site Delivery) for the read-only
     Transportation stage. The Stage 2 tab's own grid batch-fetches this for
     every row up front (enrichWithStage8Movements) and passes it down via
     the movement/transport/delivery props — cheap, since it's one shared
     fetch for the whole list. Other entry points into this same modal (the
     Dashboard's order-book chips, OrderBookView.jsx) never fetched this at
     all and never passed the props, so identityOnly rows opened from there
     always rendered every FMS step as "Unavailable" regardless of whether
     the data actually existed — not a caching or backend issue, this view
     simply never wired it up. Self-fetch here whenever the caller didn't
     supply it, rather than requiring every future caller to remember to. */
  const suppliedFms = movement !== undefined || transport !== undefined || delivery !== undefined;
  /* BUG FOUND AND FIXED 2026-11-19 (explicit report, live on CICU3876539/
   * OF0110 — Transportation's own "Client & Container" FMS panel showed
   * "Hetero BioPharma Ltd SEZ Unit-1" while the record's real client, shown
   * right above it, is "Hunger Inc Hospitality"): this self-fetch call left
   * out leaseId/row entirely, even though `rowNum` is already a prop here —
   * getOffLeaseContainerDetail('CICU3876539') alone can only ever pick its
   * FIRST matching Off-Lease Tracking row (the exact "same container number,
   * different client" ambiguity its own doc comment describes, e.g.
   * TRIU6681671), silently returning whichever client happened to match
   * first instead of the record actually on screen. Passing rowNum through
   * (same knownRow param fetchStageDetail above already uses) pins it to
   * THIS exact row, same fix class as every other "container number alone is
   * never a safe join key" bug already found elsewhere in this file. */
  const { data: ownFms, loading: fmsLoading, reload: reloadOwnFms } = useAsync(
    () => (identityOnly && !suppliedFms && containerNo
      ? getOffLeaseContainerDetail(containerNo, undefined, rowNum).then((d) => d?.fms || null)
      : Promise.resolve(null)),
    [identityOnly, suppliedFms, containerNo, rowNum]
  );
  const fmsMovement = suppliedFms ? movement : ownFms?.movement;
  const fmsTransport = suppliedFms ? transport : ownFms?.transport;
  const fmsDelivery = suppliedFms ? delivery : ownFms?.delivery;

  /* Report stages don't close on save — the inspector is offered the report
     for the record they just completed before the modal goes away. */
  const [justSaved, setJustSaved] = useState(false);

  useEffect(() => {
    if (!data) return;
    /* A saved date comes back as the sheet's display text (dd-mm-yyyy), but
       <input type="date"> only accepts yyyy-mm-dd and silently shows blank for
       anything else — so an already-filled stage opened as an empty form. */
    const next = { ...data };
    for (const f of fields) {
      if (f.type !== 'date') continue;
      const m = String(next[f.key] ?? '').trim().match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
      if (m) next[f.key] = `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
    }
    setValues(next);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `fields` is derived from stageNumber; the `|| []` fallback is a new array every render
  }, [data, stageNumber]);

  /* Billing's own "Outstanding Amount" (col_306) and "Estimated repair
     charges billed" (col_308) used to start blank and make the reconciler
     retype figures the form already fetches and shows a few lines above them
     (Accounts & Collection's Net Balance, and the Cost Reference card's
     Inspection/Repair Estimate) — pre-fill each from that same source once it
     arrives, but ONLY while the cell is still genuinely blank. Never overwrite
     a value already on the sheet (someone reconciled this before and the
     figure may have been deliberately adjusted) or one the user just typed —
     functional setValues + a blank-check inside it, not a dependency on
     values itself, so this can't re-fire and clobber a fresh edit. */
  useEffect(() => {
    if (stageNumber !== BILLING_STAGE || !outstanding) return;
    const net = Number.isFinite(Number(outstanding.netBalance)) ? Number(outstanding.netBalance) : parseCostFigure(outstanding.grandTotal);
    if (net == null || !Number.isFinite(net)) return;
    setValues((prev) => (String(prev.col_306 ?? '').trim() !== '' ? prev : { ...prev, col_306: String(net) }));
  }, [stageNumber, outstanding]);

  useEffect(() => {
    if (stageNumber !== BILLING_STAGE || data?._inspectionCost == null) return;
    const est = parseCostFigure(data._inspectionCost);
    if (est == null) return;
    setValues((prev) => (String(prev.col_308 ?? '').trim() !== '' ? prev : { ...prev, col_308: String(est) }));
  }, [stageNumber, data]);

  /* Billing's "Date - Billed Till" (col_307) — explicit request 2026-10-30
     ("auto fetch the final bi9lling date"): same blank-only pre-fill
     pattern as col_306/col_308 above, from Stage 1's own Final Billing Date
     (data._stage1Data.finalBillingDate — already fetched and shown
     read-only in Stage1DataNote just above this form, but never used to
     fill this field itself until now). Needs the same dd-mm-yyyy ->
     yyyy-mm-dd conversion the main data-load effect above does for every
     date field, since this runs from the raw _stage1Data value, not
     through that effect's own field loop. */
  useEffect(() => {
    if (stageNumber !== BILLING_STAGE) return;
    const raw = String(data?._stage1Data?.finalBillingDate ?? '').trim();
    const m = raw.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
    if (!m) return;
    const iso = `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
    setValues((prev) => (String(prev.col_307 ?? '').trim() !== '' ? prev : { ...prev, col_307: iso }));
  }, [stageNumber, data]);

  /* Stage 7 (Payment Status)'s "UTR Number" (col_351) — explicit request
     2026-11-19 ("vr no bhi hai and utr bhi hai... image one se utr
     samjhe"): Accounts' own external "A/C FMS" workbook already records a
     payment reference once a voucher is paid (data._acFmsVoucher.utr, see
     acFmsVoucher.service.js) — pre-fill it the same blank-only way
     col_306/col_308/col_307 above do, rather than asking for a retype of
     something Accounts already has on file. Still editable, and never
     overwrites a real value already saved or just typed. */
  useEffect(() => {
    if (stageNumber !== PAYMENT_STATUS_STAGE) return;
    const utr = String(data?._acFmsVoucher?.utr ?? '').trim();
    if (!utr) return;
    setValues((prev) => (String(prev.col_351 ?? '').trim() !== '' ? prev : { ...prev, col_351: utr }));
  }, [stageNumber, data]);

  useEffect(() => {
    if (inline) return undefined;
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose, inline]);

  /* Lock the page behind while the modal is open. Without it the page keeps
     its own scrollbar alongside the modal's, and scrolling past the end of the
     modal silently scrolls the page underneath. The previous value is restored
     rather than assumed to be "" — another overlay may already have set it. */
  useEffect(() => {
    if (inline) return undefined;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = prev; };
  }, [inline]);

  const setField = (key, v) => setValues((prev) => ({ ...prev, [key]: v }));

  /* A field can carry `requiredIf(values)` instead of a static `required`
     (e.g. Stage 1's Remark — explicit request 2026-10-17: mandatory only
     when Final Billing Date isn't exactly one month after Off-Lease
     Intimation Date) — resolved here, once, so the required-check below,
     the asterisk Labeled renders, and both render paths (the flat grid and
     FormSections) all see an already-resolved `required` without needing
     to know about `requiredIf` themselves. */
  const visibleFields = useMemo(
    () => fields
      .filter((f) => !f.showIf || f.showIf(values))
      .map((f) => (f.requiredIf ? { ...f, required: f.requiredIf(values) } : f)),
    [fields, values]
  );

  /* Fields tagged `inspection` are pulled out of the plain grid and rendered
     as the Good/Damage table instead — grouped by item, so each row can show
     its status radio plus (once Damage is picked, via the field's own showIf)
     the estimate and photo. Everything stays an ordinary field, so required-
     checks, file upload and payload building below are untouched. */
  const { plainFields, cabinRows, checklists } = useMemo(() => {
    const plain = [];
    const cabinByN = new Map(); // n -> { n, item, qty, available, status, photo, remark }
    const groups = new Map();  // group -> Map(n -> row)
    const footers = new Map(); // group -> [field] rendered under that table
    for (const f of visibleFields) {
      if (f.cabin) {
        const { n, item, qty, role } = f.cabin;
        if (!cabinByN.has(n)) cabinByN.set(n, { n, item, qty });
        cabinByN.get(n)[role] = f;
        continue;
      }
      if (f.footerOf) {
        if (!footers.has(f.footerOf)) footers.set(f.footerOf, []);
        footers.get(f.footerOf).push(f);
        continue;
      }
      if (!f.inspection) { plain.push(f); continue; }
      const { group, n, item, role } = f.inspection;
      if (!groups.has(group)) groups.set(group, new Map());
      const byItem = groups.get(group);
      if (!byItem.has(n)) byItem.set(n, { n, item });
      byItem.get(n)[role] = f;
    }
    return {
      plainFields: plain,
      cabinRows: [...cabinByN.values()].sort((a, b) => a.n - b.n),
      checklists: CHECKLISTS
        .filter((c) => groups.has(c.group))
        .map((c) => ({
          ...c,
          rows: [...groups.get(c.group).values()].sort((a, b) => a.n - b.n),
          footer: footers.get(c.group) || []
        }))
    };
  }, [visibleFields]);

  const busy = saving || uploading;

  /**
   * Builds the Off-Lease Container Report from the record as it stands on the
   * server. Generated on demand rather than stored, so it always reflects the
   * saved data and Billing can never open a stale copy.
   */
  const downloadReport = async () => {
    setReportBusy(true);
    setSaveError('');
    try {
      /* Pass this record's Lease ID: a container off-leased more than once has
         several records, and without it the lookup returns the "which one?"
         response — which carries no fields, so the PDF came out blank. */
      const leaseId = values.col_1 || data?.col_1 || '';
      const result = await lookupContainer(containerNo, leaseId);
      if (!result?.found) { setSaveError('Could not load this container for the report.'); return; }
      if (result.multiple) {
        setSaveError(`${containerNo} has ${result.matches.length} off-lease records and this one has no Lease ID to identify it — open it from Container Lookup and pick the client.`);
        return;
      }
      exportLookupToPdf(result);
    } catch (err) {
      setSaveError(`Could not build the report. ${apiErrorMessage(err)}`);
    } finally {
      setReportBusy(false);
    }
  };

  async function handleSubmit(e) {
    e.preventDefault();
    if (readOnly) return;
    setSaveError('');

    for (const f of visibleFields) {
      if (!f.required) continue;
      /* 'imagesToPdf' belongs with the file types here: it also parks its
         payload in pendingFiles until submit. It passed the check anyway,
         but only incidentally — onFile happens to mirror the chosen file's
         NAME into values, so the string branch below saw something. Naming
         it explicitly means Stage 1's now-required Container Photos cannot
         start silently passing or failing if that mirroring ever changes. */
      const isFileField = f.type === 'file' || f.type === 'image' || f.type === 'imagesToPdf';
      const hasValue = isFileField ? (values[f.key] || pendingFiles[f.key]) : String(values[f.key] ?? '').trim();
      if (!hasValue) {
        setSaveError(`"${f.label}" is required`);
        return;
      }
    }

    let finalValues = values;
    const fileKeys = Object.keys(pendingFiles);
    if (fileKeys.length) {
      setUploading(true);
      const uploaded = {};
      for (const key of fileKeys) {
        try {
          // Explicit report 2026-12-05 (Stage 1's "Email Notification" file
          // upload hit a quota hiccup on submit and was never seen again —
          // in Mongo, the app, or the sheet): the save itself correctly
          // never aborted (see the quota catch below), but until now a
          // quota-dropped upload here had no attachTo, so pendingUpload's
          // background retry had nowhere to patch the URL back once Drive
          // accepted it — the file was genuinely lost, not just delayed.
          // `key` is already this stage's own "col_<N>" field key (every
          // stageFields.js file-type field uses that shape) — upload.
          // controller.js's offlease Stage target reads N straight out of
          // it, same rowNum this very save is about to submit against.
          uploaded[key] = await uploadStageFile(pendingFiles[key], { attach: 'offleaseStage', field: key, rowNum });
        } catch (err) {
          /* BUG FOUND AND FIXED 2026-12-03 ("this issue I am facing again
             and again... send back bhi kar raha hu tho aa raha hai" — same
             report also flagged this exact Stage 5 Ledger-upload screen):
             a Drive/Sheets quota hiccup used to abort the WHOLE save, even
             though the file itself is still queued server-side for
             background retry regardless (pendingUpload.service.js, backend
             uploadFile controller) — the user should never see this error
             and should be able to submit and move on. Only a genuine,
             non-quota failure (bad folder config, network error) still
             surfaces and aborts, same as before — see apiQuotaRetrySeconds
             (shared/auth/client.js), which is non-null exactly when the
             backend classified this as a Sheets/Drive quota error (429). */
          if (apiQuotaRetrySeconds(err) != null) {
            uploaded[key] = '';
            continue;
          }
          setSaveError(`File upload failed — save aborted. ${apiErrorMessage(err)}`);
          setUploading(false);
          return;
        }
      }
      finalValues = { ...values, ...uploaded };
      setValues(finalValues);
      setPendingFiles({});
      setUploading(false);
    }

    const payload = {};
    for (const f of visibleFields) {
      // Computed fields are derived server-side (technician cost from hours) —
      // sending them would let a stale client value overwrite the derivation.
      if (f.type === 'computed') continue;
      const v = finalValues[f.key];
      if (v !== '' && v != null) payload[f.key] = v;
    }

    setSaving(true);
    try {
      const message = await submitStage(containerNo, stageNumber, payload, rowNum);
      if (message === 'ALREADY_PROCESSED') {
        setSaveError('This record was already processed by someone else — refreshing…');
        await reload();
      } else if (REPORT_STAGES.includes(stageNumber)) {
        setJustSaved(true);
      } else {
        onSaved();
      }
    } catch (err) {
      setSaveError(apiErrorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  const modalTitle = stageCaption(stageNumber);
  // Stage 6 (SD Refunds) nests RefundSubmitForm, which has its own <form> —
  // see the doc comment at this tag's use below for why that stage renders
  // a plain <div> here instead of <form>.
  const FormTag = stageNumber === SD_REFUNDS_STAGE ? 'div' : 'form';

  return (
    <div className={inline ? styles.inlineWrap : styles.backdrop} onMouseDown={(e) => { if (!inline && e.target === e.currentTarget) onClose(); }}>
      <div className={`${styles.modal} ${inline ? styles.inlinePanel : ''}`} role={inline ? undefined : 'dialog'} aria-modal={inline ? undefined : 'true'} aria-label={modalTitle}>
        <div className={styles.header}>
          <h2 className={styles.title}>{modalTitle}</h2>
          <button type="button" className={styles.closeBtn} onClick={onClose} aria-label="Close">✕</button>
        </div>

        <div className={styles.body}>
          {loading && <LoadingState />}
          {!loading && error && <ErrorState message={error} onRetry={reload} />}

          {justSaved && (
            <div className={styles.savedPanel}>
              <p className={styles.savedTitle}>Stage saved</p>
              <p className={styles.savedHint}>
                {containerNo} is now complete for this stage. Download the inspection report, or close to continue.
              </p>
              {saveError && <div className={styles.error}>{saveError}</div>}
              <div className={styles.savedActions}>
                <Button type="button" variant="primary" loading={reportBusy} onClick={downloadReport}>
                  {reportBusy ? 'Building…' : 'Download Report'}
                </Button>
                <Button type="button" variant="secondary" onClick={onSaved} disabled={reportBusy}>Done</Button>
              </div>
            </div>
          )}

          {/* BUG FOUND AND FIXED 2026-10-03: Stage 6 (SD Refunds) renders
              RefundSubmitForm inside this block, which has its OWN <form>
              (needed on its other host, the standalone SD Refunds page) —
              nesting it inside THIS form made it an invalid nested <form>,
              exactly the hazard RejectModal's own form is deliberately kept
              OUTSIDE this one to avoid (see that comment below). A nested
              form's submit event bubbles to the outer form's onSubmit too,
              so clicking Submit on the SD Refund form also fired THIS
              form's handleSubmit — calling the generic stage-save endpoint
              for a stage with no fields of its own, racing the real submit
              and showing as "nothing happened"/an unrelated loading flash.
              Stage 6 never has fields or a Save Stage button anyway (no
              STAGE_FIELDS[11] entry), so it loses nothing by using a plain
              <div> instead of <form> here (FormTag below) — every other
              stage is unaffected. */}
          {!loading && !error && !justSaved && (
            <FormTag onSubmit={stageNumber === SD_REFUNDS_STAGE ? undefined : handleSubmit}>
              <div className={styles.baseGrid}>
                {BASE_FIELDS.filter((f) => !f.onlyStage || f.onlyStage === stageNumber).map((f) => {
                  // source: 'enrichment' fields come from the separate,
                  // SLOWER enrichment fetch (orderNos/transport* — see that
                  // useAsync call's own doc comment above); 'enrichmentFast'
                  // fields (agreementUrl/poPdfUrl/deployedEmailId) come from
                  // the dedicated fast one instead — everything else
                  // (including col_N and createdBy) comes from the fast
                  // stage-detail fetch (`data`).
                  const fromEnrichment = f.source === 'enrichment';
                  const fromFastEnrichment = f.source === 'enrichmentFast';
                  const enrichmentLoading = (fromEnrichment && !enrichment) || (fromFastEnrichment && !fastEnrichment);
                  const val = fromEnrichment ? enrichment?.[f.key] : fromFastEnrichment ? fastEnrichment?.[f.key] : data?.[f.key];
                  return (
                  <div key={f.key} className={styles.baseItem}>
                    <span className={styles.baseLabel}>{f.label}</span>
                    <span className={styles.baseValue}>
                      {f.link
                        ? (val
                          ? (
                            <a
                              className={styles.invFileBtn}
                              href={val}
                              target="_blank"
                              rel="noreferrer"
                              title={`Open ${f.label}`}
                              aria-label={`Open ${f.label}`}
                            >
                              <Icon name="external" />
                            </a>
                          )
                          : (enrichmentLoading ? '…' : '—'))
                        : f.key === 'col_1' && !data?.[f.key] && leaseIdPreview
                          ? `${leaseIdPreview} (auto)`
                          : (val || (enrichmentLoading ? '…' : '—'))}
                    </span>
                  </div>
                  );
                })}
              </div>

              {/* Explicit request 2026-10-01: "if a request is sent back from
                  Stage 1A, show the send-back remark and clearly indicate
                  that the request was sent back from Stage 1A". Set by
                  getOffLeaseStageDetail (Stage 1 only) from the Intimation
                  Approval columns' 'Sent Back' marker — see that function's
                  own doc comment. Purely informational (unlike SendBackPanel
                  below, there's nothing to undo here — fixing and
                  resubmitting Stage 1 itself is what clears this). */}
              {!!data?._sentBackFrom1A?.active && (
                <div className={styles.savedPanel}>
                  <p className={styles.savedTitle}>Sent back from Stage 1A (Intimation Approval)</p>
                  <p className={styles.savedHint}>
                    {data._sentBackFrom1A.remark || 'No remark given.'}
                    {data._sentBackFrom1A.by ? ` — by ${data._sentBackFrom1A.by}` : ''}
                    {data._sentBackFrom1A.timestamp ? ` on ${data._sentBackFrom1A.timestamp}` : ''}
                  </p>
                </div>
              )}

              {/* Any send-back to Stage 1 (Billing, Approval, …): the note shown
                  here as a banner, not inside the Remark box (request
                  2026-12-30). The Stage 1A one above already has its own
                  banner, so this one stays out of its way. */}
              {!!data?._sentBackNote?.note && !data?._sentBackFrom1A?.active && (
                <div className={styles.savedPanel}>
                  <p className={styles.savedTitle}>Sent back to Stage 1{data._sentBackNote.reason ? ` — ${data._sentBackNote.reason}` : ''}</p>
                  <p className={styles.savedHint}>
                    {data._sentBackNote.note}
                    {data._sentBackNote.by ? ` — by ${data._sentBackNote.by}` : ''}
                    {data._sentBackNote.at ? ` on ${data._sentBackNote.at}` : ''}
                  </p>
                </div>
              )}

              {/* Stage 6 (SD Refunds) send-back — request 2026-12-23: the approver's
                  remarks, who and when, while the corrected bill is still awaited,
                  plus the full send-back history of this container. */}
              {!!data?._sentBackFromSd?.active && (
                <div className={styles.savedPanel}>
                  <p className={styles.savedTitle}>Sent back from SD Refund approval{data._sentBackFromSd.level ? ` (${data._sentBackFromSd.level.toUpperCase()})` : ''}</p>
                  <p className={styles.savedHint}>
                    {data._sentBackFromSd.remarks || 'No remark given.'}
                    {data._sentBackFromSd.by ? ` — by ${data._sentBackFromSd.by}` : ''}
                    {data._sentBackFromSd.timestamp ? ` on ${data._sentBackFromSd.timestamp}` : ''}
                  </p>
                </div>
              )}
              {stageNumber === SD_REFUNDS_STAGE && (data?._sdSendBacks?.length > 0) && (
                <div className={styles.savedPanel}>
                  <p className={styles.savedTitle}>Send Back history ({data._sdSendBacks.length})</p>
                  {data._sdSendBacks.map((h, i) => (
                    <p key={i} className={styles.savedHint}>
                      <strong>{h.timestamp}</strong>{h.level ? ` · ${h.level.toUpperCase()}` : ''}{h.by ? ` · ${h.by}` : ''} — {h.remarks || 'No remark given.'}
                    </p>
                  ))}
                </div>
              )}

              {/* This record was placed here directly by a Stage 2 "Move To
                  Stage" jump (either reason), not by working through the
                  normal sequence — offer a way to undo that. Independent of
                  identityOnly: Gate In has no form either way, but Inspection
                  and Billing do, and both still need this shown alongside
                  their normal fields. */}
              {!!data?._move?.canSendBackHere && (
                <SendBackPanel
                  containerNo={containerNo}
                  rowNum={rowNum}
                  moveInfo={data._move}
                  onSentBack={() => { onSaved?.(); onClose(); }}
                />
              )}

              {/* FMS movement + transport detail, matched on Container No and
                  Client Name with Movement Type = Offlease. */}
              {/* `fields` is the WHOLE matched row, labelled with that tab's
                  own headers — every column it actually filled in, not a
                  hand-picked subset. */}
              {/* The steps ARE the pipeline summary — a separate status strip
                  above them repeated the same three states twice. */}
              {identityOnly && (!suppliedFms && fmsLoading
                ? <p className={styles.fmsEmpty}>Loading FMS movement data…</p>
                : (
                  <FmsSteps
                    steps={[
                      { n: 8, label: 'Movement', record: fmsMovement, empty: 'No Offlease movement in STAGE-8 for this container and client.' },
                      { n: 9, label: 'Transport', record: fmsTransport, empty: 'No Offlease transport in STAGE-9 for this container and client.' },
                      { n: 10, label: 'Site Delivery', record: fmsDelivery, empty: "No STAGE-10 record for this container's DO number." }
                    ]}
                    onRetry={!suppliedFms ? reloadOwnFms : undefined}
                  />
                ))}

              {/* Alternate-disposition closeout — see saveOffLeaseMoveToStage's
                  doc comment on the backend. Reads nothing from STAGE-8/9/10
                  itself; only ever writes to this container's own Off-Lease
                  Tracking row.
                  `fmsChecked` (explicit request 2026-09-24): applies only to
                  Client Scope/Other now — the form stays locked until the
                  STAGE-8 check above has actually resolved (found or not); it
                  must never be usable before the system has even looked.
                  `fmsFound` (explicit, twice-confirmed request 2026-09-24 —
                  REVERSED from this feature's original "escape hatch for
                  containers with none" design after the second confirmation):
                  same two reasons only unlock once STAGE-8 IS found for this
                  container. Client to Client is exempt from both (see
                  MoveToStageSection's own doc comment) — REDESIGNED same day,
                  it needs a DO Number instead and defers the actual jump to
                  `checkPendingClientToClientMoves` on the backend, exposed
                  here via `ctcPending` (data?._ctcPending). A container stuck
                  on either path keeps showing as "Pending" in Transportation
                  (see FmsDots in StagePageBase.jsx) until it resolves.
                  Enforced again server-side in saveOffLeaseMoveToStage/Fast
                  and saveOffLeaseMoveToStageClientToClientPending, not just
                  here — this UI gate is a convenience, not the real check. */}
              {identityOnly && (
                <MoveToStageSection
                  containerNo={containerNo}
                  rowNum={rowNum}
                  canMove={canAct(`offlease${stageNumber}`)}
                  fmsChecked={suppliedFms || !fmsLoading}
                  fmsFound={!!fmsMovement}
                  doFetched={!!(String(data?.col_48 || '').trim() || _doNumberFromFms(fmsTransport))}
                  alreadyMoved={data?._move}
                  ctcPending={data?._ctcPending}
                  onMoved={() => { onSaved?.(); onClose(); }}
                />
              )}

              {stageNumber === 1 && (
                <OutstandingPanel data={outstanding} loading={outstandingLoading} />
              )}

              {/* Gate-Out photos from the depot's Gate Entry Google Form —
                  explicit request 2026-12-07 ("only show gate out photo pdf
                  ... stage 1 and stage 1A form mai dikhega bas"). Stage 1A
                  renders its own copy from ApprovalPanel.jsx; this is the
                  Stage 1 half. Read-only, and cheap (the form log is already
                  cached server-side), so it is not gated behind a click. */}
              {stageNumber === 1 && containerNo && (
                <GateOutPhotos containerNo={containerNo} rowNum={rowNum} />
              )}

              {stageNumber === BILLING_STAGE && (
                <>
                  {/* Explicit follow-up 2026-12-04 ("table kyu nahi show ho
                      raha yah dikh na chhaiye hai") — pulled out of the
                      collapsed "Reference Data" section below: it was never
                      rendering invisibly, the section itself was just
                      collapsed by default. Kept always-visible, not gated
                      behind a click. */}
                  <FinalConfirmationTableEditor
                    containerNo={containerNo}
                    rowNum={rowNum}
                    status={data?._finalConfirmationStatus}
                    table={data?._finalConfirmationTable}
                  />
                  <CollapsibleSection title="Reference Data (Stage 1-4)">
                    <CostReferencePanel
                      inspectionCost={data?._inspectionCost}
                      inspectionPoints={data?._inspectionPoints}
                      machinePoints={data?._machinePoints}
                      technician={data?._technician}
                    />
                    <TransportInvoiceNote invoice={data?._transportInvoice} />
                    <InspectionReferenceTable title="Container Inspection Checklist" points={data?._inspectionPoints} />
                    <InspectionReferenceTable title="Machine Check" points={data?._machinePoints} />
                    <Stage1DataNote data={data?._stage1Data} />
                  </CollapsibleSection>
                </>
              )}

              {/* Stage 7 (Payment Status, internal 8) — explicit request
                  2026-10-03, replacing the old read-only "Full Off-Lease
                  History" reference card entirely. A 4-step pipeline:
                  HOD/CEO are NOT a new approval — they're Stage 6 (SD
                  Refunds)'s own already-recorded decision, read from
                  `sdRefunds` and just displayed again here. VR (Voucher
                  Raised) is a custom action with no field of its own
                  (handleVoucherRaised above). UTR Number is a real
                  STAGE_FIELDS[8] field, shown below (showIf: vrDoneShown,
                  stageFields.js) once VR is done — submitting it through the
                  normal Save Stage flow is what completes this stage. */}
              {stageNumber === PAYMENT_STATUS_STAGE && (
                <div className={styles.fmsWrap}>
                  <h3 className={styles.sectionTitle}>Payment Pipeline</h3>
                  {!scopedSdRefunds ? (
                    <p className={styles.sectionHint}>Loading…</p>
                  ) : (
                    <>
                      {/* Colour-coded pipeline — explicit request 2026-10-03
                          ("HOD approval Green reject red... VR then UTR this
                          is fetch and green the move to completed"): reuses
                          StatusBadge's existing semantic colours (green for
                          Approved/Completed, red for Rejected, amber for
                          Pending) rather than plain text, so a rejection or a
                          completed step is visible at a glance. HOD/CEO pass
                          their real status straight through (StatusBadge
                          already understands 'Approved'/'Rejected'/'Pending');
                          VR/UTR have no "Rejected" state of their own, so they
                          only ever show Completed (green) or Pending (amber). */}
                      <div className={styles.pipelineRow}>
                        <span className={styles.pipelineStep}>
                          <span className={styles.pipelineLabel}>HOD</span>
                          <StatusBadge status={scopedSdRefunds[0]?.hodStatus || 'Pending'} />
                        </span>
                        <span className={styles.pipelineStep}>
                          <span className={styles.pipelineLabel}>Accounts</span>
                          <StatusBadge status={scopedSdRefunds[0]?.accountsStatus || 'Pending'} />
                        </span>
                        <span className={styles.pipelineStep}>
                          <span className={styles.pipelineLabel}>CEO</span>
                          <StatusBadge status={scopedSdRefunds[0]?.ceoRequired ? (scopedSdRefunds[0]?.ceoStatus || 'Pending') : 'Skipped'} />
                        </span>
                        <span className={styles.pipelineStep}>
                          <span className={styles.pipelineLabel}>VR</span>
                          {/* Same fallback as UTR's own badge just below —
                              explicit follow-up 2026-11-21 ("vr fethc ho gya
                              hai tho yaha pe dikhe completed vr"): a VR
                              Number already fetched from A/C FMS reads as
                              Completed here too, not just after the
                              Mark Voucher Raised action actually runs. Still
                              the real saved col_348 first — never a false
                              "Completed" once this stage genuinely has no
                              number at all, only while it's merely pending
                              that action (or the auto-complete effect,
                              which still needs UTR too before it fires). */}
                          <StatusBadge status={sdZeroRefund(scopedSdRefunds[0]) ? 'Skipped' : data?.col_348 === 'Completed' || data?._acFmsVoucher?.vrNumber ? 'Completed' : 'Pending'} />
                          {/* VR Number — added 2026-11-19 ("vr no show hone
                              chhaiye hai"), right beside the chip, same place
                              UTR's own number is implied by its own field
                              below (col_399 — NOT 359, which collides with
                              OL_CABIN_ITEMS' own statusCol/photoCol/remarkCol
                              block; fixed on the backend before this field
                              ever shipped). BUG FOUND AND FIXED same day
                              ("vr bhi dikhega"): this only ever read our OWN
                              stored col_399, so a record marked Completed
                              BEFORE that field existed (like this one)
                              showed "no number on file" even though
                              Accounts' A/C FMS sheet already has it — fall
                              back to the fetched value, same number the
                              Voucher Number input above pre-fills from when
                              VR isn't done yet. */}
                          {(data?.col_348 === 'Completed' || data?._acFmsVoucher?.vrNumber) && (
                            <span className={styles.approvalMeta}>
                              {data?.col_399 || data?._acFmsVoucher?.vrNumber ? `#${data.col_399 || data._acFmsVoucher.vrNumber}` : '(no number on file)'}
                            </span>
                          )}
                        </span>
                        <span className={styles.pipelineStep}>
                          <span className={styles.pipelineLabel}>UTR</span>
                          {/* Same fallback as VR above, same day ("utr
                              complted dikhe" — a fetched-but-not-yet-saved
                              A/C FMS reference read as Pending, which looked
                              wrong once the number was plainly already known
                              and pre-filled in the field below). Still the
                              real saved col_351 first — never a false
                              "Completed" once a genuine value is on the
                              sheet, only while it's merely pending Save. */}
                          <StatusBadge status={sdZeroRefund(scopedSdRefunds[0]) ? 'Skipped' : data?.col_351 || data?._acFmsVoucher?.utr ? 'Completed' : 'Pending'} />
                        </span>
                      </div>
                      {sdZeroRefund(scopedSdRefunds[0]) ? (
                        <p className={styles.sectionHint}>
                          ₹0 refund — nothing to pay, so no VR or UTR is needed. This container moves to Stage 8 (Payment Done) automatically.
                        </p>
                      ) : !sdFinalApproved(scopedSdRefunds[0]) ? (
                        <p className={styles.sectionHint}>
                          Waiting for Stage 6 (SD Refunds) to clear its final required approval ({scopedSdRefunds[0]?.ceoRequired ? 'CEO' : 'Accounts'}) before payment can proceed — see SD Refunds Approval for full detail.
                        </p>
                      ) : data?.col_348 !== 'Completed' ? (
                        <>
                          <label style={{ display: 'flex', flexDirection: 'column', gap: 4, maxWidth: 320, marginTop: 8 }}>
                            <span style={{ fontSize: 10, textTransform: 'uppercase', letterSpacing: 0.4, fontWeight: 700, color: 'var(--text-3)' }}>
                              Voucher Number
                            </span>
                            <input
                              type="text"
                              value={vrNumberInput}
                              onChange={(e) => { setVrNumberInput(e.target.value); if (vrError) setVrError(''); }}
                              placeholder="Enter the voucher number…"
                              style={{ padding: '8px 10px', border: '1.5px solid var(--line)', borderRadius: 'var(--r-md)', background: 'var(--surface)', color: 'var(--text)', font: 'inherit' }}
                            />
                            {data?._acFmsVoucher?.vrNumber ? (
                              <span style={{ fontSize: 11, color: 'var(--text-3)' }}>Fetched from A/C FMS.</span>
                            ) : (
                              <span style={{ fontSize: 11, color: 'var(--text-3)' }}>Not yet recorded in A/C FMS — enter it manually once Accounts raises it.</span>
                            )}
                          </label>
                          <div className={styles.actions}>
                            <Button type="button" variant="primary" loading={vrBusy} onClick={handleVoucherRaised}>
                              Mark Voucher Raised
                            </Button>
                          </div>
                          {vrError && <div className={styles.error}>{vrError}</div>}
                        </>
                      ) : data?.col_106 === 'Completed' ? (
                        <p className={styles.sectionHint}>Payment completed — Voucher Number: {data?.col_399 || data?._acFmsVoucher?.vrNumber || '—'} · UTR Number: {data?.col_351}.</p>
                      ) : (
                        <p className={styles.sectionHint}>
                          Voucher raised{(data?.col_399 || data?._acFmsVoucher?.vrNumber) ? ` (#${data.col_399 || data._acFmsVoucher.vrNumber})` : ''} — enter the UTR Number below once the transfer is confirmed.
                        </p>
                      )}
                    </>
                  )}
                </div>
              )}

              {/* Stage 8 (Payment Done, internal 12) — explicit request
                  2026-11-19 ("add the one stage add stage 8 paymnet done"),
                  confirmed via AskUserQuestion: Accounts/Finance's own
                  confirmation that the bank transfer actually cleared, after
                  Stage 7 (internal 8)'s own VR+UTR pipeline is fully
                  Completed (data.col_106 — the SAME completion signal the
                  Payment Pipeline block above reads). No fields of its own,
                  same custom-action shape as VR. */}
              {stageNumber === PAYMENT_DONE_STAGE && (
                <div className={styles.fmsWrap}>
                  <h3 className={styles.sectionTitle}>Payment Done</h3>
                  {data?.col_106 !== 'Completed' ? (
                    <p className={styles.sectionHint}>
                      Waiting for Stage 7 (Payment Status) to complete — VR and UTR Number must both be on file before payment can be confirmed done.
                    </p>
                  ) : data?.col_403 === 'Completed' ? (
                    <p className={styles.sectionHint}>
                      Payment confirmed done by {data?.col_402 || 'unknown'} on {data?.col_401 || '—'}
                      {data?.col_400 ? ` — ${data.col_400}` : ''}.
                    </p>
                  ) : (
                    <>
                      <label style={{ display: 'flex', flexDirection: 'column', gap: 4, maxWidth: 420, marginTop: 8 }}>
                        <span style={{ fontSize: 10, textTransform: 'uppercase', letterSpacing: 0.4, fontWeight: 700, color: 'var(--text-3)' }}>
                          Remark (optional)
                        </span>
                        <textarea
                          value={pdRemark}
                          onChange={(e) => { setPdRemark(e.target.value); if (pdError) setPdError(''); }}
                          rows={2}
                          placeholder="Add a note about this confirmation…"
                          style={{ padding: '8px 10px', border: '1.5px solid var(--line)', borderRadius: 'var(--r-md)', background: 'var(--surface)', color: 'var(--text)', font: 'inherit', resize: 'vertical' }}
                        />
                      </label>
                      <div className={styles.actions}>
                        <Button type="button" variant="primary" loading={pdBusy} onClick={handlePaymentDone}>
                          Mark Payment Done
                        </Button>
                      </div>
                      {pdError && <div className={styles.error}>{pdError}</div>}
                    </>
                  )}
                </div>
              )}

              {/* Gate In's own form was removed 2026-08-24: gate/depot staff
                  already fill out a separate Google Form for every container
                  movement, and the app now reads that directly (Status +
                  Repair Required, matched by container) instead of asking
                  for the same information twice. A container still sitting
                  here has not shown up as "Inward (Gate-In)" on that form
                  yet — there is nothing to save in the app itself. Suppressed
                  when the record arrived via a Move To Stage jump instead —
                  SendBackPanel above already explains why it's here.
                  BUG FOUND AND FIXED 2026-09-29: this used to key off
                  `!fields.length` alone, meaning ANY stage with no fields of
                  its own showed this Gate-In-specific message — harmless
                  while Gate In (7) was the only such stage, but Stage 6/KAM
                  (internal 8) emptying its own fields the same day made this
                  message wrongly appear there too. Scoped to Gate In by
                  number now. */}
              {!identityOnly && stageNumber === GATE_IN_STAGE && !fields.length && !data?._move?.canSendBackHere && (
                <div className={styles.savedPanel}>
                  <p className={styles.savedTitle}>Waiting for Gate-In confirmation</p>
                  <p className={styles.savedHint}>
                    This container moves on automatically once the Gate Entry Google Form
                    (filled out by gate/depot staff) shows it as "Inward (Gate-In)" — usually
                    within a few minutes. Nothing to fill in here.
                  </p>
                </div>
              )}

              {/* Stage 6 (SD Refunds, internal 11) — explicit request
                  2026-10-01, reworked 2026-10-07. No fields of its own (see
                  SD_REFUNDS_STAGE's doc comment): shows the submission form
                  (container pre-filled and locked) until something's been
                  raised for this container, then its HOD/Accounts/CEO
                  pipeline status instead. FMS Closed (Stage 7) won't complete
                  until this clears its final required approval for the
                  bill's amount bracket — see sdFinalApproved. */}
              {/* The same Stage 4.5 entry Stage 5 shows, read-only here
                  (request 2026-12-31). */}
              {!identityOnly && stageNumber === SD_REFUNDS_STAGE && (
                <FinalConfirmationTableEditor
                  readOnly
                  containerNo={containerNo}
                  rowNum={rowNum}
                  status={data?._finalConfirmationStatus}
                  table={data?._finalConfirmationTable}
                />
              )}

              {!identityOnly && stageNumber === SD_REFUNDS_STAGE && data?._stage5Data && (
                <CollapsibleSection title="Stage 5 Data" defaultOpen>
                  <Stage5DataNote data={data._stage5Data} />
                </CollapsibleSection>
              )}

              {!identityOnly && stageNumber === SD_REFUNDS_STAGE && (
                <div className={scopedSdRefunds?.length === 0 ? `${styles.savedPanel} ${styles.savedPanelForm}` : styles.savedPanel}>
                  {!scopedSdRefunds ? (
                    <p className={styles.sectionHint}>Loading…</p>
                  ) : scopedSdRefunds.length === 0 || scopedSdRefunds[0].currentStage === 'sentback' ? (
                    <>
                      {scopedSdRefunds.length === 0 ? (
                        <p className={styles.savedTitle}>No SD Refund raised yet for {containerNo}</p>
                      ) : (
                        <>
                          <p className={styles.savedTitle}>SD Refund — Sent Back — resubmit with corrections</p>
                          <p className={styles.savedHint}>
                            Previous submission was sent back. Correct the details below and submit again — it will go back to HOD → Accounts → CEO approval.
                          </p>
                        </>
                      )}
                      <RefundSubmitForm
                        lockedContainerNo={containerNo}
                        lockedClientName={data?.col_5}
                        lockedOffLeaseId={data?.col_1}
                        defaultSdAmount={data?._stage5Data?.securityDepositAmount}
                        defaultData={scopedSdRefunds.length > 0 ? scopedSdRefunds[0] : undefined}
                        onSubmitted={reloadSdRefunds}
                      />
                    </>
                  ) : (
                    <>
                      <p className={styles.savedTitle}>SD Refund — {scopedSdRefunds[0].vendorName || containerNo}</p>
                      <p className={styles.savedHint}>
                        HOD: {scopedSdRefunds[0].hodStatus || 'Pending'} · Accounts: {scopedSdRefunds[0].accountsStatus || 'Pending'} · CEO: {scopedSdRefunds[0].ceoRequired ? (scopedSdRefunds[0].ceoStatus || 'Pending') : 'Skipped'}
                      </p>
                      <p className={styles.savedHint}>
                        {sdFinalApproved(scopedSdRefunds[0])
                          ? 'Fully approved — FMS Closed (Stage 7) can now be completed.'
                          : scopedSdRefunds[0].currentStage === 'rejected'
                            ? 'Rejected — raise a new SD Refund for this container to proceed.'
                            : `Still working through HOD → Accounts${scopedSdRefunds[0].ceoRequired ? ' → CEO' : ''} — see SD Refunds Approval for full detail.`}
                      </p>
                      <SdRefundDetails entry={scopedSdRefunds[0]} />
                    </>
                  )}
                </div>
              )}

              {billing && <BillingTable billing={billing} clientName={data?.col_5} />}

              {/* identityOnly: the container's own details and nothing else.
                  Stage 2 is a read-only master list, so opening a row is for
                  looking up who and what the container is — its stage fields
                  are not part of that. */}
              {/* Fields carrying a `group` are rendered in labelled sections;
                  ungrouped stages keep the single flat grid they had. */}
              {!identityOnly && !data?._skipped && plainFields.some((f) => f.group) && (
                <FormSections
                  fields={plainFields}
                  values={values}
                  pendingFiles={pendingFiles}
                  disabled={readOnly || busy}
                  onChange={setField}
                  onFile={(key, payload) => { setPendingFiles((p) => ({ ...p, [key]: payload })); setField(key, payload.fileName); }}
                />
              )}

              {!identityOnly && !data?._skipped && !plainFields.some((f) => f.group) && (
              <div className={styles.fieldGrid}>
                {plainFields.map((f) => (
                  <Field
                    key={f.key}
                    field={f}
                    value={values[f.key]}
                    pendingFile={pendingFiles[f.key]}
                    onChange={(v) => setField(f.key, v)}
                    onFile={(payload) => { setPendingFiles((p) => ({ ...p, [f.key]: payload })); setField(f.key, payload.fileName); }}
                    disabled={readOnly || busy}
                  />
                ))}
              </div>
              )}

              {/* The real, live-data 3D model — explicit request 2026-11-17
                  ("mera dry and refer ka woh jana chahiye hai... stage 4 mai
                  details jaise hi file karenge na tho"). Container type comes
                  from this record's own col_3 (Type); marker colours come
                  from `values` and update live as the form below is filled
                  in. Gated on checklists.length — nothing to show for a
                  record with no inspection fields at all (e.g. identityOnly,
                  already excluded above). */}
              {!identityOnly && !data?._skipped && stageNumber === INSPECTION_CHECKLIST_STAGE && checklists.length > 0 && (
                <Suspense fallback={<p className={styles.sectionHint}>Loading 3D view…</p>}>
                  <Inspection3DView containerType={data?.col_3} checklists={checklists} values={values} />
                </Suspense>
              )}

              {!identityOnly && !data?._skipped && checklists.map((c) => (
                <ChecklistTable
                  key={c.group}
                  title={c.title}
                  columnLabel={c.columnLabel}
                  rows={c.rows}
                  footer={c.footer}
                  values={values}
                  pendingFiles={pendingFiles}
                  disabled={readOnly || busy}
                  onChange={setField}
                  onFile={(key, payload) => { setPendingFiles((p) => ({ ...p, [key]: payload })); setField(key, payload.fileName); }}
                />
              ))}

              {!identityOnly && !data?._skipped && cabinRows.length > 0 && (
                <CabinTable
                  rows={cabinRows}
                  size={data?.col_2}
                  values={values}
                  pendingFiles={pendingFiles}
                  disabled={readOnly || busy}
                  onChange={setField}
                  onFile={(key, payload) => { setPendingFiles((p) => ({ ...p, [key]: payload })); setField(key, payload.fileName); }}
                />
              )}

              {/* Commentary scoped to THIS stage — distinct from the
                  dashboard's own record-wide thread (OrderBookView's
                  RemarkCell). Shown even for identityOnly/read-only stages
                  (Gate In has no form fields at all, but a remark is still
                  useful there) — remarking is a separate concern from
                  editing the stage's own data. */}
              {!identityOnly && containerNo && (
                <StageRemarks containerNo={containerNo} leaseId={data?.col_1} stageNumber={stageNumber} />
              )}

              {saveError && <div className={styles.error}>{saveError}</div>}

              <div className={styles.actions}>
                {REPORT_STAGES.includes(stageNumber) && (
                  <Button
                    type="button"
                    variant="secondary"
                    className={styles.reportBtn}
                    loading={reportBusy}
                    disabled={busy}
                    onClick={downloadReport}
                  >
                    {reportBusy ? 'Building…' : 'Download Report'}
                  </Button>
                )}
                <Button type="button" variant="secondary" onClick={onClose} disabled={busy}>
                  {readOnly ? 'Close' : 'Cancel'}
                </Button>
                {/* REWORKED AGAIN 2026-11-13 (explicit, repeated request:
                    "form nahi bhi fill kiya na tho bhi dikh na chahiye hai
                    Send Back to Stage 1" — show it even when Stage 5 was
                    never filled in/saved at all). Always offered now,
                    whatever Stage 5's own completion state is; the backend
                    (saveOffLeaseSendBackFromBilling) was relaxed to match —
                    it no longer requires Stage 5 to already have a status,
                    see that function's own doc comment. */}
                {stageNumber === BILLING_STAGE && !data?._skipped && canAct('offlease5') && (
                  <Button type="button" variant="secondary" disabled={busy} onClick={() => setSendBackOpen(true)}>
                    Send Back to Stage 1
                  </Button>
                )}
                {/* Hold / Dispute — Stages 1-3 only (explicit scope
                    2026-12-08, "OFFLEASE MAI STGE 1 SE STGE 3 TAK BAS").
                    Permission is this stage's own, not offlease1's: a Stage
                    2 user parks a Stage 2 record.
                    NOT gated on !readOnly (reported 2026-12-09, buttons
                    missing on Stage 2): these annotate the record rather
                    than edit the stage's fields, and Stage 2 is read-only
                    precisely because it HAS no fields of its own — the same
                    reason Move To Stage is offered there regardless. The
                    permission check below is what actually guards this. */}
                {PARK_STAGES.has(stageNumber) && !data?._skipped && canAct(`offlease${stageNumber}`) && (
                  <>
                    <Button
                      type="button" variant="secondary" disabled={busy}
                      onClick={() => { setHoldMode('hold'); setHoldError(''); setHoldOpen(true); }}
                    >
                      Hold
                    </Button>
                    <Button
                      type="button" variant="secondary" disabled={busy}
                      onClick={() => { setHoldMode('dispute'); setHoldError(''); setHoldOpen(true); }}
                    >
                      Dispute
                    </Button>
                  </>
                )}
                {/* visibleFields, not the raw fields array — explicit case
                    2026-10-03: Stage 7 (Payment Status)'s only field (UTR
                    Number) stays showIf-hidden until VR is done, and a Save
                    Stage button with nothing visible to fill in just invited
                    a confusing "Voucher must be raised" error on an empty
                    submit instead of no button at all. Every other stage's
                    fields are either always visible or has at least one
                    unconditional field, so this is unaffected there. */}
                {!readOnly && visibleFields.length > 0 && !data?._skipped && (
                  <Button type="submit" variant="primary" loading={busy}>
                    {uploading ? 'Uploading files…' : saving ? 'Saving…' : 'Save Stage'}
                  </Button>
                )}
              </div>
            </FormTag>
          )}
        </div>
      </div>

      {/* Outside the form above — RejectModal renders its own <form>, and
          nesting forms is invalid HTML / unpredictable across browsers. */}
      <RejectModal
        open={sendBackOpen}
        item={{ row: [containerNo] }}
        submitting={sendBackBusy}
        error={sendBackError}
        onClose={() => { setSendBackOpen(false); setSendBackError(''); }}
        onSubmit={handleSendBackSubmit}
        titleWord="Send Back"
        titleSubject="to Stage 1"
        placeholder="What needs fixing before this can be resubmitted? (optional)"
        submitLabel="Send Back"
        variant="secondary"
      />

      <HoldModal
        open={holdOpen}
        item={{ row: [containerNo] }}
        submitting={holdBusy}
        error={holdError}
        onClose={() => { setHoldOpen(false); setHoldError(''); }}
        onSubmit={handleHoldSubmit}
      />

    </div>
  );
}

/* Order the damage detail fields appear in, and the short label each gets
   inside the table (the field's own label carries the item name too, which
   would be redundant once it is nested under that item's row). */
const DAMAGE_ROLES = [
  ['estimate', 'Estimate Value'],
  ['photo', 'Photo'],
  ['remark', 'Remarks']
];

/**
 * Stages that offer the inspection report: Stage 3 captures it, and Final
 * Billing (internally stage 5, shown as Stage 6) needs to read it before
 * invoicing. These are INTERNAL stage numbers.
 */
const REPORT_STAGES = [3, 5];

/** Final Billing (internally stage 5, shown as Stage 5) — the person
 *  reconciling needs the container's actual invoices in front of them. */
const BILLING_STAGE = 5;

/** Stage 5's own status cell — matches OL_STAGE_INFO[5].statusCol (44) on
 *  the backend exactly, and is always present on `data` since it's inside
 *  that stage's startCol..endCol range (getOffLeaseStageDetail's generic
 *  per-stage loop). */
const BILLING_STATUS_COL = 'col_44';

/** Payment Status (internally stage 8, shown as Stage 7 since SD Refunds was
 *  inserted before it 2026-10-01 — see constants/stages.js's WORKFLOW).
 *  RENAMED 2026-10-03 (explicit request) from "FMS Closed" — see
 *  OL_STAGE_INFO[8]'s own doc comment on the backend for the full history. */
const PAYMENT_STATUS_STAGE = 8;

/** Payment Done (internally stage 12, shown as Stage 8) — explicit request
 *  2026-11-19 ("add the one stage add stage 8 paymnet done"), confirmed via
 *  AskUserQuestion: a real new stage, Accounts/Finance confirming the bank
 *  transfer actually cleared, after Stage 7/internal 8's own VR+UTR pipeline
 *  completes. No form fields of its own — same "custom action" shape as VR
 *  on Stage 7 (see PAYMENT_DONE_STAGE's block further down and backend's
 *  OL_STAGE_INFO[12] doc comment). */
const PAYMENT_DONE_STAGE = 12;

/** Gate In (internally stage 7, shown as Stage 3) — no form of its own, see
 *  the "Waiting for Gate-In confirmation" panel's own doc comment. */
const GATE_IN_STAGE = 7;

/** SD Refunds (internally stage 11, shown as Stage 6) — explicit request
 *  2026-10-01. No form of its own either (see OL_STAGE_INFO[11]'s backend
 *  doc comment): this stage's content is the SD Refund submission form (if
 *  nothing submitted yet for this container) or its HOD/Accounts/CEO
 *  pipeline status (once something has). FMS Closed (internal 8) refuses to
 *  complete until this reaches its FINAL required approval for the bill's
 *  amount bracket — see sdFinalApproved below and refunds.service.js's
 *  _isCeoRequired (REWORKED 2026-10-07: HOD -> Accounts -> CEO, CEO
 *  conditional on the SD Amount to be Refunded). */
const SD_REFUNDS_STAGE = 11;
/** Inspection Checklist, displayed as "Stage 4" — the only stage that gets
 *  the live 3D model (see Inspection3DView.jsx). */
const INSPECTION_CHECKLIST_STAGE = 3;

/** True once this refund has cleared every approval its OWN amount bracket
 *  requires — Accounts, when CEO doesn't apply; CEO, when it does. Must be
 *  used everywhere "is this SD Refund fully approved" is asked instead of a
 *  bare `ceoStatus === 'Approved'` check, which would stay permanently false
 *  (and so permanently block Stage 7) for any bill where CEO was never
 *  required in the first place. */
/** A ₹0 refund: HOD, Accounts and CEO are all literally 'Skipped'. There is
 *  nothing to pay, so no VR/UTR will ever exist and the container moves on to
 *  Stage 8 by itself (explicit request 2026-12-18). */
function sdZeroRefund(entry) {
  if (!entry) return false;
  return [entry.hodStatus, entry.accountsStatus, entry.ceoStatus].every((s) => String(s || '').trim().toLowerCase() === 'skipped');
}

function sdFinalApproved(entry) {
  if (!entry) return false;
  return entry.ceoRequired ? entry.ceoStatus === 'Approved' : entry.accountsStatus === 'Approved';
}

/* What was actually submitted on the SD Refund (and who decided it), laid out
   as read-only fields. The summary line above only carried the vendor and the
   two statuses, so an already-raised refund opened looking empty. Blank values
   are skipped; URLs render as links via renderCellValue. */
const SD_REFUND_DETAIL_FIELDS = [
  ['Submitted on', 'timestamp'], ['Submitted by', 'user'],
  ['Container No', 'containerNo'], ['Off-Lease ID', 'offLeaseId'],
  ['Vendor / Client', 'vendorName'], ['Invoice number', 'invoiceNumber'], ['Invoice date', 'invoiceDate'],
  /* 'Amount to pay' removed 2026-11-19 (explicit request, "amount to pay
     kyu dikh raha hai"): it and 'SD amount to be refunded' both read the
     exact same sheet column (refunds.service.js's _mapRow: amountToPay and
     sdAmountToBeRefunded are both safeStr(r[8])) — a confusing duplicate
     display of one number under two labels. Keeping the clearer-named one. */
  ['Invoice amount (SD amount)', 'invoiceAmount'], ['SD amount to be refunded', 'sdAmountToBeRefunded'],
  /* Field-wise refund calculation values (explicit request 2026-12-23, "alag
     alag field wise data bhi show karo"). Blank ones are skipped, so a
     hand-typed refund shows none of these. */
  ['Total bills invoice', 'totalBillsInvoice'], ['TDS deducted', 'tdsDeducted'], ['Net payable', 'netPayable'],
  ['Transport', 'transport'], ['Total invoice received', 'totalInvoiceReceived'], ['Total received', 'totalReceived'],
  ['SD calculation', 'sdCalculation'], ['Payment due date', 'paymentDueDate'], ['Payment type', 'paymentType'],
  ['Payment terms', 'paymentTerms'], ['Department', 'department'], ['Ledger head', 'ledgerHead'],
  ['Bill received by', 'billReceivedBy'],
  ['Invoice file', 'invoiceFileUrl'], ['PI file', 'piFileUrl'], ['Cancelled cheque', 'cancelledChequeUrl'],
  ['Client email confirmation', 'clientEmailConfirmationUrl'], ['Client ledger', 'clientLedgerUrl'], ['Other attachments', 'attachmentsUrl'],
  ['HOD status', 'hodStatus'], ['HOD approver email', 'hodApprover'], ['HOD timestamp', 'hodDate'], ['HOD remarks', 'hodRemarks'],
  ['Accounts status', 'accountsStatus'], ['Accounts approver email', 'accountsApprover'], ['Accounts timestamp', 'accountsDate'], ['Accounts remarks', 'accountsRemarks'],
  ['CEO status', 'ceoStatus'], ['CEO approver email', 'ceoApprover'], ['CEO timestamp', 'ceoDate'], ['CEO remarks', 'ceoRemarks']
];

const splitMultiSd = (raw) => String(raw || '').split(/[,;\n]+/).map((s) => s.trim()).filter(Boolean);

/* `always`: keys shown even when blank (as a dash) — the record page's CEO
   panel uses it so HOD's decision fields are visible before anyone has decided.
   `hide`: keys never shown (the HOD panel leaves out HOD / CEO decision fields). */
export function SdRefundDetails({ entry, always = [], hide = [] }) {
  const rows = SD_REFUND_DETAIL_FIELDS.filter(([, key]) => !hide.includes(key) && (always.includes(key) || String(entry[key] ?? '').trim() !== ''));
  if (!rows.length) return null;
  /* entry.containerNo/offLeaseId are narrowed, by design, to just the ONE
     container whose page this was opened from (getRefundEntriesForContainer's
     own doc comment) — but a bulk-submitted bill's decision covers every
     container on it. allContainerNos/allOffLeaseIds carry that bill's full,
     unsplit list; explicit request 2026-11-19 ("4 container ke liye yah
     approval hai tho 4 container and offlease id dikh na chhaiye hai"): show
     the FULL list here whenever there's more than one, instead of the single
     container the page happens to be scoped to. A single-container bill is
     unaffected — splitMultiSd on an unjoined cell returns that one value. */
  const allContainers = splitMultiSd(entry.allContainerNos);
  const allLeaseIds = splitMultiSd(entry.allOffLeaseIds);
  const isBulk = allContainers.length > 1;
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: 14, textAlign: 'left', marginTop: 12 }}>
      {rows.map(([label, key]) => {
        const isContainerKey = key === 'containerNo' || key === 'offLeaseId';
        const displayLabel = isBulk && isContainerKey
          ? (key === 'containerNo' ? `All Containers on this Bill (${allContainers.length})` : `All Off-Lease IDs on this Bill (${allLeaseIds.length})`)
          : label;
        const displayValue = isBulk && isContainerKey
          ? (key === 'containerNo' ? allContainers.join(', ') : allLeaseIds.join(', '))
          : (String(entry[key] ?? '').trim() === '' ? '—' : null);
        return (
          <div key={key} style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
            <span style={{ fontSize: 10, textTransform: 'uppercase', letterSpacing: 0.4, fontWeight: 700, color: 'var(--text-3)' }}>{displayLabel}</span>
            <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--text)', wordBreak: 'break-word' }}>{displayValue != null ? displayValue : renderCellValue(entry[key])}</span>
          </div>
        );
      })}
      <RefundCalcTable entry={entry} />
    </div>
  );
}

/** Colour for a chosen status: red for any fault, green for Good/OK, grey for
 *  Not Required, nothing while unset. */
function statusTone(status, styles) {
  if (!status) return '';
  if (isFaultStatus(status)) return styles.statusDamage;
  if (SOUND_STATUSES.includes(status.toLowerCase())) return styles.statusGood;
  return styles.statusNA;
}

/* The checklist tables Stage 3 renders, in display order. A group only
   appears if STAGE_FIELDS actually defines fields tagged with it. */
const CHECKLISTS = [
  { group: 'inspection', title: 'Container Inspection Checklist', columnLabel: 'Instruction Points' },
  { group: 'machine', title: 'Machine Check', columnLabel: 'Machine Points' }
];

/**
 * One checklist table — a row per point with a Good/Damage choice, mirroring
 * the printed sheet. Picking Damage reveals that point's own Estimate Value,
 * Photo and Remarks directly beneath it (those fields carry a showIf, so they
 * are simply absent until then).
 */
/**
 * Read-only table of the container's invoices from the Billing Sales sheet,
 * shown on Billing Reconciliation so the figures being reconciled are visible
 * in the form. Not editable here — Billing Sales is that sheet's own record.
 */
/**
 * Tally outstanding for this container and client, from the Accounts &
 * Collection app. Shown on Stage 1 so the intimation is raised with the
 * client's exposure in view. Read-only — that app owns the figures.
 */
function OutstandingPanel({ data, loading }) {
  const inr = (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })}` : '—';
  };

  if (loading) return <p className={styles.sectionHint}>Loading outstanding…</p>;
  if (!data) return null;

  /* Invoice number -> its file on the Billing Sales sheet. Re-keyed on
     alphanumerics only, so separator and case differences between the two
     systems ("QUA/APR65/26-27" vs "QUA-APR65-26-27") still line up. */
  const invoiceFiles = {};
  for (const [no, link] of Object.entries(data.invoiceAttachments || {})) {
    if (no && link) invoiceFiles[normInvoiceNo(no)] = link;
  }

  /* Each invoice's OWN document. `invoiceUrl` comes from the Accounts &
     Collection ledger, which holds one distinct file per invoice number — the
     same ↗ their modal shows. The Billing Sales join is the fallback for
     invoices only that sheet carries. Never another invoice's file: an invoice
     with no document renders as "No file" and stays in the table. */
  const fileFor = (i) => i.invoiceUrl || invoiceFiles[normInvoiceNo(i.invoiceNo)] || '';

  /* Same real money the main table excludes (an open invoice for a
     multi-container client that neither source names a container for — see
     accountsApi.service.js's 2026-11-17 fix) — but as an actual table, not a
     single summary line. Explicit follow-up ("all data not show table
     format"): a sentence saying "10 invoices, ₹7,48,329" with no rows behind
     it reads as a vague total nobody can check; this is every one of them,
     same columns as the main table except Container No(s), which by
     definition none of these carries. */
  const unattributedTable = data.clientUnattributedInvoices?.length > 0 && (
    <>
      <p className={styles.sectionHint} style={{ marginTop: 16 }}>
        {`Other invoices for this client — container not identified (${inr(data.clientUnattributedOutstanding)} across ${data.clientUnattributedCount}):`}
      </p>
      <table className={styles.invTable}>
        <colgroup>
          <col className={styles.colInvoice} />
          <col className={styles.colMonth} />
          <col className={styles.colAmount} />
          <col className={styles.colAge} />
        </colgroup>
        <thead>
          <tr>
            <th scope="col">Invoice No.</th>
            <th scope="col" className={styles.tCenter}>Month</th>
            <th scope="col" className={styles.tRight}>Total Amount</th>
            <th scope="col" className={styles.tCenter}>Age</th>
          </tr>
        </thead>
        <tbody>
          {data.clientUnattributedInvoices.map((i, k) => (
            <tr key={`${i.invoiceNo}-${k}`}>
              <td className={styles.invNo}>{i.invoiceNo || '—'}</td>
              <td className={styles.tCenter}>{i.period || '—'}</td>
              <td className={styles.tRight}>{inr(i.amount)}</td>
              <td className={styles.tCenter}>{i.overdueDays ? `${i.overdueDays}d` : '—'}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <td colSpan={2}>Total</td>
            <td className={styles.tRight}>{inr(data.clientUnattributedOutstanding)}</td>
            <td />
          </tr>
        </tfoot>
      </table>
    </>
  );

  /* The API is the only source. An empty response says so plainly rather than
     falling back to any other data — there is no sheet fallback by design. */
  if (!data.invoiceTotals?.length) {
    return (
      <>
        <h3 className={styles.sectionTitle}>Outstanding (Accounts &amp; Collection)</h3>
        <p className={styles.sectionHint}>
          {data.error
            ? `Could not reach Accounts & Collection — ${data.error}`
            : 'No invoices found.'}
        </p>
        {unattributedTable}
      </>
    );
  }

  return (
    <>
      <h3 className={styles.sectionTitle}>Outstanding (Accounts &amp; Collection)</h3>
      <p className={styles.sectionHint}>
        {data.matchedParty ? `Tally party: ${data.matchedParty}` : 'No matching Tally party'}
        {data.error ? ` · ${data.error}` : ''}
      </p>

      {/* Only the invoice-wise grand total is carded — the client-level Tally
          figure and the repeated "open" total were removed as redundant with
          the table's own Grand Total row. */}
      <div className={styles.outstandingRow}>
        <div className={styles.outstandingCard}>
          <span className={styles.outstandingLabel}>
            Grand Total{data.invoiceCount ? ` (${data.invoiceCount} invoice${data.invoiceCount === 1 ? '' : 's'})` : ''}
          </span>
          <span className={styles.outstandingValue}>{inr(data.grandTotal)}</span>
        </div>
      </div>

      {/* One row per INVOICE. Containers stack inside a single cell — every one
          listed in full, but without turning each into its own table row. */}
      {data.invoiceTotals?.length > 0 && (
        <table className={styles.invTable}>
          <colgroup>
            <col className={styles.colInvoice} />
            <col className={styles.colContainers} />
            <col className={styles.colMonth} />
            <col className={styles.colAmount} />
            <col className={styles.colAge} />
          </colgroup>
          <thead>
            <tr>
              <th scope="col">Invoice No.</th>
              <th scope="col">Container No(s).</th>
              <th scope="col" className={styles.tCenter}>Month</th>
              <th scope="col" className={styles.tRight}>Total Amount</th>
              <th scope="col" className={styles.tCenter}>Age</th>
            </tr>
          </thead>
          <tbody>
            {data.invoiceTotals.map((i, k) => (
              <tr key={`${i.invoiceNo}-${k}`}>
                {/* Invoice number opens its PDF, matching the ↗ in Accounts &
                    Collection. Plain text when no file is on the sheet — a
                    link that goes nowhere is worse than no link. */}
                <td className={styles.invNo}>
                  {fileFor(i)
                    ? (
                      <a
                        className={styles.invLink}
                        href={fileFor(i)}
                        target="_blank"
                        rel="noreferrer"
                        title={`Open ${i.invoiceNo}`}
                      >
                        <span>{i.invoiceNo}</span>
                        <Icon name="external" className={styles.invLinkIcon} />
                      </a>
                    )
                    : (i.invoiceNo || '—')}
                </td>
                <td>
                  {i.containers?.length
                    ? (
                      <ul className={styles.cnList}>
                        {i.containers.map((cn) => <li key={cn}>{cn}</li>)}
                      </ul>
                    )
                    : '—'}
                </td>
                <td className={styles.tCenter}>{i.period || '—'}</td>
                <td className={styles.tRight}>{inr(i.amount)}</td>
                <td className={styles.tCenter}>{i.overdueDays ? `${i.overdueDays}d` : '—'}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <td colSpan={3}>Grand Total</td>
              <td className={styles.tRight}>{inr(data.grandTotal)}</td>
              <td />
            </tr>
          </tfoot>
        </table>
      )}

      {/* CLIENT-WIDE position. The table above is invoice-wise; this is the
          party's full DR / CR balance, matching the Accounts & Collection
          modal's summary strip. Receipts explain why the open figure differs
          from the net. */}
      {(data.totalDr > 0 || data.totalCr > 0) && (
        <div className={styles.drCrRow}>
          <div className={styles.drCrItem}>
            <span className={styles.drCrLabel}>Total DR</span>
            <span className={`${styles.drCrValue} ${styles.drCrDebit}`}>{inr(data.totalDr)}</span>
          </div>
          <div className={styles.drCrItem}>
            <span className={styles.drCrLabel}>Total CR</span>
            <span className={`${styles.drCrValue} ${styles.drCrCredit}`}>{inr(data.totalCr)}</span>
          </div>
          <div className={styles.drCrItem}>
            <span className={styles.drCrLabel}>Net Balance</span>
            <span className={styles.drCrValue}>{inr(data.netBalance)}</span>
          </div>
          {data.receipts?.length > 0 && (
            <div className={styles.drCrItem}>
              <span className={styles.drCrLabel}>Receipts</span>
              <span className={styles.drCrValue}>
                {data.receipts.map((r) => `${r.ref} ${inr(r.amount)}`).join(' · ')}
              </span>
            </div>
          )}
        </div>
      )}

      {unattributedTable}
    </>
  );
}

/**
 * Reference-only figure for whoever is reconciling billing: the Inspection
 * Checklist's own Estimate Value total (falling back to the Gate-In form's
 * repair estimate if the checklist has none), fetched server-side
 * (getStageDetail, offlease.controller.js) so the person filling this form
 * doesn't have to go find it on another screen. Never written anywhere —
 * this is a lookup aid, not a form field, same relationship OutstandingPanel
 * has to Stage 1's intimation decision. Transport Cost (Stage 9 Freight)
 * removed from here 2026-09-18 (explicit request).
 */
/**
 * Collapsed by default — explicit request 2026-11-13 ("data hai na stage
 * wise dikho and hide karo and ^ yah click kiya tho for data dikhe nahi tho
 * nahi", pointing at this exact Stage 5 reference block): the Cost
 * Reference / Transportation Invoice / Inspection Checklist / Machine Check
 * / Stage 1 Data cards together are a long wall of read-only reference
 * data on a page whose actual job is filling in Stage 5's own form — shown
 * only on a click now, same boxed-chevron accordion affordance
 * FmsGroupCard above already uses, just collapsed-by-default instead of
 * open-by-default (FmsGroupCard's own doc comment explains why IT opens by
 * default — this is the opposite case: hiding data behind a click the
 * FIRST time you look is exactly what's wanted here).
 */
export function CollapsibleSection({ title, children, defaultOpen = false }) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <section className={styles.fmsGroup} style={{ marginBottom: 16 }}>
      <button type="button" className={styles.fmsGroupTitle} aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <span className={`${styles.fmsChevron} ${open ? styles.fmsChevronOpen : ''}`} aria-hidden="true">
          <svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M6 9.5l6 6 6-6" />
          </svg>
        </span>
        {title}
      </button>
      {open && <div className={styles.fmsFields}>{children}</div>}
    </section>
  );
}

/** Same shape/filter as lookupModel.js's own buildEstimateTotals (every
 *  point with an ESTIMATE > 0, regardless of status, plus technician
 *  labour) — explicit request 2026-11-13 ("yah table bhi show karega",
 *  pointing at this card's single-figure total and asking for the SAME
 *  itemised "Repair Estimate Summary" breakdown the Off-Lease Lookup
 *  report already shows for this exact row). Kept local rather than
 *  importing lookupModel.js's version — that one reads a different shape
 *  (result.stages[].inspection/machine/technician from the Lookup API),
 *  this one reads StageDetailModal's own _inspectionPoints/_machinePoints/
 *  _technician fields. */
function buildCostReferenceLines(inspectionPoints, machinePoints, technician) {
  const lines = [];
  for (const [points, section] of [[inspectionPoints, 'Inspection'], [machinePoints, 'Machine Check']]) {
    for (const p of points || []) {
      const amount = parseCostFigure(p.estimate) || 0;
      if (amount > 0) lines.push({ section, item: p.item, status: p.status, remark: p.remark, amount });
    }
  }
  const techCost = technician ? (parseCostFigure(technician.cost) || 0) : 0;
  const techHours = technician ? (parseCostFigure(technician.hours) || 0) : 0;
  if (technician && (techCost > 0 || techHours > 0)) {
    lines.push({
      section: 'Labour',
      item: `Technician (${technician.hours || 0} hr @ ${Number(technician.rate || 0).toLocaleString('en-IN')}/hr)`,
      status: '', remark: '', amount: techCost
    });
  }
  if (!lines.length) return null;
  return { lines, total: lines.reduce((sum, l) => sum + l.amount, 0) };
}

export function CostReferencePanel({ inspectionCost, inspectionPoints, machinePoints, technician }) {
  const i = parseCostFigure(inspectionCost);
  const inr = (n) => `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
  const summary = buildCostReferenceLines(inspectionPoints, machinePoints, technician);

  return (
    <>
      <h3 className={styles.sectionTitle}>Cost Reference (Inspection)</h3>
      <p className={styles.sectionHint}>
        Fetched from the Inspection Checklist's own Estimate Value total (falling
        back to the Gate-In form's repair estimate if the checklist has none) — for
        reference while reconciling, not saved anywhere on this form.
      </p>
      <div className={styles.outstandingRow}>
        <div className={`${styles.outstandingCard} ${styles.outstandingCardSm}`}>
          <span className={styles.outstandingLabel}>Inspection / Repair Estimate</span>
          {/* No usable figure (blank cell, "NA", or no checklist/Gate-In data
              at all) reads as "no repair cost", not "unknown" — shown as ₹0,
              not "—". Explicit request 2026-09-08. */}
          <span className={styles.outstandingValue}>{inr(i ?? 0)}</span>
        </div>
      </div>
      {summary && (
        <div className={styles.inspWrap}>
          <p className={styles.sectionHint}>Repair Estimate Summary</p>
          <table className={styles.inspTable}>
            <thead>
              <tr>
                <th>Section</th><th>Item</th><th>Condition</th><th>Remarks</th><th>Amount</th>
              </tr>
            </thead>
            <tbody>
              {summary.lines.map((l, idx) => (
                <tr key={idx}>
                  <td>{l.section}</td>
                  <td>{l.item}</td>
                  <td>{l.status || '—'}</td>
                  <td>{l.remark || '—'}</td>
                  <td>{inr(l.amount)}</td>
                </tr>
              ))}
              <tr>
                <td><strong>Total Estimate</strong></td>
                <td /><td /><td />
                <td><strong>{inr(summary.total)}</strong></td>
              </tr>
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

/**
 * Accounts' vetted Transportation Invoice ("Invoice PO" sheet, mirrored into
 * Mongo), matched by DO Number to this container's STAGE-8/9 shipment — see
 * stage8.service.js's getInvoicePoForContainer. Explicit request 2026-09-23:
 * the reconciler wants to open the actual invoice file from here instead of
 * going to that sheet directly.
 *
 * Gated on invoice.invoiceUrl specifically (not just a DO match existing) —
 * CHANGED 2026-09-23 (explicit request, "all show NA"): most DO matches at
 * this point are still "Pending" with every other field genuinely blank
 * (Accounts hasn't vetted them yet), so showing the card for those was a
 * near-empty wall of dashes on almost every container, not a useful
 * reference. Only worth showing once there's an actual file to open.
 */
export function TransportInvoiceNote({ invoice }) {
  if (!invoice?.invoiceUrl) return null;
  return (
    <>
      <h3 className={styles.sectionTitle}>Transportation Invoice (Invoice PO)</h3>
      <p className={styles.sectionHint}>
        Matched by DO Number against Accounts' Invoice PO log — for reference while
        reconciling, not saved anywhere on this form.
      </p>
      <div className={styles.outstandingRow}>
        <div className={styles.outstandingCard}>
          <span className={styles.outstandingLabel}>Status</span>
          <span className={styles.outstandingValue}>{invoice.status || '—'}</span>
        </div>
        <div className={styles.outstandingCard}>
          <span className={styles.outstandingLabel}>Vetted Amount</span>
          <span className={styles.outstandingValue}>{renderCellValue(invoice.vettedAmount)}</span>
        </div>
        <div className={styles.outstandingCard}>
          <span className={styles.outstandingLabel}>Invoice File</span>
          <span className={styles.outstandingValue}>{renderCellValue(invoice.invoiceUrl)}</span>
        </div>
        <div className={styles.outstandingCard}>
          <span className={styles.outstandingLabel}>Confirmed By</span>
          <span className={styles.outstandingValue}>{invoice.confirmedBy || '—'}</span>
        </div>
        <div className={styles.outstandingCard}>
          <span className={styles.outstandingLabel}>Bill No</span>
          <span className={styles.outstandingValue}>{invoice.billNo || '—'}</span>
        </div>
      </div>
    </>
  );
}

/**
 * Full Stage 4 Inspection Checklist + Machine Check, read-only, for whoever
 * is reconciling Final Billing — explicit request 2026-09-18: the Cost
 * Reference total above wasn't enough, they want every point visible here
 * too instead of having to reopen Stage 4. Same point shape (and the same
 * "collapse Estimate/Photo/Remarks unless something's actually damaged"
 * rule) as LookupResult.jsx's own read-only ChecklistTable — see
 * getOffLeaseStageDetail's _inspectionPoints/_machinePoints for the fetch.
 */
export function InspectionReferenceTable({ title, points }) {
  if (!points?.length) return null;
  const anyDamage = points.some((p) => isFaultStatus(p.status));
  return (
    <div className={styles.inspWrap}>
      <p className={styles.sectionHint}>{title}</p>
      <table className={styles.inspTable}>
        <thead>
          <tr>
            <th>Point</th>
            <th>Good / Damage</th>
            {/* Explicit follow-up 2026-12-04 ("sitaram amount and akash sir
                amount") — Sitaram's Stage 4 estimate and Akash's Stage 4A
                amount shown as two separate columns, never merged into one. */}
            {anyDamage && <><th>Sitaram Amount (Estimate)</th><th>Akash Amount</th><th>Photo</th><th>Remarks</th></>}
          </tr>
        </thead>
        <tbody>
          {points.map((p) => (
            <tr key={p.n}>
              <td><span className={styles.inspNum}>{p.n}.</span>{p.item}</td>
              <td><span className={statusTone(p.status, styles)}>{p.status || '—'}</span></td>
              {anyDamage && (
                <>
                  <td>{p.estimate || '—'}</td>
                  <td>{p.akashAmount || '—'}</td>
                  <td>{p.photo ? renderCellValue(p.photo) : '—'}</td>
                  <td>{p.remark || '—'}</td>
                </>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * Stage 1's own intimation dates, fetched read-only for the reconciler —
 * Final Billing Date in particular is the figure Billing is meant to
 * reconcile against, set back at intimation time and otherwise invisible on
 * this form (getOffLeaseStageDetail's _stage1Data); never saved from here.
 */
export function Stage1DataNote({ data }) {
  if (!data || (!data.intimationDate && !data.offLeaseDate && !data.finalBillingDate && !data.emailNotification)) return null;
  return (
    <div className={styles.outstandingRow}>
      <div className={styles.outstandingCard}>
        <span className={styles.outstandingLabel}>Off-Lease Intimation Date (Stage 1)</span>
        <span className={styles.outstandingValue}>{data.intimationDate || '—'}</span>
      </div>
      <div className={styles.outstandingCard}>
        <span className={styles.outstandingLabel}>Off-Lease Date (Stage 1)</span>
        <span className={styles.outstandingValue}>{data.offLeaseDate || '—'}</span>
      </div>
      <div className={styles.outstandingCard}>
        <span className={styles.outstandingLabel}>Final Billing Date (Stage 1)</span>
        <span className={styles.outstandingValue}>{data.finalBillingDate || '—'}</span>
      </div>
      <div className={styles.outstandingCard}>
        <span className={styles.outstandingLabel}>Email Notification (Stage 1)</span>
        <span className={styles.outstandingValue}>{renderCellValue(data.emailNotification)}</span>
      </div>
    </div>
  );
}

/**
 * Stage 4.5 (Final Confirmation)'s own cost table, fetched into Stage 5's
 * Reference Data panel — explicit request 2026-12-04 ("idhar hai na same
 * stge 4.5 ka table dikhe ... par stage 4.5 rahega na woh fetch hona chahiye
 * samjhe"). Stage 4.5 itself stays the real owner (confirmed: still Final
 * Confirmation's own Confirm/Send Back decision, not duplicated here) — this
 * is the SAME table (Repair Estimate/Transport Bill/SD Amount/Outstanding
 * Amount), editable from both here and FinalConfirmationQueue.jsx, both
 * saving through the identical saveOffLeaseFinalConfirmationTable(Fast). The
 * PI / Tax Invoice column is new and lives ONLY here (explicit follow-up
 * 2026-12-04: "stage 4.5 mai yah nahi rahega" — removed from both
 * FinalConfirmationQueue.jsx and the Container Detail page's own Stage 4.5
 * panel) — the existing "Invoice" column stays a static hint ("If Client
 * Approval = No, create PI..."), this is the actual document, uploadable
 * from Stage 5 only.
 *
 * "Correct Amount? (Shivani)" is also new and Stage 5-only — explicit
 * follow-up 2026-12-04 ("ek shivani maam ka yes and no karo and amount jo
 * correct hai tho same amount aaye and wrong hai tho type ka option deo"):
 * Amount stays read-only (the figure fetched from Stage 4.5/Akash) always —
 * never editable here. Setting this to 'No' only reveals a separate
 * "Corrected Amount" input (its own `correctedAmount` field) instead of
 * letting the typed value overwrite `amount` itself — explicit follow-up
 * ("stage 4.5 mein amount daalo, stage 5 mein No likh ke alag amount dala
 * tho rewrite nahi hona chahiye"): Stage 4.5's own queue reads `amount`
 * only, so it must never change because of a Stage-5-only correction. */
export function FinalConfirmationTableEditor({ containerNo, rowNum, status, table: initialTable, readOnly = false }) {
  const [table, setTable] = useState(() => (initialTable || []).map((row) => ({ ...row })));
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');

  // Explicit follow-up 2026-12-04 ("mujhe stage 5 mai bhi dekhna hai alg
  // stage4.5 nahi fill kiya hai tho bhi") — REVERSED again: shows
  // independently of Stage 4.5, as soon as the table has rows at all (same
  // condition the backend seeds it under — Stage 4A Approved).
  if (!table.length) return null;

  const setField = (i, field, value) => {
    setSaved(false);
    setTable((prev) => prev.map((row, idx) => (idx === i ? { ...row, [field]: value } : row)));
  };

  const uploadFileFor = async (i, field, file) => {
    try {
      const url = await uploadStageFile(file);
      setField(i, field, url);
    } catch (e) {
      setError(apiErrorMessage(e));
    }
  };

  const save = async () => {
    setBusy(true);
    setError('');
    try {
      await saveFinalConfirmationTableData(containerNo, table, rowNum);
      setSaved(true);
    } catch (e) {
      setError(apiErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <h3 className={styles.sectionTitle}>Final Confirmation (Stage 4.5){status ? ` — ${status}` : ''}</h3>
      <p className={styles.sectionHint}>
        {readOnly
          ? 'The same Stage 4.5 entry as in Stage 5 — view only here.'
          : 'Same cost table as Stage 4.5\'s own Final Confirmation queue (Amount/Client Emails Send/Client Approval/File Upload/Invoice are shared, editable from either place) — PI / Tax Invoice and Shivani\'s Amount check are only here.'}
      </p>
      {/* A disabled fieldset switches off every select, input and upload
          button inside it in one go; the border/padding are reset so it
          looks exactly like the editable table. */}
      <fieldset disabled={readOnly} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
      <div style={{ overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
          <thead>
            <tr>
              {['All', 'Amount', 'Correct Amount? (Shivani)', 'Corrected Amount', 'Client Emails Send', 'Client Approval', 'File Upload', 'Invoice', 'PI / Tax Invoice'].map((h) => (
                <th key={h} style={{ textAlign: 'left', padding: '6px 8px', borderBottom: '1px solid var(--border)' }}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {table.map((row, i) => {
              return (
              <tr key={row.key}>
                <td style={{ padding: '6px 8px' }}>{row.label}</td>
                <td style={{ padding: '6px 8px' }}>{row.amount || '—'}</td>
                <td style={{ padding: '6px 8px' }}>
                  <select value={row.shivaniCorrect} onChange={(e) => setField(i, 'shivaniCorrect', e.target.value)}>
                    <option value="">—</option>
                    <option value="Yes">Yes</option>
                    <option value="No">No</option>
                  </select>
                </td>
                <td style={{ padding: '6px 8px' }}>
                  <input type="number" step="0.01" value={row.correctedAmount} onChange={(e) => setField(i, 'correctedAmount', e.target.value)} onWheel={(e) => e.target.blur()} style={{ width: 100 }} />
                </td>
                <td style={{ padding: '6px 8px' }}>
                  <select value={row.clientEmailSent} onChange={(e) => setField(i, 'clientEmailSent', e.target.value)}>
                    <option value="">—</option>
                    <option value="Yes">Yes</option>
                    <option value="No">No</option>
                  </select>
                </td>
                <td style={{ padding: '6px 8px' }}>
                  <select value={row.clientApproval} onChange={(e) => setField(i, 'clientApproval', e.target.value)}>
                    <option value="">—</option>
                    <option value="Yes">Yes</option>
                    <option value="No">No</option>
                  </select>
                </td>
                <td style={{ padding: '6px 8px' }}>
                  {row.fileUrl && <div>{renderCellValue(row.fileUrl)}</div>}
                  <FileUpload label={row.fileUrl ? 'Replace file' : 'Upload file'} onSelected={(file) => uploadFileFor(i, 'fileUrl', file)} />
                </td>
                <td style={{ padding: '6px 8px', color: 'var(--text-2)' }}>{row.invoiceNote || '—'}</td>
                <td style={{ padding: '6px 8px' }}>
                  {row.piTaxInvoiceUrl && <div>{renderCellValue(row.piTaxInvoiceUrl)}</div>}
                  <FileUpload label={row.piTaxInvoiceUrl ? 'Replace file' : 'Upload file'} onSelected={(file) => uploadFileFor(i, 'piTaxInvoiceUrl', file)} />
                </td>
              </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      </fieldset>
      {error && <p className={styles.error}>{error}</p>}
      {!readOnly && (
        <div className={styles.actions} style={{ justifyContent: 'flex-start', marginTop: 8 }}>
          <Button size="sm" variant="secondary" loading={busy} onClick={save}>{saved ? 'Saved' : 'Save Table'}</Button>
        </div>
      )}
    </>
  );
}

/**
 * Stage 5's (Billing Reconciliation) own data, read-only reference —
 * explicit request 2026-10-30 ("stage 5 data filed dat shoe stage 6 show"):
 * the SD Refund reviewer needs this same figure set Payment Status already
 * got one stage later (getOffLeaseStageDetail's _stage5Data, built for
 * internal stage 8 AND 11 — see that block's own doc comment). Mirrors
 * Stage1DataNote's own shape/placement, just for the stage after it.
 */
function Stage5DataNote({ data }) {
  if (!data) return null;
  const rows = [
    ['Status', data.status],
    ['Rentals Billed Till Date', data.rentalsBilledTillDate],
    ['Outstanding Amount', data.outstandingAmount],
    ['Date - Billed Till', data.dateBilledTill],
    ['Repair Charges Billed', data.repairChargesBilled],
    ['Transport Cost Billed', data.transportCostBilled],
    ['Adjust Security Deposit', data.adjustSecurityDeposit],
    ['Final Payable Amount', data.finalPayableAmount],
    ['Security Deposit Amount', data.securityDepositAmount],
    ['Reconcile Entire Cycle', data.reconcileEntireCycle],
    ['Ledger', data.ledgerFileUrl ? renderCellValue(data.ledgerFileUrl) : null],
    ['SD Refund Amount to Pay', data.sdRefundAmount],
    ['SD Refund Document', data.sdRefundFileUrl ? renderCellValue(data.sdRefundFileUrl) : null],
    ['Remark', data.remark]
  ];
  return (
    <div className={styles.plainFieldList}>
      {rows.map(([label, value]) => (
        <div className={styles.plainFieldRow} key={label}>
          <span className={styles.plainFieldLabel}>{label}</span>
          <span className={styles.plainFieldValue}>{value || '—'}</span>
        </div>
      ))}
    </div>
  );
}

/**
 * A labelled block of read-only values from one of the FMS tabs. Renders
 * nothing at all when that tab was not consulted for this stage, and an
 * explicit note when it was consulted but found no match — "no row matched" is
 * information, whereas a silently absent section reads as an oversight.
 */
/**
 * Field groups for the FMS panels.
 *
 * These sheets are 30-80 columns of mixed concerns — references, route,
 * vehicle, money, documents, approvals — and a flat list of them reads as
 * noise however it is styled. Grouping is what makes the panel scannable:
 * a reader looking for the LR number goes to Vehicle & Driver rather than
 * sweeping every field.
 *
 * Matched on the label text because the three tabs name their columns
 * differently and by position would break the moment a column moved. First
 * matching group wins, so ORDER MATTERS here — "Delivery Order Number" is a
 * reference, not a route field, so Reference is tested first.
 */
const FMS_GROUPS = [
  { title: 'Reference', tone: 'navy', re: /quotation|order (received )?number|booking order|do number|delivery order|cleaned_do|timestamp|^user$|email/i },
  { title: 'Client & Container', tone: 'info', re: /client|customer|container|size|type|movement|wt\b|quantity/i },
  { title: 'Route', tone: 'teal', re: /city|address|pin ?code|yard|location|destination|pickup|pick-up|delivery(?! order)/i },
  { title: 'Vehicle & Driver', tone: 'violet', re: /vehicle|truck|driver|lr |lr no|transporter|person|mobile|pan|licence|license|rc book/i },
  { title: 'Dates & Transit', tone: 'amber', re: /date|transit|days/i },
  { title: 'Charges', tone: 'success', re: /cost|amount|charge|freight|advance|balance|payment|memo|km\b|bill/i },
  { title: 'Documents & Photos', tone: 'slate', re: /photo|video|copy|scan|attachment|file|interchange|sign/i },
  { title: 'Approval', tone: 'warn', re: /^_|approver|status|remark|followup/i }
];

/** Splits a record's fields into the groups above, preserving sheet order
 *  inside each. Empty groups are dropped, and anything unmatched collects
 *  under "Other" rather than being silently hidden. */
function groupFields(fields) {
  const buckets = new Map(FMS_GROUPS.map((g) => [g.title, []]));
  const other = [];

  for (const pair of fields) {
    const g = FMS_GROUPS.find((x) => x.re.test(pair[0]));
    (g ? buckets.get(g.title) : other).push(pair);
  }

  const out = FMS_GROUPS
    .map((g) => ({ title: g.title, tone: g.tone, items: buckets.get(g.title) }))
    .filter((g) => g.items.length);
  if (other.length) out.push({ title: 'Other', tone: 'slate', items: other });
  return out;
}

/**
 * Spreads the groups across `n` columns, always adding the next group to the
 * SHORTEST column so far.
 *
 * Neither CSS approach worked here. A grid sizes every row to its tallest tile,
 * leaving dead space under the short ones. Multi-column balances to a single
 * computed height and stops once the content fits, which left the right-hand
 * columns completely empty. Distributing explicitly fills every column and
 * leaves no gaps.
 *
 * Height is estimated from the field count plus a constant for the header —
 * close enough to balance, and it needs no DOM measurement or re-layout.
 */
function balanceIntoColumns(groups, n) {
  const cols = Array.from({ length: n }, () => []);
  const heights = new Array(n).fill(0);

  for (const g of groups) {
    const shortest = heights.indexOf(Math.min(...heights));
    cols[shortest].push(g);
    heights[shortest] += g.items.length + 2;   // +2 ≈ header and card padding
  }
  return cols.filter((c) => c.length);          // drop unused columns entirely
}

/**
 * One group as a collapsible bento tile.
 *
 * Open by default — collapsing is for putting a group you have finished with
 * out of the way, not for hiding data behind a click the first time you look.
 * Tiles flow in a masonry column layout, so each takes only its own height and
 * no size hint is needed.
 */
function FmsGroupCard({ group }) {
  const [open, setOpen] = useState(true);

  return (
    <section className={`${styles.fmsGroup} ${styles[`tone_${group.tone}`]}`}>
      <button
        type="button"
        className={styles.fmsGroupTitle}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        {/* A real control, not a text glyph: a boxed chevron that ROTATES on
            toggle is what makes a card read as an accordion. */}
        <span className={`${styles.fmsChevron} ${open ? styles.fmsChevronOpen : ''}`} aria-hidden="true">
          <svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M6 9.5l6 6 6-6" />
          </svg>
        </span>
        {group.title}
        <span className={styles.fmsGroupCount}>{group.items.length}</span>
      </button>

      {open && (
        <div className={styles.fmsFields}>
          {group.items.map(([label, value]) => (
            <div key={label} className={styles.fmsItem}>
              <span className={styles.fmsLabel}>{label}</span>
              <span className={styles.fmsValue}>{renderCellValue(value)}</span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

/**
 * A stage form split into labelled sections, one per field `group`.
 *
 * Twenty fields in a single grid — nine of them near-identical "Choose file"
 * links — meant reading the whole form to find one input. Sections turn that
 * into four short, self-describing blocks, so the reader only looks at the one
 * they need.
 *
 * Group order follows the field order in stageFields.js; the same reason the
 * FMS panel keeps sheet order rather than sorting.
 */
function FormSections({ fields, values, pendingFiles, disabled, onChange, onFile }) {
  const sections = [];
  for (const f of fields) {
    const title = f.group || '';
    const last = sections[sections.length - 1];
    if (last && last.title === title) last.items.push(f);
    else sections.push({ title, items: [f] });
  }

  return (
    <div className={styles.formSections}>
      {sections.map((s) => (
        <section key={s.title} className={styles.formSection}>
          {s.title && <h4 className={styles.formSectionTitle}>{s.title}</h4>}
          <div className={styles.fieldGrid}>
            {s.items.map((f) => (
              <Field
                key={f.key}
                field={f}
                value={values[f.key]}
                pendingFile={pendingFiles[f.key]}
                onChange={(v) => onChange(f.key, v)}
                onFile={(payload) => onFile(f.key, payload)}
                disabled={disabled}
              />
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

/** undefined = sheet unreadable; null = read but no match; object = found.
 *  Three different facts — a failed read must never read as "no record". */
const fmsState = (record) => (record === undefined ? 'unread' : record?.fields?.length ? 'found' : 'missing');
const FMS_STATE_TEXT = { found: 'Fetched', missing: 'No record', unread: 'Unavailable' };

/** DO Number straight off the live STAGE-9 match (fmsTransport), same field
 *  FMS_GROUPS' "Reference" regex recognizes. BUG FOUND 2026-10-03: doFetched
 *  below was gated purely on OL_SHEET's own col_48, which only ever gets
 *  written by the Client-to-Client send-back re-fetch
 *  (_populateTransportationFromClientToClientLease, offlease.service.js) —
 *  no route exists that writes it for a normal container, so Move To Stage
 *  stayed permanently locked for every container that isn't a Client-to-
 *  Client case, even once STAGE-9 itself was plainly fetched and showing a
 *  real DO Number right above it. col_48 is still checked too (whichever
 *  resolves first), so an already-populated Client-to-Client row is
 *  unaffected. */
function _doNumberFromFms(record) {
  const pair = record?.fields?.find(([label]) => /\bdo\s*number\b|delivery order number/i.test(label));
  return pair ? String(pair[1] || '').trim() : '';
}

/**
 * STAGE-8 -> 9 -> 10 as clickable steps, with only the selected step's detail
 * shown.
 *
 * Three columns side by side still scrolled: STAGE-9 alone returns 66 fields.
 * One step at a time, in a grid that flows into columns, fits the detail in
 * the modal without any vertical scrolling.
 */
function FmsSteps({ steps, onRetry }) {
  /* Opens on the first step that actually has data — landing on an empty
     STAGE-8 would hide the two populated ones behind a click. */
  const firstWithData = steps.find((s) => fmsState(s.record) === 'found')?.n ?? steps[0].n;
  const [active, setActive] = useState(firstWithData);
  const step = steps.find((s) => s.n === active) || steps[0];
  const state = fmsState(step.record);

  return (
    <div className={styles.fmsWrap}>
      <div className={styles.stepRow} role="tablist">
        {steps.map((s, i) => {
          const st = fmsState(s.record);
          return (
            <Fragment key={s.n}>
              {i > 0 && <span className={styles.stepLine} aria-hidden="true" />}
              <button
                type="button"
                role="tab"
                aria-selected={s.n === active}
                className={`${styles.step} ${styles[`step_${st}`]} ${s.n === active ? styles.stepActive : ''}`}
                onClick={() => setActive(s.n)}
              >
                <span className={styles.stepNum}>{s.n}</span>
                <span className={styles.stepLabel}>{s.label}</span>
                <span className={styles.stepState}>{FMS_STATE_TEXT[st]}</span>
              </button>
            </Fragment>
          );
        })}
      </div>

      {state === 'found'
        ? (
          /* Grouped into sections, each flowing into columns. Sheet order is
             kept WITHIN a group, so related fields stay adjacent as they are
             on the sheet. */
          <div className={styles.fmsGroups}>
            {balanceIntoColumns(groupFields(step.record.fields), 3).map((col, i) => (
              <div className={styles.fmsCol} key={i}>
                {col.map((g) => <FmsGroupCard key={g.title} group={g} />)}
              </div>
            ))}
          </div>
        )
        : (
          <p className={styles.fmsEmpty}>
            {/* This moved to a Mongo mirror 2026-08-28 specifically so a
                Sheets quota hit can no longer cause this — a failure here now
                is a transient read/connection hiccup, not the routine
                "shared quota exhausted" the old wording described. */}
            {state === 'unread'
              ? (
                <>
                  Could not load this data just now — try again.{' '}
                  {onRetry && <button type="button" className={styles.linkBtn} onClick={onRetry}>Retry</button>}
                </>
              )
              : step.empty}
          </p>
        )}
    </div>
  );
}

/* 'Purchased' added 2026-10-03 (explicit request: "add the one option
   purchased and remarks") — the container was bought outright rather than
   transported onward. No field of its own like Client Scope/Other have;
   Remarks (already generic to every reason below) is the only context it
   needs. */
/* 'Location Change' added 2026-12-08 (explicit request) — a relocation
   rather than a return; lands at Stage 4.5, Final Confirmation. Remarks
   only, no fields of its own. Must stay in step with OL_MOVE_REASONS in
   offlease.service.js, which validates this list server-side. */
const MOVE_REASON_OPTIONS = ['Client to Client', 'Client Scope', 'Other', 'Purchased', 'Location Change'];

/** Display stage number (submitted to the backend) -> friendly label. Only
 *  Gate In / Inspection / Final Billing are valid direct-jump destinations
 *  from Stage 2 — see OL_JUMP_TARGET_INTERNALS on the backend. Values
 *  updated 2026-09-18 (explicit request) to match the renumbering — must
 *  stay in step with OL_STAGE_DISPLAY there. */
/* BUG FOUND AND FIXED 2026-09-24: these values are submitted as a DISPLAY
   stage number, resolved back to an internal stage on the backend via
   OL_INTERNAL_BY_DISPLAY.get(display) — they must always match the CURRENT
   live numbering (constants/stages.js's WORKFLOW / offlease.service.js's
   OL_ACTIVE_STAGE_NUMS), not be hand-duplicated once and left behind. This
   array was never updated when internal Stage 10 ("LR & Return
   Transportation") was removed 2026-09-22, which shifted Gate In/Inspection/
   Final Billing's own display numbers back down by one — so choosing
   "Stage 5 – Inspection Checklist" here was silently submitting moveToStage
   = "5", which the backend now resolves to Final Billing (today's real
   Stage 5), not Inspection. Confirmed harmless for every jump recorded
   BEFORE 2026-09-22 (those genuinely used the old numbering), but a live
   landmine for any jump made after it and before this fix. */
const MOVE_JUMP_TARGET_OPTIONS = [
  { value: '3', label: 'Stage 3 – Gate In' },
  { value: '4', label: 'Stage 4 – Inspection Checklist' },
  { value: '5', label: 'Stage 5 – Final Billing' }
];

/**
 * Stage 2 (Transportation) "Move To Stage" — a manual alternate-disposition
 * move for containers that never go through the FMS-tracked transport chain
 * (STAGE-8/9/10) at all: a direct client-to-client transfer, or some other
 * movement type with nothing for the FMS panel above to ever match.
 *
 * All three reasons record a Lifting Date and a direct Move To Stage
 * destination (Stage 3/4/5), and the record appears there immediately,
 * skipping whatever normally sits in between — see saveOffLeaseMoveToStage's
 * doc comment on the backend. That destination stage then offers Send Back
 * (SendBackPanel below) to undo it.
 *
 * Reason = "Client Scope" additionally captures a free-text Scope, and
 * stays gated on `fmsFound` exactly as before: `fmsChecked` locks the whole
 * form until the STAGE-8 check above resolves at all; once resolved, it
 * stays locked until a STAGE-8 record IS found (explicit, twice-confirmed
 * request 2026-09-24 — a deliberate reversal of this feature's original
 * "escape hatch for containers with none" framing). Enforced again
 * server-side (saveOffLeaseMoveToStage/Fast). Reason = "Other" additionally
 * captures a free-text Comment / Type — it ORIGINALLY had the same gate as
 * Client Scope, but is now exempt from it (see the "Purchased"/"Other"
 * paragraph below).
 *
 * Reason = "Client to Client" is REDESIGNED, same day, on top of that
 * (explicit follow-up request): it no longer needs fmsFound at all, and no
 * longer jumps the container anywhere on submit. Instead it asks for a DO
 * Number and just saves a draft (submitMoveToStageClientToClientPending) —
 * see `ctcPending` below and OL_CTC_PENDING_*_COL's own doc comment on the
 * backend. The container stays in Transportation's own pending queue,
 * labelled "Client to Client — Stage 8 Fetch Pending (DO: ...)", until a
 * background job matches that DO against STAGE-8 and finalizes the jump on
 * its own — nothing left to do here once the draft is saved.
 *
 * `doFetched` — explicit request 2026-09-25: the Reason dropdown stays
 * restricted to "Purchased"/"Other" only until a DO Number is on file for
 * this container — OL_SHEET's own col_48 (set by the "Client to Client"
 * Send Back re-fetch, saveOffLeaseSendBack's
 * _populateTransportationFromClientToClientLease) OR, for every other
 * container (col_48 is never written for a non-Client-to-Client row — see
 * _doNumberFromFms's own doc comment, bug found 2026-10-03), the live
 * STAGE-9 match shown in the FMS panel just above. Client Scope's own
 * fmsChecked/fmsFound lock is unchanged once a DO Number opens up the
 * other reasons.
 *
 * "Purchased" and "Other" ARE BOTH EXEMPT from the doFetched gate above and
 * the fmsChecked/fmsFound gate below — "Purchased" from explicit request
 * 2026-10-30 ("sale container... not any condition": a container sold
 * outright is never transported, so it structurally never gets a DO Number
 * or a STAGE-8 movement record — gating it on either made it unreachable
 * for the exact containers it was added for), "Other" from the same day's
 * explicit follow-up ("other add the only remaks" — a genuinely
 * miscellaneous move shouldn't be blocked on a STAGE-8 match that may
 * never come either; Comment/Type and Lifting Date both became optional
 * for it at the same time, only Remarks + a destination are needed now).
 * Both mirrored server-side in _skipsStage8Gate/_prepareMoveToStage.
 * Client Scope/Client to Client are unaffected.
 */
/**
 * The one-line answer to "did my file actually upload?" — explicit request
 * 2026-12-09 ("jab file upload hota hai tho success hona chhaiye hai").
 * The file field's own green state says "attached"; this says what
 * happened, including the case the field cannot show: Drive was
 * rate-limited and the background worker now owns the file, which is a
 * success for the user even though no URL exists yet.
 */
/* Exported so BulkStage5Modal can show the same four states for its own
   upload-on-pick file fields — the wording and ordering of these states is
   the agreed convention for every immediate upload in the app, and a second
   hand-written copy would drift from it. */
export function ProofStatus({ busy, url, queued, error }) {
  if (busy) return <p className={styles.sectionHint}>Uploading file…</p>;
  if (error) return <p className={styles.error}>File did not upload: {error}</p>;
  if (url) {
    return (
      <p className={styles.sectionHint}>
        ✓ File uploaded — <a href={url} target="_blank" rel="noreferrer">open</a>
      </p>
    );
  }
  if (queued) {
    return (
      <p className={styles.sectionHint}>
        ✓ File received — Google Drive is busy right now, so it will finish uploading on its own and attach itself to this record.
      </p>
    );
  }
  return null;
}

function MoveToStageSection({ containerNo, rowNum, canMove, fmsChecked, fmsFound, doFetched, alreadyMoved, ctcPending, onMoved }) {
  const [reason, setReason] = useState('');
  const [newClientName, setNewClientName] = useState('');
  const [clientScope, setClientScope] = useState('');
  const [commentType, setCommentType] = useState('');
  const [doNumber, setDoNumber] = useState('');
  const [remarks, setRemarks] = useState('');
  const [date, setDate] = useState('');
  const [moveToStage, setMoveToStage] = useState('');
  // Offered on EVERY reason since 2026-12-09 ("sab file mai de do haa yah
  // wala") — Purchased-only when first added 2026-10-30, then Location
  // Change too. Required for Purchased alone; optional elsewhere. One piece
  // of state serves all of them because only one reason is ever selected.
  // proofFile holds
  // the SAME {base64Data, mimeType, fileName} payload shape the outer form's
  // own pendingFiles does (FileFieldInput's onFile), uploaded at submit time
  // via uploadStageFile — this section has no pendingFiles plumbing of its
  // own from the parent, so it manages this one file locally instead.
  const [newOrderNo, setNewOrderNo] = useState('');
  const [proofFile, setProofFile] = useState(null);
  /* UPLOAD-ON-PICK — explicit request 2026-12-09, asked twice ("jab file
     upload hota hai tho success hona chhaiye hai"). The file used to be
     held in the browser until Submit, so the field could only ever say
     "uploads when you save" and the user got no confirmation that the file
     itself was good. Now it goes to Drive the moment it is chosen and the
     field flips to its green "attached" state.

     `proofUrl` holding a real Drive URL is what FileFieldInput reads as
     done; `proofQueued` means Drive was rate-limited and the background
     worker has it (see uploadStageFile's attach target) — still a success
     from the user's point of view, just not instant.

     Trade-off, accepted deliberately: a file picked and then abandoned
     leaves an unused file in the Drive folder. That already happened on
     every failed submit before this, and an orphan is cheaper than a user
     unable to tell whether their proof was accepted. */
  const [proofUrl, setProofUrl] = useState('');
  const [proofQueued, setProofQueued] = useState(false);
  const [proofBusy, setProofBusy] = useState(false);
  const [proofError, setProofError] = useState('');

  const handleProofPick = async (file) => {
    setProofFile(file);
    setProofUrl('');
    setProofQueued(false);
    setProofError('');
    if (!file) return;
    setProofBusy(true);
    try {
      const url = await uploadStageFile(file, { attach: 'offleaseMoveProof', field: 'proofFile', rowNum });
      if (url) setProofUrl(url);
      else setProofQueued(true); // Drive quota — the retry worker owns it now
    } catch (e) {
      setProofError(apiErrorMessage(e));
    } finally {
      setProofBusy(false);
    }
  };
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(null); // { label } once moved or saved as pending

  // 'Purchased' always lands on Stage 5 — Final Billing — never a client
  // choice (see _prepareMoveToStage's own doc comment on the backend,
  // which ignores whatever moveToStage is sent for this reason anyway).
  // Kept in sync here too so the "Move To Stage" field below can just
  // display it read-only rather than needing its own separate codepath.
  /* 'Client Scope' always lands on Stage 3 — Gate In — explicit request
     2026-12-08 ("move stage direct stage 3 not opetion any mire stage"),
     the same fixed-destination treatment 'Purchased' already has. The box
     is coming back into the depot, so Inspection and Final Billing were
     never real choices for this reason. Enforced server-side too
     (_prepareMoveToStage ignores whatever moveToStage is sent for it), so
     the read-only field below is a convenience, not the guarantee. */
  useEffect(() => {
    if (reason === 'Purchased') setMoveToStage('5');
    if (reason === 'Location Change') setMoveToStage('5'); // displays as Stage 4.5 — see the select below
    if (reason === 'Client Scope') setMoveToStage('3');
  }, [reason]);

  // Already recorded (this modal was reopened after a Move) — show what was
  // saved instead of an editable form; there's nothing left to submit here,
  // Send Back (on the destination stage) is the only way to change it now.
  if (alreadyMoved?.active) {
    const target = MOVE_JUMP_TARGET_OPTIONS.find((o) => Number(o.value) === alreadyMoved.jumpTargetDisplay);
    return (
      <div className={styles.fmsWrap}>
        <h3 className={styles.sectionTitle}>Move To Stage</h3>
        <p className={styles.sectionHint}>
          Reason: {alreadyMoved.reason}
          {alreadyMoved.newClientName ? ` — New Client: ${alreadyMoved.newClientName}` : ''}
          {alreadyMoved.clientScope ? ` (${alreadyMoved.clientScope})` : ''}
          {alreadyMoved.commentType ? ` — ${alreadyMoved.commentType}` : ''}
          {alreadyMoved.date ? ` · Lifting ${alreadyMoved.date}` : ''}
          {alreadyMoved.newOrderNo ? ` · Order No: ${alreadyMoved.newOrderNo}` : ''}
          {alreadyMoved.remarks ? ` · ${alreadyMoved.remarks}` : ''}
          {target ? ` · Moved to ${target.label}` : ''}
          {alreadyMoved.proofFileUrl && (
            <> · <a href={alreadyMoved.proofFileUrl} target="_blank" rel="noreferrer">Proof file</a></>
          )}
        </p>
      </div>
    );
  }

  // Client to Client draft already saved, still awaiting the background
  // STAGE-8 match — nothing editable here; it either resolves on its own or
  // stays exactly like this. No Send-Back-style undo exists for a draft
  // (there's nothing to undo — it hasn't moved anywhere yet).
  if (ctcPending?.active) {
    return (
      <div className={styles.fmsWrap}>
        <h3 className={styles.sectionTitle}>Move To Stage</h3>
        <p className={styles.sectionHint}>
          Client to Client — Stage 8 Fetch Pending (DO: {ctcPending.doNumber})
          {ctcPending.newClientName ? ` — New Client: ${ctcPending.newClientName}` : ''}
          {ctcPending.date ? ` · Lifting ${ctcPending.date}` : ''}
          {ctcPending.remarks ? ` · ${ctcPending.remarks}` : ''}
          {ctcPending.jumpTargetDisplay ? ` · Will move to Stage ${ctcPending.jumpTargetDisplay} once confirmed` : ''}
        </p>
        <p className={styles.sectionHint}>
          This container stays in Transportation until STAGE-8 confirms DO {ctcPending.doNumber} — checked automatically
          every few minutes, nothing further to do here.
        </p>
      </div>
    );
  }

  const handleMove = async () => {
    if (!reason) { setError('Select a Reason first.'); return; }
    setError('');

    if (reason !== 'Purchased' && reason !== 'Other' && reason !== 'Location Change' && !date) { setError('Date is required.'); return; }
    if (!moveToStage) { setError('Select a Move To Stage destination.'); return; }
    const target = MOVE_JUMP_TARGET_OPTIONS.find((o) => o.value === moveToStage);
    const destLabel = target?.label || `Stage ${moveToStage}`;

    /* The file field is shared by every reason since 2026-12-09, so these
       two checks are too. Submitting mid-upload would send proofUrl='' with
       proofPending=true and hand a file the worker is about to finish to
       the retry queue instead; submitting after a failed upload would file
       the move with paperwork the user believes is attached. Purchased adds
       its own "a file is mandatory" check below — these two only say "the
       file you DID pick is not ready yet". */
    if (proofBusy) { setError('Wait for the file to finish uploading.'); return; }
    if (proofError) { setError(`File did not upload: ${proofError}`); return; }
    // Attached on every reason's payload below — see handleProofPick.
    const proofArgs = { proofFileUrl: proofUrl, proofPending: !proofUrl && !!proofFile };

    if (reason === 'Purchased') {
      const orderNo = newOrderNo.trim();
      if (!orderNo) { setError('New Order No is required.'); return; }
      if (!proofFile) { setError('Proof file is required.'); return; }
      setBusy(true);
      try {
        /* Attach target added 2026-12-08 after a live failure: Drive's
           shared quota was exhausted, uploadStageFile returned no URL and
           the move was refused three times in a row, while the background
           retry worker uploaded all three files successfully a minute
           later — with attachTo null, so every recovered URL was thrown
           away. The destination is named, not numbered: 'offleaseMoveProof'
           resolves to OL_MOVE_PROOF_FILE_COL inside upload.controller.js,
           so the real column never travels through the browser. */
        /* Already uploaded when the file was picked (see handleProofPick).
           An empty proofUrl here means Drive was rate-limited and the
           retry worker holds it — go ahead with the move and let that
           worker fill the proof cell in when Drive accepts. A rate-limited
           Drive should delay the paperwork, not block the sale. */
        await submitMoveToStage(containerNo, {
          reason, remarks: remarks.trim(), date, moveToStage: '5', newOrderNo: orderNo,
          proofFileUrl: proofUrl, proofPending: !proofUrl, rowNum
        });
        setDone({
          label: `Purchased (Order No ${orderNo}) — moved directly to Stage 4.5 – Final Confirmation`
            + (proofUrl ? '' : ' · proof upload queued, it will attach itself shortly')
        });
      } catch (e) {
        setError(apiErrorMessage(e));
      } finally {
        setBusy(false);
      }
      return;
    }

    if (reason === 'Client to Client') {
      const name = newClientName.trim();
      if (!name) { setError('New Client Name is required.'); return; }
      const doNo = doNumber.trim();
      if (!doNo) { setError('DO Number is required.'); return; }
      setBusy(true);
      try {
        /* The optional file rides along on the DRAFT. It is stored right
           away and survives the background finalize untouched — see
           _prepareCtcPending and _moveColumnValues on the backend. */
        await submitMoveToStageClientToClientPending(containerNo, { doNumber: doNo, newClientName: name, remarks: remarks.trim(), date, moveToStage, ...proofArgs, rowNum });
        setDone({
          label: `Client to Client (${name}) — saved as pending, awaiting STAGE-8 confirmation for DO ${doNo}`
            + (proofArgs.proofPending ? ' · file upload queued, it will attach itself shortly' : '')
        });
      } catch (e) {
        setError(apiErrorMessage(e));
      } finally {
        setBusy(false);
      }
      return;
    }

    const payload = { reason, remarks: remarks.trim(), date, moveToStage, ...proofArgs, rowNum };
    let successLabel = '';
    if (reason === 'Location Change') {
      /* Remarks + an OPTIONAL file. destLabel is not used: it resolves '5'
         to "Stage 5 – Final Billing", which is the jump target but NOT
         where this reason stops. The upload mirrors Purchased exactly,
         attach target included, so a Drive quota outage defers the file
         rather than failing the move — see that branch's own comment. */
      setBusy(true);
      try {
        await submitMoveToStage(containerNo, payload);
        setDone({
          label: 'Location Change — moved to Stage 4.5 – Final Confirmation'
            + (proofArgs.proofPending ? ' · file upload queued, it will attach itself shortly' : '')
        });
      } catch (e) {
        setError(apiErrorMessage(e));
      } finally {
        setBusy(false);
      }
      return;
    }
    if (reason === 'Client Scope') {
      const scope = clientScope.trim();
      if (!scope) { setError('Scope is required.'); return; }
      payload.clientScope = scope;
      successLabel = `Client Scope (${scope}) — moved directly to ${destLabel}`;
    } else {
      const ct = commentType.trim();
      payload.commentType = ct;
      successLabel = ct ? `Other (${ct}) — moved directly to ${destLabel}` : `Other — moved directly to ${destLabel}`;
    }

    if (proofArgs.proofPending) successLabel += ' · file upload queued, it will attach itself shortly';

    setBusy(true);
    try {
      await submitMoveToStage(containerNo, payload);
      setDone({ label: successLabel });
    } catch (e) {
      setError(apiErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  if (done) {
    return (
      <div className={styles.savedPanel}>
        <p className={styles.savedTitle}>Saved</p>
        <p className={styles.savedHint}>{containerNo} — {done.label}.</p>
        <div className={styles.savedActions}>
          <Button type="button" variant="primary" onClick={onMoved}>Done</Button>
        </div>
      </div>
    );
  }

  /* Client to Client no longer needs fmsChecked/fmsFound at all — see this
     component's own doc comment. Client Scope/Other keep the REVERSED
     2026-09-24 gate (locked until STAGE-8 IS found), unaffected by the
     Client to Client redesign. 'Purchased' is exempt from every gate below
     — see this component's own doc comment. */
  const isCtc = reason === 'Client to Client';
  const isPurchased = reason === 'Purchased';
  const isOther = reason === 'Other';
  /* CHANGED 2026-12-08 (explicit request: "add the client scope", with a
     screenshot of this dropdown showing only Purchased/Other): Client Scope
     is now offered — and genuinely usable — with no DO Number on file,
     joining Purchased/Other's exemption from BOTH gates. Offering it in the
     list without also lifting the fmsChecked/fmsFound lock below would have
     put a selectable option in front of users that leaves every field
     disabled, so the two move together. Mirrored server-side in
     _skipsStage8Gate (offlease.service.js) — the UI gate was only ever a
     convenience; the write path is the real check. Client to Client is
     unchanged: it still needs its DO Number, because that number IS what
     the background job later matches against STAGE-8 to finalize the jump. */
  const isClientScope = reason === 'Client Scope';
  // 'Location Change' (2026-12-08): no DO, no STAGE-8 record, no fields of
  // its own — same exemptions as Other, with a fixed Stage 4.5 destination.
  const isLocationChange = reason === 'Location Change';
  const locked = busy || !canMove
    || (!isCtc && !isPurchased && !isOther && !isClientScope && !isLocationChange && (!fmsChecked || !fmsFound));
  const reasonOptions = doFetched ? MOVE_REASON_OPTIONS : ['Client Scope', 'Purchased', 'Other', 'Location Change'];

  return (
    <div className={styles.fmsWrap}>
      <h3 className={styles.sectionTitle}>Move To Stage</h3>
      {!doFetched && (
        <p className={styles.sectionHint}>
          Locked for "Client to Client" until this container's DO Number is fetched into Transportation —
          "Client Scope", "Purchased" (sold outright) and "Other" can all move without one.
        </p>
      )}
      <div className={styles.fieldGrid}>
        <Field
          field={{ key: 'reason', label: 'Reason', type: 'select', options: reasonOptions }}
          value={reason}
          onChange={(v) => { setReason(v); setError(''); }}
          disabled={busy || !canMove}
        />
        {reason === 'Client to Client' && (
          <>
            <Field
              field={{ key: 'newClientName', label: 'New Client Name', type: 'text', required: true }}
              value={newClientName}
              onChange={setNewClientName}
              disabled={locked}
            />
            <Field
              field={{ key: 'doNumber', label: 'DO Number', type: 'text', required: true }}
              value={doNumber}
              onChange={setDoNumber}
              disabled={locked}
            />
          </>
        )}
        {reason === 'Client Scope' && (
          <Field
            field={{ key: 'clientScope', label: 'Scope', type: 'text', required: true }}
            value={clientScope}
            onChange={setClientScope}
            disabled={locked}
          />
        )}
        {reason === 'Other' && (
          <Field
            field={{ key: 'commentType', label: 'Comment / Type (optional)', type: 'text' }}
            value={commentType}
            onChange={setCommentType}
            disabled={locked}
          />
        )}
        {isPurchased && (
          <Field
            field={{ key: 'newOrderNo', label: 'New Order No', type: 'text', required: true }}
            value={newOrderNo}
            onChange={setNewOrderNo}
            disabled={locked}
          />
        )}
        {/* ONE file field, shared by every reason — explicit request
            2026-12-09 ("sab file mai de do haa yah wala", sent with a
            screenshot of this exact field under Purchased). It used to
            exist only for Purchased and Location Change, so a Client to
            Client handover note or an "Other" mail approval had nowhere
            to go. Required for Purchased alone; optional everywhere else,
            because only a sale genuinely cannot be recorded without its
            paperwork. Backed by the single OL_MOVE_PROOF_FILE_COL for all
            reasons, which is safe: a row carries at most one move.
            `value` is the real Drive URL once uploaded — that is what
            flips the field to its green "attached" state. */}
        {reason && (
          <>
            <Field
              field={{
                key: 'proofFile',
                label: isPurchased ? 'Proof (Invoice / Sale Confirmation)' : 'File (optional)',
                type: 'file',
                required: isPurchased
              }}
              value={proofUrl}
              pendingFile={proofUrl ? null : proofFile}
              onFile={handleProofPick}
              onChange={() => {}}
              disabled={locked || proofBusy}
            />
            <ProofStatus busy={proofBusy} url={proofUrl} queued={proofQueued} error={proofError} />
          </>
        )}
        {reason && (
          <>
            <Field
              field={{ key: 'moveRemarks', label: 'Remarks', type: 'textarea' }}
              value={remarks}
              onChange={setRemarks}
              disabled={locked}
            />
            {reason !== 'Purchased' && reason !== 'Other' && reason !== 'Location Change' && (
              <Field
                field={{ key: 'moveDate', label: 'Lifting Date', type: 'date', required: true }}
                value={date}
                onChange={setDate}
                disabled={locked}
              />
            )}
            <Field
              /* Purchased is shown its real destination — Stage 4.5, Final
                 Confirmation (explicit request 2026-12-08). The stored
                 value stays '5': the jump target column genuinely still
                 says Billing, because that is where the record ends up and
                 it gives the correct skip set. Stage 4.5 is a gate in
                 front of Billing, not a jump destination of its own — see
                 the Purchased hold in getOffLeaseData. */
              field={{
                key: 'moveToStage',
                label: 'Move To Stage',
                type: 'select',
                options: (isPurchased || isLocationChange)
                  ? [{ value: '5', label: 'Stage 4.5 – Final Confirmation' }]
                  : MOVE_JUMP_TARGET_OPTIONS,
                required: true
              }}
              value={moveToStage}
              onChange={setMoveToStage}
              disabled={locked || isPurchased || isClientScope || isLocationChange}
            />
            {isPurchased && (
              <p className={styles.sectionHint}>A purchased container always moves directly to Stage 4.5 – Final Confirmation, then on to Final Billing once confirmed.</p>
            )}
            {isClientScope && (
              <p className={styles.sectionHint}>A "Client Scope" move always goes directly to Stage 3 – Gate In.</p>
            )}
            {isLocationChange && (
              <p className={styles.sectionHint}>A "Location Change" always goes to Stage 4.5 – Final Confirmation, then on to Final Billing once confirmed.</p>
            )}
          </>
        )}
      </div>

      {error && <div className={styles.error}>{error}</div>}
      {!canMove && <p className={styles.sectionHint}>You don't have permission to move this stage.</p>}
      {canMove && !isCtc && !isPurchased && !isOther && !isClientScope && !fmsChecked && <p className={styles.sectionHint}>Checking STAGE-8 for this container — Move To Stage unlocks once that finishes.</p>}
      {canMove && !isCtc && !isPurchased && !isOther && !isClientScope && fmsChecked && !fmsFound && (
        <p className={styles.sectionHint}>
          No STAGE-8 movement record found for this container yet — Move To Stage stays locked until one is fetched.
        </p>
      )}
      {canMove && isCtc && (
        <p className={styles.sectionHint}>
          Saving this records a draft only — the container stays in Transportation until the DO Number above matches a
          real STAGE-8 movement, checked automatically every few minutes.
        </p>
      )}

      {reason && (
        <div className={styles.actions}>
          <Button type="button" variant="primary" loading={busy} disabled={locked} onClick={handleMove}>
            {busy ? 'Saving…' : isCtc ? 'Save' : 'Move'}
          </Button>
        </div>
      )}
    </div>
  );
}

/**
 * Shown on whichever stage (Gate In / Inspection / Billing) a record was
 * directly jumped to via Move To Stage — see getOffLeaseStageDetail's
 * `_move.canSendBackHere` on the backend. Reverses the jump: the record
 * returns to Stage 2's own pending queue, the same row (nothing duplicated),
 * with its full history preserved in the separate audit-trail sheet
 * regardless.
 *
 * "Client to Client" (explicit request 2026-09-24, confirmed live on
 * SJKU4000104/GRMU5181208): sending one of these back ALSO re-fetches its
 * real transport data from FMS and populates Stage 2's Transportation
 * columns with it — see the backend's saveOffLeaseSendBack/
 * _populateTransportationFromClientToClientLease doc comments. That's also
 * why this panel can appear on Billing even when the jump originally landed
 * earlier (Gate In/Inspection): canSendBackHere allows it once a "Client to
 * Client" row has progressed all the way to Billing without ever getting
 * that data. `submitSendBack`'s return value distinguishes the three
 * outcomes so the confirmation matches what actually happened.
 */
function SendBackPanel({ containerNo, rowNum, moveInfo, onSentBack }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState(null); // 'OK' | 'OK_FMS_POPULATED' | 'OK_FMS_NOT_FOUND'

  const handleSendBack = async () => {
    setError('');
    setBusy(true);
    try {
      const r = await submitSendBack(containerNo, rowNum);
      setResult(r || 'OK');
    } catch (e) {
      setError(apiErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const isCtc = moveInfo.reason === 'Client to Client';

  if (result) {
    return (
      <div className={styles.savedPanel}>
        <p className={styles.savedTitle}>Sent back to Stage 2</p>
        <p className={styles.savedHint}>
          {result === 'OK_FMS_POPULATED' && `${containerNo}'s Stage 8 transport data was found and Transportation has been pre-filled from it.`}
          {result === 'OK_FMS_NOT_FOUND' && `${containerNo} is back in Stage 2, but no Stage 8 booking for ${moveInfo.newClientName || 'the new client'} was found yet — it will keep retrying automatically every few minutes.`}
          {result === 'OK' && `${containerNo} is back in Stage 2's pending queue.`}
        </p>
        <div className={styles.savedActions}>
          <Button type="button" variant="primary" onClick={() => onSentBack?.(result)}>Done</Button>
        </div>
      </div>
    );
  }

  return (
    <div className={styles.savedPanel}>
      <p className={styles.savedTitle}>Moved here via Move To Stage</p>
      <p className={styles.savedHint}>
        Reason: {moveInfo.reason}
        {moveInfo.commentType ? ` — ${moveInfo.commentType}` : ''}
        {moveInfo.newClientName ? ` · New Client: ${moveInfo.newClientName}` : ''}
        {moveInfo.clientScope ? ` · Scope: ${moveInfo.clientScope}` : ''}
        {moveInfo.arrivalDate ? ` · Arrival: ${moveInfo.arrivalDate}` : ''}
        {moveInfo.date ? ` · ${moveInfo.date}` : ''}
        {moveInfo.remarks ? ` · ${moveInfo.remarks}` : ''}
      </p>
      {isCtc && (
        <p className={styles.sectionHint}>
          Sending this back to Stage 2 will also re-fetch its Stage 8 transport data from FMS (matched against
          {' '}{moveInfo.newClientName || 'the new client'}) and pre-fill Transportation with it, if it's available yet.
        </p>
      )}
      {error && <div className={styles.error}>{error}</div>}
      <div className={styles.savedActions}>
        <Button type="button" variant="secondary" loading={busy} onClick={handleSendBack}>
          {busy ? 'Sending back…' : 'Send Back'}
        </Button>
      </div>
    </div>
  );
}

function SourceCard({ title, rows, empty, show, unread }) {
  /* `show` decides whether the section exists at all; `rows` only decides
     what it says. Keying visibility off the data meant an unexpected shape —
     a cached object without its fields — made the whole section disappear
     with no indication anything was wrong. */
  if (!show) return null;
  const has = Array.isArray(rows) && rows.length > 0;
  return (
    <>
      <h3 className={styles.sectionTitle}>{title}</h3>
      {has
        ? (
          <div className={styles.baseGrid}>
            {rows.map(([label, value]) => (
              <div key={label} className={styles.baseItem}>
                <span className={styles.baseLabel}>{label}</span>
                {/* renderCellValue turns a URL into a clickable 📎 — the
                    Delivery Order arrives here as its link, not "View DO". */}
                <span className={styles.baseValue}>{renderCellValue(value)}</span>
              </div>
            ))}
          </div>
        )
        : (
          <p className={styles.sectionHint}>
            {unread
              ? 'Could not read this sheet — Google Sheets read quota exhausted. Retry shortly.'
              : empty}
          </p>
        )}
    </>
  );
}

function BillingTable({ billing, clientName }) {
  const money = (v) => {
    const n = Number(String(v ?? '').replace(/,/g, '').trim());
    return Number.isFinite(n) && String(v ?? '').trim() !== '' ? n.toLocaleString('en-IN') : '—';
  };
  return (
    <>
      <h3 className={styles.sectionTitle}>Billing (from Billing Sales)</h3>
      <p className={styles.sectionHint}>
        {billing.count} invoice{billing.count === 1 ? '' : 's'} for this container · Total {money(billing.totalBilling)}
      </p>
      <table className={styles.inspTable}>
        <thead>
          <tr>
            <th scope="col">#</th>
            <th scope="col">Container No</th>
            <th scope="col">Client Name</th>
            <th scope="col">Invoice No</th>
            <th scope="col">Attachment</th>
            <th scope="col">Amount</th>
          </tr>
        </thead>
        <tbody>
          {billing.records.map((r, i) => (
            <tr key={`${r.invoiceNo}-${i}`}>
              <td className={styles.inspNum}>{i + 1}</td>
              <td className={styles.inspPoint}>{r.container || billing.container || '—'}</td>
              <td>{clientName || billing.clientName || r.clientName || '—'}</td>
              <td>{r.invoiceNo || '—'}</td>
              <td>
                {/^https?:\/\//i.test(r.attachment)
                  ? <a href={r.attachment} target="_blank" rel="noreferrer">Open</a>
                  : '—'}
              </td>
              <td>{money(r.amount)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

function ChecklistTable({ title, columnLabel, rows, footer = [], values, pendingFiles, disabled, onChange, onFile }) {
  /* Estimate/Photo/Remarks were a second row that opened up underneath a
     damaged point — one line per point became two, and the whole table
     re-flowed every time a dropdown changed. Same fix as the read-only
     report view (offLease/LookupResult.jsx's own ChecklistTable): once ANY
     point needs them, they become three more COLUMNS every row already has
     (dash for a sound point), so a damaged point is still exactly one row,
     not a row plus an expanding panel below it. */
  const anyDamage = rows.some((row) => isFaultStatus(String(values[row.status.key] || '')));

  return (
    <>
      <h3 className={styles.sectionTitle}>{title}</h3>
      <p className={styles.sectionHint}>
        Mark each point&apos;s condition. Anything other than Good, OK or Not Required asks for that point&apos;s estimate value, photo and remarks.
      </p>

      <table className={styles.inspTable}>
        <thead>
          <tr>
            <th scope="col">{columnLabel}</th>
            <th scope="col">Good / Damage</th>
            {anyDamage && DAMAGE_ROLES.map(([role, shortLabel]) => <th key={role} scope="col">{shortLabel}</th>)}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const statusField = row.status;
            const selected = String(values[statusField.key] || '');
            /* Any fault wording asks for the extra columns — Rusty, Leak,
               Short, Noisy, Faulty, Cut, Missing, Safety Pin Cut — not just
               "Damage". Must use the same predicate the fields' showIf uses,
               or a point could ask for values it never actually shows a
               place to enter. */
            const damaged = isFaultStatus(selected);

            return (
              // id: Inspection3DView's marker click scrolls here (jsx on
              // row.status.key, unique across both the inspection and
              // machine tables — no column-number overlap between them).
              <tr key={row.n} id={`insp3d-row-${statusField.key}`}>
                <td className={styles.inspPoint}>
                  <span className={styles.inspNum}>{row.n}.</span>{row.item}
                </td>
                <td>
                  {/* A dropdown rather than a row of radios: points carry up
                      to four options, which wrapped onto a second line and
                      made the rows ragged. The control keeps the colour
                      signal — red for a fault, green for sound. */}
                  <select
                    className={`${styles.statusSelect} ${statusTone(selected, styles)}`}
                    value={selected}
                    onChange={(e) => onChange(statusField.key, e.target.value)}
                    disabled={disabled}
                    aria-label={`${row.item} condition`}
                  >
                    <option value="">Select…</option>
                    {statusField.options.map((opt) => <option key={opt} value={opt}>{opt}</option>)}
                  </select>
                </td>
                {anyDamage && DAMAGE_ROLES.map(([role]) => {
                  const f = row[role];
                  if (!damaged || !f) return <td key={role} className={styles.inspDamageDash}>—</td>;
                  return (
                    <td key={role} className={styles.inspDamageCol}>
                      <Field
                        field={{ ...f, label: '' }}
                        value={values[f.key]}
                        pendingFile={pendingFiles[f.key]}
                        onChange={(v) => onChange(f.key, v)}
                        onFile={(payload) => onFile(f.key, payload)}
                        disabled={disabled}
                      />
                    </td>
                  );
                })}
              </tr>
            );
          })}
        </tbody>
      </table>

      {footer.length > 0 && (
        <div className={styles.checklistFooter}>
          {footer.map((f) => (
            <Field
              key={f.key}
              field={f}
              value={f.type === 'computed' ? f.compute(values) : values[f.key]}
              onChange={(v) => onChange(f.key, v)}
              disabled={disabled}
            />
          ))}
        </div>
      )}
    </>
  );
}

/**
 * Site Cabin fittings inventory — expected quantity against the quantity
 * actually found. Expected comes from the cabin spec for this container's
 * size; a size with no spec yet shows "—" rather than a wrong number.
 * A shortfall is highlighted so it is obvious at a glance.
 */
function CabinTable({ rows, size, values, pendingFiles, disabled, onChange, onFile }) {
  const sizeKey = normaliseSize(size);
  /* Same "columns, not an expanding row" fix as ChecklistTable's own
     anyDamage — explicit follow-up 2026-11-16 ("this not same for this ad
     example"): Photo/Remark were a highlighted row that opened underneath a
     shortfall item, which didn't match the Inspection Checklist's own
     look (a plain dropdown + always-one-row-per-point layout). Now Photo/
     Remark become two more columns every row already has (dash when not
     needed) the moment ANY item needs them, same as that table. */
  const anyDamage = rows.some((row) => row.status && isFaultStatus(String(values[row.status.key] || '')));
  return (
    <>
      <h3 className={styles.sectionTitle}>Site Cabin Fittings</h3>
      <p className={styles.sectionHint}>
        Expected quantities for {sizeKey || 'this size'}. Enter how many are actually present —
        falling short of the expected count opens a Condition dropdown for that item.
      </p>

      <table className={styles.inspTable}>
        <thead>
          <tr>
            <th scope="col">Sr. No.</th>
            <th scope="col">Items</th>
            <th scope="col">Qty</th>
            <th scope="col">Available</th>
            <th scope="col">Condition</th>
            {anyDamage && <th scope="col">Photo</th>}
            {anyDamage && <th scope="col">Remarks</th>}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const availField = row.available;
            const expected = cabinExpectedQty({ qty: row.qty }, size);
            // sanitizeCabinAvailable strips the legacy "Marked" sync flag
            // still sitting in Bulkhead's own Available cell on ~176 live
            // rows (see its own doc comment in stageFields.js) — without
            // this, that row's shortfall/Condition dropdown silently never
            // triggered, confirmed live on Site Cabin 52/OF0098.
            const raw = sanitizeCabinAvailable(values[availField.key]);
            const available = raw;
            // Only flag a shortfall when both sides are actually numeric —
            // a column may hold stray text left behind by a sheet edit.
            const short = expected !== '' && available !== '' &&
              Number.isFinite(Number(available)) && Number(available) < Number(expected);
            const selected = row.status ? String(values[row.status.key] || '') : '';
            const damaged = !!row.status && isFaultStatus(selected);
            return (
              <tr key={row.n}>
                <td className={styles.inspNum}>{row.n}</td>
                <td className={styles.inspPoint}>{row.item}</td>
                <td>{expected === '' ? '—' : expected}</td>
                <td>
                  <input
                    type="number"
                    min="0"
                    step="1"
                    className={`${styles.cabinQty} ${short ? styles.cabinShort : ''}`}
                    value={raw ?? ''}
                    onChange={(e) => onChange(availField.key, e.target.value)}
                    onWheel={(e) => e.target.blur()}
                    disabled={disabled}
                    aria-label={`${row.item} available`}
                  />
                </td>
                <td>
                  {row.status ? (
                    <select
                      className={`${styles.statusSelect} ${statusTone(selected, styles)}`}
                      value={selected}
                      onChange={(e) => onChange(row.status.key, e.target.value)}
                      disabled={disabled}
                      aria-label={`${row.item} condition`}
                    >
                      <option value="">Select…</option>
                      {row.status.options.map((opt) => <option key={opt} value={opt}>{opt}</option>)}
                    </select>
                  ) : <span className={styles.inspDamageDash}>—</span>}
                </td>
                {anyDamage && ['photo', 'remark'].map((role) => {
                  const f = row[role];
                  if (!damaged || !f) return <td key={role} className={styles.inspDamageDash}>—</td>;
                  return (
                    <td key={role} className={styles.inspDamageCol}>
                      <Field
                        field={{ ...f, label: '' }}
                        value={values[f.key]}
                        pendingFile={pendingFiles[f.key]}
                        onChange={(v) => onChange(f.key, v)}
                        onFile={(payload) => onFile(f.key, payload)}
                        disabled={disabled}
                      />
                    </td>
                  );
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
    </>
  );
}

/**
 * Remarks scoped to ONE stage — a separate thread from the dashboard's own
 * record-wide commentary (OrderBookView's RemarkCell), tagged with this
 * stageNumber (offleaseRemarks.service.js's `stage` column, added 2026-09-02).
 * Modeled on that same component's composer (RichTextEditor + Cancel/Save)
 * but shown in full rather than behind a hover rail — a modal has the room a
 * dashboard cell does not.
 */
function StageRemarks({ containerNo, leaseId, stageNumber }) {
  const [thread, setThread] = useState(null);
  const [threadBusy, setThreadBusy] = useState(false);
  const [threadError, setThreadError] = useState('');
  const [open, setOpen] = useState(false);
  const [html, setHtml] = useState('');
  const [editingId, setEditingId] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    setThread(null);
    setThreadBusy(true);
    setThreadError('');
    fetchRemarkThread(containerNo, leaseId, stageNumber)
      .then((r) => { if (!cancelled) setThread(r); })
      .catch((e) => { if (!cancelled) setThreadError(apiErrorMessage(e)); })
      .finally(() => { if (!cancelled) setThreadBusy(false); });
    return () => { cancelled = true; };
  }, [containerNo, leaseId, stageNumber]);

  const beginEdit = (r) => {
    setEditingId(r.id);
    setHtml(r.html);
    setError('');
    setOpen(true);
  };

  const save = async () => {
    setError('');
    setBusy(true);
    try {
      const saved = editingId
        ? await editRemark(containerNo, editingId, html)
        : await postRemark(containerNo, leaseId, html, stageNumber);
      setOpen(false);
      setEditingId(null);
      setHtml('');
      setThread((t) => {
        const list = t || [];
        return editingId
          ? list.map((r) => (r.id === editingId ? { ...r, html: saved?.html ?? html } : r))
          : [{ ...saved, id: saved?.id }, ...list];
      });
    } catch (e) {
      setError(apiErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (r) => {
    setThreadError('');
    setBusy(true);
    try {
      await removeRemark(containerNo, r.id);
      setThread((t) => (t || []).filter((x) => x.id !== r.id));
    } catch (e) {
      setThreadError(apiErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.stageRemarks}>
      <div className={styles.stageRemarksHead}>
        <span className={styles.sectionTitle}>Remarks for this stage</span>
        {!open && (
          <button
            type="button"
            className={styles.stageRemarksAdd}
            onClick={() => { setEditingId(null); setHtml(''); setError(''); setOpen(true); }}
          >
            <Icon name="edit" className={styles.stageRemarksAddIcon} />
            Add a remark
          </button>
        )}
      </div>

      {threadBusy && !thread && <p className={styles.stageRemarksMeta}>Loading…</p>}
      {threadError && <p className={styles.error}>{threadError}</p>}
      {thread && !thread.length && !open && <p className={styles.stageRemarksEmpty}>No remarks on this stage yet.</p>}

      {thread?.map((r) => (
        <div className={styles.stageRemarkItem} key={r.id}>
          <div className={styles.stageRemarkBody} dangerouslySetInnerHTML={{ __html: r.html }} />
          <div className={styles.stageRemarkFoot}>
            <span className={styles.stageRemarksMeta}>
              {[formatActionTimestamp(r.timestamp), r.enteredBy].filter(Boolean).join(' · ')}
              {r.editedOn && ' · edited'}
            </span>
            <button type="button" className={styles.stageRemarkAction} onClick={() => beginEdit(r)}>Edit</button>
            <button
              type="button"
              className={`${styles.stageRemarkAction} ${styles.stageRemarkDanger}`}
              onClick={() => remove(r)}
              disabled={busy}
            >
              Delete
            </button>
          </div>
        </div>
      ))}

      {open && (
        <div className={styles.stageRemarksEditor}>
          <RichTextEditor
            value={html}
            onChange={setHtml}
            placeholder={editingId ? 'Edit this remark…' : 'Add a remark…'}
            disabled={busy}
            autoFocus
          />
          {error && <p className={styles.error}>{error}</p>}
          <div className={styles.stageRemarksActions}>
            <Button
              size="sm" variant="secondary" disabled={busy}
              onClick={() => { setOpen(false); setEditingId(null); setHtml(''); setError(''); }}
            >
              Cancel
            </Button>
            <Button size="sm" variant="primary" loading={busy} onClick={save}>
              {editingId ? 'Update' : 'Save'}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

export function Field({ field, value, pendingFile, onChange, onFile, disabled }) {
  const { label, type, options = [], required } = field;
  const pendingFileName = pendingFile?.fileName;

  if (type === 'text') {
    return (
      <Labeled label={label} required={required}>
        <input type="text" value={value || ''} onChange={(e) => onChange(e.target.value)} disabled={disabled} />
      </Labeled>
    );
  }
  if (type === 'textarea') {
    return (
      <Labeled label={label} required={required} full>
        <textarea rows={3} value={value || ''} onChange={(e) => onChange(e.target.value)} disabled={disabled} />
      </Labeled>
    );
  }
  if (type === 'number') {
    return (
      <Labeled label={label} required={required}>
        {/* onWheel blur — explicit request 2026-10-29 ("not scolling amout
            increse and descre"): a focused number input's native behavior
            changes its value when the mouse wheel scrolls over it, which
            reads as the page silently scrolling the number up/down instead
            of the page itself — blurring on wheel hands scrolling back to
            the page immediately, the same fix used site-wide for this exact
            browser quirk. Affects every number field here (SD Amount,
            Return Transportation PO Amount, etc.), not just one. */}
        <input
          type="number"
          step="any"
          value={value || ''}
          onChange={(e) => onChange(e.target.value)}
          onWheel={(e) => e.target.blur()}
          disabled={disabled}
        />
      </Labeled>
    );
  }
  /* Derived and written by the server (technician cost = hours x rate) — shown
     so the inspector sees the figure, never editable and never submitted. */
  if (type === 'computed') {
    return (
      <Labeled label={label}>
        <output className={styles.computed}>{value === '' || value == null ? '—' : value}</output>
      </Labeled>
    );
  }
  if (type === 'date') {
    return (
      <Labeled label={label} required={required}>
        <input type="date" value={value || ''} onChange={(e) => onChange(e.target.value)} disabled={disabled} />
      </Labeled>
    );
  }
  if (type === 'datetime') {
    return (
      <Labeled label={label} required={required}>
        <input type="datetime-local" value={value || ''} onChange={(e) => onChange(e.target.value)} disabled={disabled} />
      </Labeled>
    );
  }
  if (type === 'select') {
    // Plain strings (every existing field) use the same text as value and
    // label; {value, label} lets a field show a friendlier label (e.g. "Stage
    // 3 – Gate In") than what's actually submitted (e.g. "3").
    const opts = options.map((o) => (typeof o === 'object' && o !== null ? o : { value: o, label: o }));
    return (
      <Labeled label={label} required={required}>
        <select value={value || ''} onChange={(e) => onChange(e.target.value)} disabled={disabled}>
          <option value="">Select…</option>
          {opts.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
      </Labeled>
    );
  }
  if (type === 'selectOther') {
    return (
      <Labeled label={label} required={required}>
        <SelectOtherInput options={options} value={value} onChange={onChange} disabled={disabled} />
      </Labeled>
    );
  }
  if (type === 'radio') {
    return (
      <Labeled label={label} required={required}>
        <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap' }}>
          {options.map((o) => (
            <label key={o} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 13, fontWeight: 500 }}>
              <input
                type="radio"
                name={field.key}
                value={o}
                checked={value === o}
                onChange={() => onChange(o)}
                disabled={disabled}
              />
              {o}
            </label>
          ))}
        </div>
      </Labeled>
    );
  }
  if (type === 'file') {
    return (
      <Labeled label={label} required={required}>
        <FileFieldInput value={value} pendingFileName={pendingFileName} onFile={onFile} disabled={disabled} />
      </Labeled>
    );
  }
  if (type === 'image') {
    return (
      <Labeled label={label} required={required}>
        <ImageFieldInput value={value} pendingFile={pendingFile} onFile={onFile} disabled={disabled} />
      </Labeled>
    );
  }
  if (type === 'imagesToPdf') {
    return (
      <Labeled label={label} required={required}>
        <ImagesToPdfFieldInput value={value} pendingFileName={pendingFileName} onFile={onFile} disabled={disabled} />
      </Labeled>
    );
  }
  return null;
}

function FileFieldInput({ value, pendingFileName, onFile, disabled }) {
  const [busy, setBusy] = useState(false);

  const handleChange = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setBusy(true);
    try {
      const base64Data = await readFileAsBase64(file);
      onFile({ base64Data, mimeType: file.type || 'application/octet-stream', fileName: file.name });
    } finally {
      setBusy(false);
      e.target.value = '';
    }
  };

  const [dragging, setDragging] = useState(false);

  const take = async (file) => {
    if (!file) return;
    setBusy(true);
    try {
      const base64Data = await readFileAsBase64(file);
      onFile({ base64Data, mimeType: file.type || 'application/octet-stream', fileName: file.name });
    } finally { setBusy(false); }
  };

  const uploaded = value && /^https?:\/\//.test(value);
  const state = busy ? 'busy' : pendingFileName ? 'pending' : uploaded ? 'done' : 'empty';

  /* A dashed drop target that fills in once a file is attached, rather than a
     text link. The three states are visually distinct because "not uploaded",
     "chosen but not saved yet" and "already on the record" are three different
     situations, and a single blue link said nothing about which one you were
     looking at. */
  return (
    <label
      className={`${styles.drop} ${styles[`drop_${state}`]} ${dragging ? styles.dropOver : ''}`}
      onDragOver={(e) => { if (!disabled) { e.preventDefault(); setDragging(true); } }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => { if (disabled) return; e.preventDefault(); setDragging(false); take(e.dataTransfer.files?.[0]); }}
    >
      <Icon name={state === 'done' ? 'check' : 'upload'} className={styles.dropIcon} />

      <span className={styles.dropText}>
        {state === 'busy' && 'Reading…'}
        {state === 'pending' && (
          <>
            <span className={styles.dropName}>{pendingFileName}</span>
            <span className={styles.dropHint}>Uploads when you save</span>
          </>
        )}
        {state === 'done' && (
          <>
            <span className={styles.dropName}>File attached</span>
            <span className={styles.dropHint}>Click to replace</span>
          </>
        )}
        {state === 'empty' && (
          <>
            <span className={styles.dropName}>Upload</span>
            <span className={styles.dropHint}>or drop a file</span>
          </>
        )}
      </span>

      {/* Opening the stored file must NOT also open the file picker. */}
      {uploaded && (
        <a
          href={value}
          target="_blank"
          rel="noreferrer"
          className={styles.dropView}
          onClick={(e) => e.stopPropagation()}
        >
          View
        </a>
      )}

      {!disabled && <input type="file" onChange={handleChange} disabled={busy} hidden />}
    </label>
  );
}

/**
 * Same drop-zone as FileFieldInput, PLUS an inline thumbnail — for the
 * inspection/machine-check/cabin checklist's own damage photo fields only
 * (stageFields.js's `type: 'image'`, not the generic `'file'` every other
 * upload still uses). Explicit request 2026-11-17 ("damage raha tho image
 * woh hai na mujhe mere iske niche dikhne chahiye hai" — a damaged point's
 * photo should show right there, not just a "View" link one click away).
 *
 * Pending (just chosen, not yet saved) previews straight from the base64
 * payload already held in `pendingFiles` state — accept converts it to that
 * exact data URI before onFile is even called, so no extra read/object-URL
 * bookkeeping is needed here. Saved (value is the real uploaded URL) renders
 * that URL directly.
 */
function ImageFieldInput({ value, pendingFile, onFile, disabled }) {
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);

  const take = async (file) => {
    if (!file) return;
    setBusy(true);
    try {
      const base64Data = await readFileAsBase64(file);
      onFile({ base64Data, mimeType: file.type || 'application/octet-stream', fileName: file.name });
    } finally { setBusy(false); }
  };
  const handleChange = async (e) => { await take(e.target.files?.[0]); e.target.value = ''; };

  const uploaded = value && /^https?:\/\//.test(value);
  const pendingSrc = pendingFile ? `data:${pendingFile.mimeType || 'application/octet-stream'};base64,${pendingFile.base64Data}` : '';
  const previewSrc = pendingSrc || (uploaded ? value : '');
  const state = busy ? 'busy' : pendingFile ? 'pending' : uploaded ? 'done' : 'empty';

  return (
    <div className={styles.imageField}>
      <label
        className={`${styles.drop} ${styles[`drop_${state}`]} ${dragging ? styles.dropOver : ''}`}
        onDragOver={(e) => { if (!disabled) { e.preventDefault(); setDragging(true); } }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => { if (disabled) return; e.preventDefault(); setDragging(false); take(e.dataTransfer.files?.[0]); }}
      >
        <Icon name={state === 'done' ? 'check' : 'upload'} className={styles.dropIcon} />
        <span className={styles.dropText}>
          {state === 'busy' && 'Reading…'}
          {state === 'pending' && (<><span className={styles.dropName}>{pendingFile.fileName}</span><span className={styles.dropHint}>Uploads when you save</span></>)}
          {state === 'done' && (<><span className={styles.dropName}>Photo attached</span><span className={styles.dropHint}>Click to replace</span></>)}
          {state === 'empty' && (<><span className={styles.dropName}>Upload</span><span className={styles.dropHint}>or drop a photo</span></>)}
        </span>
        {!disabled && <input type="file" accept="image/*" onChange={handleChange} disabled={busy} hidden />}
      </label>
      {/* The point of this component: the photo itself, right here, not just
          a link to click through to. Clicking it still opens the full-size
          original in a new tab. */}
      {previewSrc && (
        <a href={previewSrc} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>
          <img src={previewSrc} alt="Damage photo" className={styles.imagePreview} />
        </a>
      )}
    </div>
  );
}

/**
 * Stage 1's "Container Photos" field — explicit request 2026-09-23: pick
 * several photos at once, combined into ONE PDF client-side (jsPDF, same
 * library the Off-Lease container-report/lookup exports already use — see
 * pdfLayout.js), so Stage 1A only ever has one file to open instead of
 * juggling N separate uploads. The merged PDF is then just a normal 'file'
 * value from here on: it goes through the exact same deferred-upload path
 * as FileFieldInput (onFile here hands off a base64 payload; the actual
 * Drive upload happens at Save Stage, in the modal's own submit handler).
 * Each photo is scaled to fit one A4 page, preserving its own aspect ratio.
 */
function ImagesToPdfFieldInput({ value, pendingFileName, onFile, disabled }) {
  const [busy, setBusy] = useState(false);

  const handleChange = async (e) => {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;
    setBusy(true);
    try {
      const doc = new jsPDF({ unit: 'mm', format: 'a4' });
      const pageW = doc.internal.pageSize.getWidth();
      const pageH = doc.internal.pageSize.getHeight();
      const margin = 10;
      const maxW = pageW - margin * 2;
      const maxH = pageH - margin * 2;

      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        const dataUrl = await readFileAsDataUrl(file);
        const { width, height } = await loadImageDimensions(dataUrl);
        const scale = Math.min(maxW / width, maxH / height, 1);
        const w = width * scale;
        const h = height * scale;
        const x = margin + (maxW - w) / 2;
        const y = margin + (maxH - h) / 2;
        if (i > 0) doc.addPage();
        // jsPDF only reads pixel data for PNG/JPEG — everything else (HEIC,
        // WEBP, ...) is passed through as JPEG, which is wrong for a format
        // it can't decode but is at least consistent with what browsers
        // already re-encode most phone camera uploads as by this point.
        const format = /png/i.test(file.type) ? 'PNG' : 'JPEG';
        doc.addImage(dataUrl, format, x, y, w, h);
      }

      const base64Data = doc.output('datauristring').split(',')[1] || '';
      const fileName = `Container Photos - ${files.length} photo${files.length === 1 ? '' : 's'}.pdf`;
      onFile({ base64Data, mimeType: 'application/pdf', fileName });
    } finally {
      setBusy(false);
      e.target.value = '';
    }
  };

  const uploaded = value && /^https?:\/\//.test(value);
  const state = busy ? 'busy' : pendingFileName ? 'pending' : uploaded ? 'done' : 'empty';

  return (
    <label className={`${styles.drop} ${styles[`drop_${state}`]}`}>
      <Icon name={state === 'done' ? 'check' : 'upload'} className={styles.dropIcon} />

      <span className={styles.dropText}>
        {state === 'busy' && 'Combining photos into a PDF…'}
        {state === 'pending' && (
          <>
            <span className={styles.dropName}>{pendingFileName}</span>
            <span className={styles.dropHint}>Uploads when you save</span>
          </>
        )}
        {state === 'done' && (
          <>
            <span className={styles.dropName}>PDF attached</span>
            <span className={styles.dropHint}>Click to replace</span>
          </>
        )}
        {state === 'empty' && (
          <>
            <span className={styles.dropName}>Select photos</span>
            <span className={styles.dropHint}>multiple allowed — combined into one PDF</span>
          </>
        )}
      </span>

      {uploaded && (
        <a
          href={value}
          target="_blank"
          rel="noreferrer"
          className={styles.dropView}
          onClick={(e) => e.stopPropagation()}
        >
          View
        </a>
      )}

      {!disabled && <input type="file" accept="image/*" multiple onChange={handleChange} disabled={busy} hidden />}
    </label>
  );
}

/** Full data: URL (unlike readFileAsBase64 below, which strips the prefix
 *  for the upload payload) — jsPDF's addImage needs the data: URI itself. */
function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

/** Natural pixel size of an image, from its data URL — needed to scale each
 *  photo onto its PDF page without distorting it. */
function loadImageDimensions(dataUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
    img.onerror = reject;
    img.src = dataUrl;
  });
}

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

/** Select-with-free-text-Other, used by Stage 6's Size/Container Type/Quantity fields. */
function SelectOtherInput({ options, value, onChange, disabled }) {
  const [otherMode, setOtherMode] = useState(() => !!value && !options.includes(value));

  useEffect(() => {
    if (value && !options.includes(value)) setOtherMode(true);
  }, [value, options]);

  const handleSelect = (e) => {
    const v = e.target.value;
    if (v === 'Other') {
      setOtherMode(true);
      onChange('');
    } else {
      setOtherMode(false);
      onChange(v);
    }
  };

  return (
    <>
      <select value={otherMode ? 'Other' : (value || '')} onChange={handleSelect} disabled={disabled}>
        <option value="">Select…</option>
        {options.map((o) => <option key={o} value={o}>{o}</option>)}
        <option value="Other">Other</option>
      </select>
      {otherMode && (
        <input
          type="text"
          placeholder="Specify…"
          style={{ marginTop: 6 }}
          value={value || ''}
          onChange={(e) => onChange(e.target.value)}
          disabled={disabled}
        />
      )}
    </>
  );
}

function Labeled({ label, required, full, children }) {
  return (
    <label className={`${styles.field} ${full ? styles.full : ''}`}>
      {/* Empty label (ChecklistTable's per-column cells, where the column
          header already names the field) renders no span at all, rather
          than an empty one still claiming its own line of vertical space. */}
      {label && <span className={styles.label}>{label}{required && <span className={styles.req}> *</span>}</span>}
      {children}
    </label>
  );
}
