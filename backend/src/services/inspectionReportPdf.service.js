/**
 * Inspection report as an A4 PDF — attached to the "Please raise PI / Tax
 * Invoice" mail so Accounts has the full inspection (condition, Sitaram's
 * estimate, the approved amount, remarks, damage photos) next to the request.
 *
 * Drawn with @napi-rs/canvas' PDFDocument (already a dependency; no headless
 * browser, no new package). Pure function of its input: no I/O except decoding
 * the photo buffers it is handed, so it can be tested without Mongo or Sheets.
 */
import { PDFDocument, loadImage } from '@napi-rs/canvas';

const W = 595;          // A4 in points
const H = 842;
const M = 34;           // page margin
const FONT = '"DejaVu Sans", "Liberation Sans", Arial, Helvetica, sans-serif';
const font = (px, bold = false) => `${bold ? 'bold ' : ''}${px}px ${FONT}`;
const C = { ink: '#0f172a', mute: '#64748b', line: '#cbd5e1', head: '#0b1f6b', headText: '#ffffff', alt: '#f8fafc', warn: '#b45309' };

const COLS = [
  { key: 'n', label: '#', w: 20 },
  { key: 'item', label: 'Item', w: 112 },
  { key: 'status', label: 'Condition', w: 62 },
  { key: 'final', label: 'Final Approved\nAmount', w: 92, right: true },
  { key: 'photo', label: 'Photo', w: 70 },
  { key: 'remark', label: 'Remark', w: 171 }
];
const TABLE_W = COLS.reduce((s, c) => s + c.w, 0);
const PHOTO_W = 54;
const PHOTO_H = 42;

function wrap(ctx, text, maxW) {
  const words = String(text ?? '').split(/\s+/).filter(Boolean);
  const out = [];
  let line = '';
  for (const w of words) {
    const t = line ? `${line} ${w}` : w;
    if (ctx.measureText(t).width <= maxW || !line) { line = t; } else { out.push(line); line = w; }
  }
  if (line) out.push(line);
  return out.length ? out : [''];
}

const money = (v) => {
  const s = String(v ?? '').trim();
  if (s === '') return '-';
  const n = Number(s.replace(/,/g, ''));
  return Number.isFinite(n) ? `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })}` : s;
};

/**
 * @param {object} p
 * @param {string} p.containerNo
 * @param {string} [p.clientName]
 * @param {string} [p.leaseId]
 * @param {Array}  p.lines            from _buildInspectionReport (n, section, item, status, original, akash, final, changed, inspectorRemark, approverRemark)
 * @param {number} p.originalTotal
 * @param {number} p.finalTotal
 * @param {Map<number, Buffer>} [p.photos]  line number -> image bytes
 * @param {{status?:string,by?:string,at?:string,remark?:string}} [p.approval]
 * @param {boolean} [p.client]   client copy: no total, no approval line / approver remark, no Total row
 * @param {Buffer}  [p.logo]     Crystal logo (PNG), drawn top right on the first page
 * @returns {Promise<Buffer>}
 */
export async function buildInspectionReportPdf(p) {
  const doc = new PDFDocument({ title: `Inspection report - ${p.containerNo}`, creator: 'Lease Management System', compressionLevel: 6, encodingQuality: 60 });
  const photos = new Map();
  for (const [n, buf] of (p.photos || new Map())) {
    try { photos.set(n, await loadImage(buf)); } catch (e) { /* unreadable photo: the row just shows no thumbnail */ }
  }

  let logoImg = null;
  if (p.logo) { try { logoImg = await loadImage(p.logo); } catch (e) { /* no logo rather than no report */ } }

  let ctx = null;
  let y = 0;
  let pageNo = 0;
  const startPage = () => {
    if (ctx) doc.endPage();
    ctx = doc.beginPage(W, H);
    pageNo += 1;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, W, H);
    y = M;
    ctx.textBaseline = 'top';
    ctx.fillStyle = C.mute;
    ctx.font = font(8);
    ctx.textAlign = 'right';
    ctx.fillText(`${p.containerNo} · Inspection report · page ${pageNo}`, W - M, H - M + 8);
    ctx.textAlign = 'left';
  };
  const header = () => {
    let x = M;
    ctx.fillStyle = C.head;
    ctx.fillRect(M, y, TABLE_W, 28);
    ctx.fillStyle = C.headText;
    ctx.font = font(8, true);
    for (const c of COLS) {
      const ls = c.label.split('\n');
      ls.forEach((l, i) => {
        ctx.textAlign = c.right ? 'right' : 'left';
        ctx.fillText(l, c.right ? x + c.w - 5 : x + 5, y + (ls.length === 1 ? 10 : 4 + i * 11));
      });
      x += c.w;
    }
    ctx.textAlign = 'left';
    y += 28;
  };

  startPage();
  ctx.fillStyle = C.ink;
  ctx.font = font(18, true);
  ctx.fillText('Inspection Report', M, y);
  y += 26;
  ctx.font = font(11, true);
  ctx.fillText(p.containerNo, M, y);
  ctx.font = font(10);
  ctx.fillStyle = C.mute;
  ctx.fillText([p.clientName, p.leaseId].filter(Boolean).join('  ·  '), M + ctx.measureText(`${p.containerNo}   `).width + 40, y + 1);
  if (logoImg) {
    const lw = 118; const lh = lw * (logoImg.height / logoImg.width);
    ctx.drawImage(logoImg, W - M - lw, M - 2, lw, lh);
  }
  y += 22;

  const a = p.approval || {};
  /* The client copy carries no total and no approval line (request 2027-01-01):
     just the container, the lines and each line's final amount. */
  const facts = [];
  if (!p.client) {
    facts.push(['Final approved total', money(p.finalTotal)]);
    if (a.status) facts.push(['Inspection approval', [a.status, a.by, a.at].filter(Boolean).join(' · ')]);
    if (a.remark) facts.push(['Approver remark', a.remark]);
  }
  ctx.font = font(9.5);
  for (const [k, v] of facts) {
    ctx.fillStyle = C.mute; ctx.font = font(9.5);
    ctx.fillText(k, M, y);
    ctx.fillStyle = C.ink; ctx.font = font(9.5, true);
    const vl = wrap(ctx, v, TABLE_W - 130);
    vl.forEach((l, i) => ctx.fillText(l, M + 130, y + i * 12));
    y += Math.max(1, vl.length) * 12 + 3;
  }
  y += 8;
  header();

  const lines = Array.isArray(p.lines) ? p.lines : [];
  if (!lines.length) {
    ctx.fillStyle = C.mute; ctx.font = font(10);
    ctx.fillText('No costed line items were recorded for this container.', M, y + 10);
  }
  lines.forEach((l, idx) => {
    ctx.font = font(8.5);
    const cell = {
      n: [String(l.n)],
      item: wrap(ctx, [l.section, l.item].filter(Boolean).join(' — '), COLS[1].w - 10),
      status: wrap(ctx, l.status, COLS[2].w - 10),
      final: [money(l.final)],
      photo: [],
      remark: wrap(ctx, [l.inspectorRemark, l.approverRemark && `Approver: ${l.approverRemark}`].filter(Boolean).join(' | ') || '-', COLS[5].w - 10)
    };
    const hasPhoto = photos.has(l.n);
    const textH = Math.max(...Object.values(cell).map((c) => c.length)) * 11 + 10;
    const rowH = Math.max(textH, hasPhoto ? PHOTO_H + 10 : 0, 22);
    if (y + rowH > H - M - 14) { startPage(); header(); }
    if (idx % 2) { ctx.fillStyle = C.alt; ctx.fillRect(M, y, TABLE_W, rowH); }
    let x = M;
    for (const c of COLS) {
      ctx.fillStyle = (c.key === 'final' && l.changed) ? C.warn : C.ink;
      ctx.font = font(8.5, c.key === 'final' && l.changed);
      ctx.textAlign = c.right ? 'right' : 'left';
      cell[c.key].forEach((t, i) => ctx.fillText(t, c.right ? x + c.w - 5 : x + 5, y + 5 + i * 11));
      ctx.textAlign = 'left';
      if (c.key === 'photo') {
        if (hasPhoto) {
          const im = photos.get(l.n);
          const r = Math.min(PHOTO_W / im.width, PHOTO_H / im.height);
          ctx.drawImage(im, x + 4, y + 4, im.width * r, im.height * r);
        } else if (l.photo) {
          ctx.fillStyle = C.mute; ctx.font = font(8);
          ctx.fillText('(see mail)', x + 5, y + 5);
        }
      }
      x += c.w;
    }
    ctx.strokeStyle = C.line; ctx.lineWidth = 0.5;
    ctx.beginPath(); ctx.moveTo(M, y + rowH); ctx.lineTo(M + TABLE_W, y + rowH); ctx.stroke();
    y += rowH;
  });

  if (lines.length && !p.client) {
    if (y + 26 > H - M - 14) { startPage(); }
    ctx.fillStyle = '#e2e8f0'; ctx.fillRect(M, y, TABLE_W, 22);
    ctx.fillStyle = C.ink; ctx.font = font(9, true);
    ctx.fillText('Total', M + 5, y + 6);
    let x = M;
    for (const c of COLS) {
      if (c.key === 'final') {
        ctx.textAlign = 'right';
        ctx.fillText(money(p.finalTotal), x + c.w - 5, y + 6);
        ctx.textAlign = 'left';
      }
      x += c.w;
    }
  }
  doc.endPage();
  return doc.close();
}
