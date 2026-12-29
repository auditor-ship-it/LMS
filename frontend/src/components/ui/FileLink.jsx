import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';

/**
 * A file/photo cell that never shows its raw URL (request 2026-12-28: "link
 * nahi view hona chahiye — click karo tho photo open ho"). Renders a small
 * "View photo" / "View file" button; clicking opens the file in an in-page
 * viewer. Drive files open through Drive's own /preview frame, which renders
 * under the viewer's own Google session (the same fallback GateOutPhotos uses
 * for Google-Form uploads the app's service account cannot read). Anything that
 * is not a Drive file simply opens in a new tab.
 */
const URL_RE = /^(https?:\/\/|\/api\/)/i;

export function isFileUrl(v) {
  return URL_RE.test(String(v ?? '').trim());
}

function driveId(url) {
  const m = /\/d\/([\w-]+)/.exec(url) || /[?&]id=([\w-]+)/.exec(url);
  return m ? m[1] : '';
}

function Viewer({ url, title, onClose }) {
  useEffect(() => {
    // Capture phase on window: closes only this viewer, not the record modal behind it.
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  const id = driveId(url);
  const src = id ? `https://drive.google.com/file/d/${id}/preview` : url;
  return createPortal(
    <div
      style={{ position: 'fixed', inset: 0, background: 'rgba(10,15,30,0.78)', zIndex: 2000, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20 }}
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      <div style={{ width: 'min(1000px, 100%)', height: '88vh', background: 'var(--surface, #fff)', borderRadius: 10, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 14px', borderBottom: '1px solid var(--line, #ddd)' }}>
          <strong style={{ fontSize: 13, flex: 1 }}>{title}</strong>
          <a href={url} target="_blank" rel="noopener noreferrer" style={{ fontSize: 12 }}>Open in new tab</a>
          <button type="button" onClick={onClose} aria-label="Close" style={{ border: 'none', background: 'transparent', fontSize: 22, cursor: 'pointer', lineHeight: 1 }}>×</button>
        </div>
        <iframe title={title} src={src} style={{ flex: 1, border: 'none', width: '100%' }} allow="autoplay" />
      </div>
    </div>,
    document.body
  );
}

export function FileLink({ url, label = '' }) {
  const [open, setOpen] = useState(false);
  const isPhoto = /photo|image|picture/i.test(label);
  const text = isPhoto ? '📷 View photo' : '📎 View file';
  const stop = (e) => e.stopPropagation();

  // Not a Drive file -> no in-page preview that is guaranteed to work; open it in a tab.
  if (!driveId(url)) {
    return <a href={url} target="_blank" rel="noopener noreferrer" onClick={stop} style={{ fontSize: 12.5, fontWeight: 600 }}>{text}</a>;
  }
  return (
    <>
      <button
        type="button"
        onClick={(e) => { stop(e); setOpen(true); }}
        style={{ border: '1px solid var(--line, #ccc)', background: 'var(--surface-2, #f4f6fa)', borderRadius: 6, padding: '3px 9px', fontSize: 12, fontWeight: 600, cursor: 'pointer' }}
      >
        {text}
      </button>
      {open && <Viewer url={url} title={label || 'File'} onClose={() => setOpen(false)} />}
    </>
  );
}
