import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, LoadingState } from '../../components/ui/index.js';
import { apiErrorMessage } from '../../shared/auth/index.js';
import { fetchGateOutPhotos, fetchGateOutFileBlob } from '../../services/stage.service.js';
import styles from './GateOutPhotos.module.css';

/**
 * GATE-OUT PHOTOS — Stage 1 (Off-Lease Intimation) and Stage 1A (Intimation
 * Approval) only.
 *
 * Explicit request 2026-12-07 ("pls add the only show gate out photo pdf
 * fetch ... all photo show gate out, stage 1 and stage 1A form mai dikhega
 * bas"), with the depot form's own response row for CRIU4025261 attached as
 * the reference: Status "Outward (Gate-Out)", 26-02-2026, ASTEC LIFESCINCE
 * LTD, MAHAD.
 *
 * "Gate-Out" is the movement where the box physically LEFT the depot on
 * lease — the deployment, which happens before the off-lease cycle starts.
 * Its photos are the condition the container went out in, which is the
 * baseline whoever raises (Stage 1) or approves (Stage 1A) an off-lease
 * needs in front of them. Gate-IN photos are deliberately NOT shown here:
 * the ask was gate-out only, and Gate-In already has its own Stage 3 view.
 *
 * Every image is fetched as an authenticated Blob, not pointed at Drive.
 * These are Google Form uploads owned by the form, not shared with staff, so
 * a direct drive.google.com <img src> renders a Google sign-in page instead
 * of the photo — see getGateOutFileBlob's own doc comment in stage.api.js.
 *
 * KNOWN, 2026-12-07: that fetch currently fails for every photo. Checked
 * against CRIU4025261's own nine files — Drive answers the service account
 * 404 "File not found", because Google Form uploads live in the FORM
 * OWNER's Drive and that folder was never shared with this app. Share the
 * form's "(File responses)" folder with the service account and the inline
 * thumbnails start rendering with no code change — see
 * getOffLeaseGateOutPhotos' own comment in offlease.service.js.
 *
 * Until that share happens, clicking a tile still shows the FULL photo —
 * explicit follow-up 2026-12-07 ("yah table jab mai upar > click then woh
 * pura image dikhe"). The viewer's OWN Google account can read these files
 * (that is why "Open in Drive" worked), so the lightbox falls back to
 * Drive's own /preview frame, which renders inside this page under that
 * session. It is not a substitute for the share — a grid of nine framed
 * previews would be far too heavy, so the tiles themselves stay as labels
 * until the service account can read the bytes — but it does mean nobody
 * has to leave the record to see a photo today.
 */
export function GateOutPhotos({ containerNo, rowNum }) {
  const [meta, setMeta] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [lightbox, setLightbox] = useState(null); // { label, src } | { label, fileId }
  /* Collapsible, like the Stage 1 form's own "Container Photos" section
     right below it — same explicit follow-up. Open by default: the whole
     point of the panel is that the photos are in front of the approver
     without a click. */
  const [open, setOpen] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      setMeta(await fetchGateOutPhotos(containerNo, rowNum));
    } catch (e) {
      setError(apiErrorMessage(e));
    } finally {
      setLoading(false);
    }
  }, [containerNo, rowNum]);

  useEffect(() => { load(); }, [load]);

  if (loading) return <LoadingState label="Loading Gate-Out photos…" />;

  if (error) {
    return (
      <div className={styles.wrap}>
        <p className={styles.note}>Could not load Gate-Out photos — {error}</p>
        <Button size="sm" variant="secondary" onClick={load}>Retry</Button>
      </div>
    );
  }

  /* Not every container has a Gate-Out row: the depot form predates only part
     of the fleet, and older cycles were gated out before it existed. That is
     a normal state, not a failure, so it reads as a quiet note rather than an
     error anyone needs to chase. */
  if (!meta?.found) {
    return (
      <div className={styles.wrap}>
        <p className={styles.note}>No Gate-Out entry on the depot Gate Entry form for this container.</p>
      </div>
    );
  }

  /* Photos and nothing else — explicit follow-up 2026-12-07 ("this is fetch
     only photo"). The Gate-Out date/customer/location/transporter/vehicle
     strip and the form's Remarks were shown here first and taken back out:
     every one of those facts is already on the record above this panel, so
     repeating them inside it was noise around the one thing that is NOT
     available anywhere else in the app. The backend still returns them (see
     getOffLeaseGateOutPhotos) — deliberately, so putting any of them back is
     a render change here, not another round trip. */
  return (
    <div className={styles.wrap}>
      <div className={styles.head}>
        <button
          type="button"
          className={styles.toggle}
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
        >
          <span className={styles.caret} aria-hidden="true">{open ? '⌄' : '›'}</span>
          <span className={styles.title}>Gate-Out — Container Photos</span>
          <span className={styles.count}>{meta.photos.length}</span>
        </button>
        {open && meta.mergedPdfFileId && (
          <GateOutPdfButton
            containerNo={containerNo}
            rowNum={rowNum}
            fileId={meta.mergedPdfFileId}
            driveUrl={meta.mergedPdfUrl}
          />
        )}
      </div>

      {open && (meta.photos.length === 0 ? (
        <p className={styles.note}>This Gate-Out entry has no photos attached.</p>
      ) : (
        <div className={styles.grid}>
          {meta.photos.map((p) => (
            <GateOutThumb
              key={p.fileId}
              containerNo={containerNo}
              rowNum={rowNum}
              photo={p}
              onOpen={(view) => setLightbox({ label: p.label, ...view })}
            />
          ))}
        </div>
      ))}

      {lightbox && <GateOutLightbox {...lightbox} onClose={() => setLightbox(null)} />}
    </div>
  );
}

/** One thumbnail. Holds its own object URL and revokes it on unmount —
 *  nine un-revoked blobs per record page adds up fast when someone walks a
 *  queue container by container. */
function GateOutThumb({ containerNo, rowNum, photo, onOpen }) {
  const [src, setSrc] = useState('');
  const [failed, setFailed] = useState(false);
  const urlRef = useRef('');

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const blob = await fetchGateOutFileBlob(containerNo, photo.fileId, rowNum);
        if (!alive) return;
        const url = URL.createObjectURL(blob);
        urlRef.current = url;
        setSrc(url);
      } catch (e) {
        if (alive) setFailed(true);
      }
    })();
    return () => {
      alive = false;
      if (urlRef.current) { URL.revokeObjectURL(urlRef.current); urlRef.current = ''; }
    };
  }, [containerNo, rowNum, photo.fileId]);

  /* Proxy failed — almost always the Drive permission gap in this file's
     header comment, not a missing photo. The file is still there and the
     viewer's own Google account can read it, so the tile still opens the
     lightbox; it just asks for Drive's /preview frame instead of bytes we
     could not fetch. Clicking has to show the photo either way. */
  const view = failed ? { fileId: photo.fileId } : { src };

  return (
    <figure className={styles.thumb}>
      <button
        type="button"
        className={styles.thumbBtn}
        disabled={!failed && !src}
        onClick={() => (failed || src) && onOpen(view)}
        aria-label={`Show ${photo.label} full size`}
      >
        {src
          ? <img src={src} alt={photo.label} loading="lazy" />
          : <span className={styles.thumbPlaceholder}>{failed ? 'Click to view' : 'Loading…'}</span>}
      </button>
      <figcaption>{photo.label}</figcaption>
    </figure>
  );
}

/** The form's own Photo_Merge_Pdf — every photo in one file. Fetched on
 *  click, not up front: it is the heaviest file on the row and most people
 *  only want the thumbnails. */
function GateOutPdfButton({ containerNo, rowNum, fileId, driveUrl }) {
  const [busy, setBusy] = useState(false);
  const urlRef = useRef('');

  useEffect(() => () => { if (urlRef.current) URL.revokeObjectURL(urlRef.current); }, []);

  const open = async () => {
    if (urlRef.current) { window.open(urlRef.current, '_blank', 'noopener'); return; }
    setBusy(true);
    try {
      const blob = await fetchGateOutFileBlob(containerNo, fileId, rowNum);
      const url = URL.createObjectURL(blob);
      urlRef.current = url;
      window.open(url, '_blank', 'noopener');
    } catch (e) {
      // Same Drive permission gap the thumbnails hit — hand the viewer the
      // Drive link so their own Google account can open it.
      if (driveUrl) window.open(driveUrl, '_blank', 'noopener');
    } finally {
      setBusy(false);
    }
  };

  return <Button size="sm" variant="secondary" loading={busy} onClick={open}>Open merged PDF</Button>;
}

/** Click-to-enlarge. Deliberately a plain overlay rather than the shared
 *  Modal: this renders INSIDE an already-open stage form, and Modal's own
 *  focus trap/scroll lock fights the form underneath it.
 *
 *  Two sources, one surface. `src` is an object URL from our own proxy —
 *  the real path, used once the service account can read these files.
 *  `fileId` is the fallback: Drive's /preview URL, which is Google's own
 *  supported embed for exactly this and authenticates as whoever is logged
 *  into the browser. Nothing else works while the files are unshared —
 *  thumbnail/uc endpoints and a bare <img> all 404 the same way. */
function GateOutLightbox({ label, src, fileId, onClose }) {
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className={styles.lightbox} role="dialog" aria-modal="true" aria-label={label} onClick={onClose}>
      <div className={styles.lightboxInner} onClick={(e) => e.stopPropagation()}>
        <div className={styles.lightboxBar}>
          <span>{label}</span>
          <div className={styles.lightboxBarRight}>
            {fileId && (
              <a
                className={styles.lightboxDrive}
                href={`https://drive.google.com/file/d/${fileId}/view`}
                target="_blank"
                rel="noopener noreferrer"
              >
                Open in Drive ↗
              </a>
            )}
            <button type="button" className={styles.lightboxClose} onClick={onClose} aria-label="Close">✕</button>
          </div>
        </div>
        {src
          ? <img src={src} alt={label} />
          : (
            <iframe
              className={styles.lightboxFrame}
              src={`https://drive.google.com/file/d/${fileId}/preview`}
              title={label}
              allow="autoplay"
            />
          )}
      </div>
    </div>
  );
}
