import { useEffect, useMemo, useState } from 'react';
import { Modal, Button } from '../../components/ui/index.js';
import { STAGE_FIELDS } from './stageFields.js';
import { fetchStageDetail } from '../../services/stage.service.js';
import { uploadStageFile } from '../../services/upload.service.js';
import { apiErrorMessage } from '../../shared/auth/index.js';
import {
  Field, CollapsibleSection, CostReferencePanel, TransportInvoiceNote,
  InspectionReferenceTable, Stage1DataNote, ProofStatus
} from './StageDetailModal.jsx';
import styles from './StageDetailModal.module.css';

const FIELDS = STAGE_FIELDS[5] || [];
const emptyValues = () => Object.fromEntries(FIELDS.map((f) => [f.key, '']));

/**
 * Fill Stage 5 (Final Billing) once, submit it to every selected container's
 * own row — explicit request 2026-11-14 ("multiple selct the form and fil
 * one form only multiple"). Each container keeps its own Stage 1-4 reference
 * data (fetched per-container, since a shared form must not imply they share
 * those figures) in its own collapsible section, same reference panels the
 * single-record Stage 5 modal shows.
 */
export function BulkStage5Modal({ open, items, submitting, error, onClose, onSubmit }) {
  const [values, setValues] = useState(emptyValues);
  const [refData, setRefData] = useState({}); // containerNo -> detail | 'error' | undefined (loading)
  const [localError, setLocalError] = useState(''); // required-field check, see handleSubmit
  /* Per file field: { name, busy, url, queued, error } — explicit request
     2026-12-09 ("don't want to upload on save. it should upload as soon as
     i upload there"). Files now go to Drive the moment they are picked,
     exactly like the Move-To-Stage proof field, instead of sitting as a
     "Uploads when you save" placeholder until submit. */
  const [fileState, setFileState] = useState({});

  useEffect(() => {
    if (!open) return;
    setValues(emptyValues());
    setRefData({});
    setLocalError('');
    setFileState({});
    let cancelled = false;
    (async () => {
      for (const it of items) {
        if (cancelled) return;
        try {
          const detail = await fetchStageDetail(it.containerNo, 5, it.rowNum);
          if (!cancelled) setRefData((prev) => ({ ...prev, [it.containerNo]: detail }));
        } catch (e) {
          if (!cancelled) setRefData((prev) => ({ ...prev, [it.containerNo]: 'error' }));
        }
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  /* Every selected container's sheet row. One upload is attached to all of
     them (upload.controller.js's resolveAttachTo turns `rowNums` into one
     target per row), so if Drive is busy the retry worker still knows where
     the link belongs — the exact gap that lost DSV.pdf/DSV.xlsx on
     2026-12-09.

     ABOVE the `if (!open)` early return on purpose: a hook called after it
     would run on some renders and not others, which breaks the Rules of
     Hooks the moment this modal is opened a second time. */
  const rowNums = useMemo(() => items.map((it) => it.rowNum).filter(Boolean), [items]);

  if (!open) return null;

  const setField = (key, v) => setValues((prev) => ({ ...prev, [key]: v }));

  const handleFilePick = async (key, payload) => {
    if (!payload) {                       // cleared
      setField(key, '');
      setFileState((p) => ({ ...p, [key]: undefined }));
      return;
    }
    setField(key, '');
    setFileState((p) => ({ ...p, [key]: { name: payload.fileName || '', busy: true, url: '', queued: false, error: '' } }));
    try {
      const url = await uploadStageFile(payload, { attach: 'offleaseStage', field: key, rowNums });
      if (url) {
        setField(key, url);
        setFileState((p) => ({ ...p, [key]: { ...p[key], busy: false, url } }));
      } else {
        // Drive quota — the file is queued server-side against every row
        // above, so it attaches itself. Nothing more for this form to do.
        setFileState((p) => ({ ...p, [key]: { ...p[key], busy: false, queued: true } }));
      }
    } catch (e) {
      setFileState((p) => ({ ...p, [key]: { ...p[key], busy: false, error: apiErrorMessage(e) } }));
    }
  };

  const anyUploading = Object.values(fileState).some((s) => s?.busy);

  const handleSubmit = (e) => {
    e.preventDefault();
    setLocalError('');

    /* BUG FOUND AND FIXED 2026-12-09 (live report: a 2-container bulk
       submission saved with "Transport cost is billed" and "Adjust Security
       Deposit if applicable" both BLANK on each row, even though both are
       marked required). This modal submitted whatever was typed without ever
       checking `required` — the single-record StageDetailModal has always
       run exactly this loop before submitting, so a field that could not be
       skipped on one record could be skipped on fifty at once. Same shape as
       that one, including the file case (a pending upload counts as filled)
       and `requiredIf`, so the two paths cannot drift. */
    if (anyUploading) { setLocalError('Wait for the file to finish uploading.'); return; }
    const failed = Object.entries(fileState).find(([, s]) => s?.error);
    if (failed) { setLocalError(`File did not upload: ${failed[1].error}`); return; }

    for (const f of FIELDS) {
      if (f.showIf && !f.showIf(values)) continue;
      const required = f.requiredIf ? f.requiredIf(values) : f.required;
      if (!required) continue;
      const st = fileState[f.key];
      // A queued file counts as supplied — it IS uploading, and the worker
      // will attach it; blocking here would force a pointless re-pick.
      const hasValue = (f.type === 'file' || f.type === 'image' || f.type === 'imagesToPdf')
        ? (values[f.key] || st?.url || st?.queued)
        : String(values[f.key] ?? '').trim();
      if (!hasValue) {
        setLocalError(`"${f.label}" is required`);
        return;
      }
    }

    /* Drop file keys whose upload is still queued. Sending them as '' would
       write a blank cell, and if the retry worker had already attached the
       real link that blank would WIPE it — the save must simply not mention
       those columns and let the worker own them. */
    const outValues = { ...values };
    const queuedFiles = [];
    for (const [key, st] of Object.entries(fileState)) {
      if (!st?.queued) continue;
      delete outValues[key];
      queuedFiles.push(st.name || key);
    }

    // Files are already uploaded by now, so there is nothing left to defer.
    onSubmit({ values: outValues, pendingFiles: {}, queuedFiles });
  };

  return (
    <Modal open onClose={onClose} title={`Final Billing — ${items.length} containers`} width="760px">
      <form onSubmit={handleSubmit}>
        <div className={styles.fmsWrap} style={{ marginBottom: 16 }}>
          <p className={styles.sectionHint}>Containers in this submission</p>
          <ul>
            {items.map((it) => (
              <li key={it.containerNo}>
                {it.containerNo}
                {/* Batch code from an EARLIER bulk submission, if this
                    container already belongs to one. The code for THIS
                    submission is minted after it goes through, so it cannot
                    be shown here yet. */}
                {(it.billingMultiple || '').trim() && (
                  <span className={styles.billingMultiple}> · {it.billingMultiple.trim()}</span>
                )}
              </li>
            ))}
          </ul>
        </div>

        <div className={styles.fieldGrid}>
          {FIELDS.map((f) => {
            const st = fileState[f.key];
            const isFile = f.type === 'file' || f.type === 'image';
            return (
              <div key={f.key} className={isFile ? styles.fileFieldCell : undefined}>
                <Field
                  field={f}
                  value={values[f.key]}
                  /* No pendingFile: the upload starts on pick, so there is
                     never a "waiting for save" state to show. */
                  pendingFile={null}
                  onChange={(v) => setField(f.key, v)}
                  onFile={(payload) => handleFilePick(f.key, payload)}
                  disabled={submitting || st?.busy}
                />
                {isFile && st && (
                  <ProofStatus busy={st.busy} url={st.url} queued={st.queued} error={st.error} />
                )}
              </div>
            );
          })}
        </div>

        {items.map((it) => {
          const data = refData[it.containerNo];
          return (
            <CollapsibleSection key={it.containerNo} title={`Reference Data (Stage 1-4) — ${it.containerNo}`}>
              {!data ? (
                <p className={styles.sectionHint}>Loading…</p>
              ) : data === 'error' ? (
                <p className={styles.sectionHint}>Could not load this container's reference data.</p>
              ) : (
                <>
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
                </>
              )}
            </CollapsibleSection>
          );
        })}

        {(localError || error) && <p className={styles.error}>{localError || error}</p>}

        <div className={styles.actions}>
          <Button type="button" variant="secondary" onClick={onClose} disabled={submitting}>Cancel</Button>
          <Button type="submit" variant="primary" loading={submitting} disabled={submitting || anyUploading}>
            {submitting ? 'Submitting…' : anyUploading ? 'Uploading file…' : `Submit for ${items.length} containers`}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
