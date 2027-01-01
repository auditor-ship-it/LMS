/**
 * OFF-LEASE DASHBOARD REMARKS
 *
 * A live comment thread per off-lease record, written on the dashboard itself
 * rather than read out of the stage columns. Stage remarks belong to a stage
 * and are frozen once that stage completes; these are the running commentary
 * on the record and can be added at any point.
 *
 * Append-only in its own sheet, like Stage 9 — a record accumulates remarks,
 * nothing is overwritten, and every entry keeps who wrote it and when. The
 * dashboard shows the newest plus a count of the rest.
 *
 * Keyed on container + lease ID because a container can be off-leased under
 * two leases at once and their commentary must not merge.
 */
import { getSheetData, appendRow, insertSheetIfMissing, updateRange, deleteRows } from './googleSheets.service.js';
import { getSheetDataFromMongo, appendMongoMirrorRow, getMongoRowsWithKeys, patchMongoMirrorRowByKey, softDeleteMongoMirrorByKey } from './mongoSheetData.service.js';
import { enqueueSheetReplay } from './outbox.service.js';
import { SHEETS } from '../config/sheets.config.js';
import { safeStr } from '../utils/format.js';
import { AppError, accessDenied } from '../utils/AppError.js';
import { withSheetLock } from '../utils/sheetMutex.js';
import { userHasAction } from './permissions.service.js';
import { isRolesAdmin } from './roles.service.js';
import { cacheGet, cachePut, cacheRemove } from '../utils/memoryCache.js';

const R_SHEET = SHEETS.OFF_LEASE_REMARKS;

/* `Remark ID` is column A and is what edit/delete target. Rows are append-only
   and a container can hold many remarks, so position is not a stable handle —
   deleting one row shifts every row after it, and a concurrent delete would
   otherwise make an edit land on someone else's remark.

   `Stage` (col I) added 2026-09-02, APPENDED rather than inserted alongside
   the other identity columns — every existing row simply reads blank for it,
   no migration needed, and every fixed-index read below (r[0]..r[7]) stays
   correct for rows written before this column existed. Blank = the original
   dashboard-wide "running commentary on the record" thread (see this file's
   header comment); a real internal stage number = a remark scoped to that
   one stage, written from StageDetailModal instead of the dashboard. */
export const R_HEADERS = [
  'Remark ID', 'Container No', 'Lease ID', 'Remark', 'Remark Text', 'Timestamp', 'Entered By', 'Edited On', 'Stage'
];

/** Anyone who can work ANY off-lease stage may comment. Deliberately not a new
 *  permission key: PERMISSION_KEYS is read positionally against the live Team
 *  Accounts sheet, so every addition is a column that has to be created there
 *  before it grants anything. */
const REMARK_PERMS = ['offlease1', 'offlease2', 'offlease3', 'offlease4', 'offlease5', 'offlease6', 'offlease7', 'offlease8', 'offlease9'];

const isMissingSheet = (e) => String(e?.message || '').includes('Unable to parse range');

const pad2 = (n) => String(n).padStart(2, '0');
const dmyTime = (d) => `${safeStr(d)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;

const key = (container, leaseId) =>
  `${safeStr(container).trim().toUpperCase()}::${safeStr(leaseId).trim().toUpperCase()}`;

/* ------------------------------------------------------------- sanitising */

/** Inline formatting only — enough for a comment, nothing that can execute,
 *  load a resource, or break the page out of its cell. */
const ALLOWED_TAGS = new Set(['b', 'strong', 'i', 'em', 'u', 's', 'br', 'p', 'ul', 'ol', 'li']);

/**
 * Strips the stored HTML down to the allow-list, dropping EVERY attribute.
 *
 * This runs on the way IN, so the sheet only ever holds safe markup — the
 * dashboard renders these remarks as HTML, and a stored <script>, <img onerror>
 * or style="" would otherwise execute in every viewer's browser. Attributes go
 * wholesale rather than selectively: there is no attribute this editor needs,
 * and an allow-list of none cannot be got around.
 */
export function sanitizeRemarkHtml(html) {
  return String(html ?? '')
    // Element content that is never displayable but would still run/apply.
    .replace(/<(script|style|iframe|object|embed|svg|math)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\/?([a-zA-Z][a-zA-Z0-9]*)\b[^>]*>/g, (tag, name) => {
      const t = String(name).toLowerCase();
      if (!ALLOWED_TAGS.has(t)) return '';
      return tag.startsWith('</') ? `</${t}>` : (t === 'br' ? '<br>' : `<${t}>`);
    })
    .trim();
}

/** The same remark as plain text — what search matches on, and what the
 *  Excel/PDF exports and any non-HTML surface show. */
export function remarkToText(html) {
  return String(html ?? '')
    .replace(/<(br|\/p|\/li|\/ul|\/ol)\s*\/?>/gi, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

/* ----------------------------------------------------------------- reading */

function _mapRemarkRows(rows) {
  return rows
    .map((r, i) => ({
      id: safeStr(r[0]),
      containerNo: safeStr(r[1]),
      leaseId: safeStr(r[2]),
      html: safeStr(r[3]),
      text: safeStr(r[4]),
      timestamp: safeStr(r[5]),
      enteredBy: safeStr(r[6]),
      editedOn: safeStr(r[7]),
      stage: safeStr(r[8]),
      _rowNum: i + 2
    }))
    .filter((r) => r.containerNo.trim() !== '');
}

/** Every remark ever written, oldest first as the sheet holds them. LIVE —
 *  `_rowNum` (the 1-based sheet row) is only ever accurate against a fresh
 *  read, and this is used by findById() to resolve the exact row an edit or
 *  delete is about to target — the Mongo mirror below can lag a delete's
 *  row-shift by up to 5 minutes, which would make _rowNum point at the wrong
 *  row. Only the write path (edit/delete) calls this; the display path
 *  (readAllCached below) does not need row-accuracy and reads Mongo instead. */
async function readAll() {
  try {
    const { rows } = await getSheetData(R_SHEET);
    return _mapRemarkRows(rows);
  } catch (e) {
    if (isMissingSheet(e)) return [];
    throw e;
  }
}

/* Mongo-mirror-backed — added 2026-09-30 (explicit request: eliminate live
 * Sheets reads causing quota errors) so the dashboard index and hover thread
 * (readAllCached below) never hit live Sheets at all. addOffLeaseRemark
 * patches the mirror instantly via appendMongoMirrorRow, so a just-added
 * remark still shows without waiting for the next reconcile cycle; only
 * edits/deletes (which shift row positions) can lag here by up to 5 min —
 * acceptable for a display-only read, unlike readAll() above. */
async function readAllFromMirror() {
  const { rows } = await getSheetDataFromMongo(R_SHEET);
  return _mapRemarkRows(rows);
}

/* The MIRROR READ is cached, not the derived views — the dashboard index and a
   hover thread both want the same rows, and reading twice meant two round
   trips. Dropped on every write, so a remark just saved, edited or deleted is
   reflected at once. */
const ROWS_CACHE_KEY = 'offlease:remark-rows';
const ROWS_TTL_SECONDS = 60; // seconds: cachePut multiplies by 1000 itself

function invalidateIndex() { cacheRemove(ROWS_CACHE_KEY); }

async function readAllCached() {
  const hit = cacheGet(ROWS_CACHE_KEY);
  if (hit) return hit;
  const rows = await readAllFromMirror();
  cachePut(ROWS_CACHE_KEY, rows, ROWS_TTL_SECONDS);
  return rows;
}

/**
 * { "CONTAINER::LEASE": { latest, count } } for the dashboard, which needs one
 * lookup per record and must not read the sheet once per row.
 *
 * BUG FOUND AND FIXED 2026-11-10 (live report — a remark saved and showed
 * correctly in the full thread, but the dashboard's own row-level preview
 * cell kept reading "—" even after a refresh; confirmed via the outbox log
 * that every new remark was landing with a real Stage value, not blank):
 * this used to count only Stage-blank rows as "dashboard-wide" — correct
 * back when every dashboard-posted remark WAS blank-stage, but
 * OrderBookView.jsx's own save() was changed 2026-11-05 to tag every new
 * remark with the container's current stage at write time (explicit
 * request, "stage difind which stage"), so a dashboard remark has carried a
 * real stage value ever since — this filter was silently excluding every
 * remark posted from here, forever, not just until the next refresh. Latest
 * follow-up confirmed the actual want: "latest remarks show kar na chhaiye
 * hai yaha pe" — the newest remark for the record, whichever stage (or
 * none) it's tagged with, same as the full thread already shows. */
export async function getRemarkIndex() {
  const index = {};
  for (const r of await readAllCached()) {
    const k = key(r.containerNo, r.leaseId);
    const cur = index[k];
    // Append-only, so the last row for a key is the newest.
    index[k] = { latest: r, count: (cur?.count || 0) + 1 };
  }
  return index;
}

/** { "CONTAINER::LEASE": [remark rows] } — for the daily-remark rule
 *  (utils/remarkDays.js). Same cached mirror read as getRemarkIndex. */
export async function getRemarkRowsByRecord() {
  const out = {};
  for (const r of await readAllCached()) {
    (out[key(r.containerNo, r.leaseId)] ||= []).push(r);
  }
  return out;
}

/** The full thread for one record, newest first.
 *
 * `stage`, when given (an internal stage number, as a string or number), scopes
 * this to just that stage's own remarks — StageDetailModal's use. Omitted
 * (undefined/null/''), every remark for the record is returned regardless of
 * stage — the dashboard's own use, unchanged from before the Stage column
 * existed. */
export async function getRemarkThread(containerNo, leaseId, stage) {
  const k = key(containerNo, leaseId);
  const stageWanted = stage === undefined || stage === null ? '' : safeStr(stage).trim();
  return (await readAllCached())
    .filter((r) => key(r.containerNo, r.leaseId) === k)
    .filter((r) => !stageWanted || r.stage.trim() === stageWanted)
    .reverse();
}

/* ----------------------------------------------------------------- writing */

async function assertCanRemark(userEmail) {
  const allowed = await Promise.all(REMARK_PERMS.map((p) => userHasAction(userEmail, p)));
  if (!allowed.some(Boolean)) throw accessDenied();
}

/** Cleans and validates the body once, for both add and edit. */
function prepareBody(html) {
  const clean = sanitizeRemarkHtml(html);
  const text = remarkToText(clean);
  if (!text) throw new AppError('Remark cannot be empty');
  return { clean, text };
}

let remarkSeq = 0;
/** Unique enough without a uuid dependency: time, a per-process counter (two
 *  remarks in the same millisecond) and randomness (two processes). */
function newRemarkId() {
  remarkSeq = (remarkSeq + 1) % 1000;
  return `R${Date.now().toString(36)}${remarkSeq.toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
}

/* MONGO-FIRST — explicit report 2026-11-10 ("this issue I am facing again
   and again... the user should not be able to see this error, they can
   submit and move ahead"): a remark save used to append straight to live
   Sheets and surface a raw "Google Sheets API rate limit was hit" error the
   instant that quota was exhausted — the exact Mongo-first + outbox-replay
   pattern offlease.service.js's addToOffLeaseTrackingFast already uses
   elsewhere in this same file's domain, just not yet applied here. Appends
   to the Mongo mirror (what every reader already reads from — see
   readAllFromMirror's own doc comment) and returns at once; the real
   live-Sheets append is queued for the outbox worker (jobs/outboxWorker.js,
   ~7s poll) to replay once quota allows, via addOffLeaseRemarkSheetWrite
   below (registered in jobs/outboxRegistry.js) — same "replay the ORIGINAL
   function" design outbox.service.js's own header comment describes. */
export async function addOffLeaseRemark({ containerNo, leaseId, html, stage }, userEmail) {
  await assertCanRemark(userEmail);

  const container = safeStr(containerNo).trim().toUpperCase();
  if (!container) throw new AppError('Container number is required');

  const { clean, text } = prepareBody(html);
  const id = newRemarkId();
  const stageVal = stage === undefined || stage === null ? '' : safeStr(stage).trim();
  const row = [id, container, safeStr(leaseId).trim(), clean, text, dmyTime(new Date()), userEmail || '', '', stageVal];

  await appendMongoMirrorRow(R_SHEET, row);
  invalidateIndex();
  await enqueueSheetReplay('offleaseRemarks.addOffLeaseRemarkSheetWrite', [row], { actor: userEmail });

  return {
    message: 'SAVED',
    remark: { id, containerNo: container, leaseId: row[2], html: clean, text, timestamp: row[5], enteredBy: row[6], stage: stageVal }
  };
}

/* ---- Accounts remarks / queries from the no-login Stage 4.5 invoice page ----
   (request 2027-01-01). Stored in this same thread so staff see them on the
   record, but tagged Stage "4.5": remarkDaysForStage (utils/remarkDays.js) skips
   any remark tagged with a stage other than the record's current one, so an
   Accounts note never counts as the daily stage remark. Same append + outbox
   replay as addOffLeaseRemark, just without a logged-in user — the signed
   invoice link (checked by the caller) is the credential. */
export const ACCOUNTS_NOTE_STAGE = '4.5';
export const ACCOUNTS_NOTE_BY = 'Accounts (via invoice link)';
const ACCOUNTS_NOTE_KINDS = ['Remark', 'Query'];
const ACCOUNTS_NOTE_MAX = 1000;
const _escHtmlPlain = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export async function addAccountsLinkNote({ containerNo, leaseId, kind, text }) {
  const k = ACCOUNTS_NOTE_KINDS.find((x) => x.toLowerCase() === safeStr(kind).trim().toLowerCase());
  if (!k) throw new AppError('Choose Remark or Query', 400);
  const lines = String(text ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const plain = lines.join(' ');
  if (!plain) throw new AppError('Write the remark or query first', 400);
  if (plain.length > ACCOUNTS_NOTE_MAX) throw new AppError(`Keep it under ${ACCOUNTS_NOTE_MAX} characters`, 400);
  const container = safeStr(containerNo).trim().toUpperCase();
  if (!container) throw new AppError('Container number is required', 400);

  const html = lines.map((l, i) => `<p>${i === 0 ? `<strong>Accounts ${k.toLowerCase()}:</strong> ` : ''}${_escHtmlPlain(l)}</p>`).join('');
  const { clean, text: cleanText } = prepareBody(html);
  const id = newRemarkId();
  const row = [id, container, safeStr(leaseId).trim(), clean, cleanText, dmyTime(new Date()), ACCOUNTS_NOTE_BY, '', ACCOUNTS_NOTE_STAGE];
  await appendMongoMirrorRow(R_SHEET, row);
  invalidateIndex();
  await enqueueSheetReplay('offleaseRemarks.addOffLeaseRemarkSheetWrite', [row], { actor: ACCOUNTS_NOTE_BY });
  return { id, kind: k, text: plain, at: row[5], by: ACCOUNTS_NOTE_BY };
}

/** The Accounts notes written from the invoice page for one record, newest first. */
export async function getAccountsLinkNotes(containerNo, leaseId) {
  const thread = await getRemarkThread(containerNo, leaseId, ACCOUNTS_NOTE_STAGE);
  return thread
    .filter((r) => r.enteredBy === ACCOUNTS_NOTE_BY)
    .map((r) => {
      const m = /^Accounts (remark|query):\s*/i.exec(r.text);
      return { id: r.id, kind: m && /query/i.test(m[1]) ? 'Query' : 'Remark', text: m ? r.text.slice(m[0].length) : r.text, at: r.timestamp, by: r.enteredBy };
    });
}

/** The outbox replay target for addOffLeaseRemark above (registered in
 *  jobs/outboxRegistry.js) — the real live-Sheets append only; the Mongo
 *  mirror is already saved above via appendMongoMirrorRow, so this never
 *  touches Mongo itself (same reasoning addToOffLeaseTrackingSheetWrite's
 *  own doc comment gives — the next scheduled reconcile is what corrects
 *  any drift between the Mongo row's synthetic key and wherever this append
 *  actually lands in the live sheet). */
export async function addOffLeaseRemarkSheetWrite(row) {
  return withSheetLock(R_SHEET, async () => {
    try {
      await appendRow(R_SHEET, row);
    } catch (e) {
      if (!isMissingSheet(e)) throw e;
      await insertSheetIfMissing(R_SHEET, R_HEADERS);
      await appendRow(R_SHEET, row);
    }
  });
}

/**
 * Edit and delete are limited to the remark's OWN author, plus roles admins.
 *
 * These are somebody's words with their name against them: letting any user
 * with off-lease access rewrite another person's comment would make the
 * attribution meaningless. Admins keep a way to remove content that has to go.
 */
async function assertOwns(remark, userEmail) {
  const mine = safeStr(remark.enteredBy).trim().toLowerCase() === safeStr(userEmail).trim().toLowerCase();
  if (mine) return;
  if (await isRolesAdmin(safeStr(userEmail).trim().toLowerCase())) return;
  throw accessDenied('You can only edit or delete your own remarks.');
}

async function findById(id) {
  const wanted = safeStr(id).trim().toUpperCase();
  if (!wanted) throw new AppError('Remark ID is required');
  const hit = (await readAll()).find((r) => r.id.trim().toUpperCase() === wanted);
  if (!hit) throw new AppError(`Remark not found: ${id}`, 404);
  return hit;
}

/** Finds a remark by id in the Mongo mirror, keeping the mirror `key`
 *  alongside it (position-keyed row_N, never shifts even when a later row
 *  is soft-deleted) — what the mongo-first edit/delete paths below patch
 *  directly, instead of resolving a live-sheet row number up front. */
async function findInMirrorById(id) {
  const wanted = safeStr(id).trim().toUpperCase();
  if (!wanted) throw new AppError('Remark ID is required');
  const entries = await getMongoRowsWithKeys(R_SHEET);
  const entry = entries.find((d) => safeStr(d.row[0]).trim().toUpperCase() === wanted);
  if (!entry) throw new AppError(`Remark not found: ${id}`, 404);
  return {
    key: entry.key,
    id: safeStr(entry.row[0]),
    containerNo: safeStr(entry.row[1]),
    leaseId: safeStr(entry.row[2]),
    enteredBy: safeStr(entry.row[6])
  };
}

/* MONGO-FIRST — explicit report 2026-11-23 (screenshot: a remark was saved
   and shown fine, but editing an existing one surfaced a raw "Google Sheets
   API rate limit was hit" error; "the user should not be able to see this
   error, they can submit and move ahead... whenever sheets API is hit for
   any other feature as well it should add the data afterwards"): add
   already got this treatment on 2026-11-10 (see its own doc comment above),
   but edit/delete were missed — they still wrote straight to live Sheets
   with no outbox fallback. Same pattern as addOffLeaseRemark: patch the
   Mongo mirror (what every reader already reads from) and return at once;
   the live-Sheets write is queued for the outbox worker to replay once
   quota allows. */
export async function updateOffLeaseRemark(id, html, userEmail) {
  await assertCanRemark(userEmail);
  const { clean, text } = prepareBody(html);

  const hit = await findInMirrorById(id);
  await assertOwns(hit, userEmail);

  const timestamp = dmyTime(new Date());
  // Body columns (D:E, 0-based 3:4) plus the edited stamp (H, 0-based 7) —
  // the original author and creation time are the record and never rewritten.
  await patchMongoMirrorRowByKey(R_SHEET, hit.key, { 3: clean, 4: text, 7: timestamp });
  invalidateIndex();
  await enqueueSheetReplay('offleaseRemarks.updateOffLeaseRemarkSheetWrite', [id, clean, text, timestamp], { actor: userEmail });

  return { message: 'UPDATED', remark: { ...hit, html: clean, text } };
}

/** The outbox replay target for updateOffLeaseRemark above — the real
 *  live-Sheets write only; the Mongo mirror is already patched above. Resolves
 *  the row fresh from a live read (findById), same reasoning
 *  addOffLeaseRemarkSheetWrite's own siblings give elsewhere in this file. */
export async function updateOffLeaseRemarkSheetWrite(id, clean, text, timestamp) {
  return withSheetLock(R_SHEET, async () => {
    const hit = await findById(id);
    await updateRange(R_SHEET, `D${hit._rowNum}:E${hit._rowNum}`, [[clean, text]]);
    await updateRange(R_SHEET, `H${hit._rowNum}:H${hit._rowNum}`, [[timestamp]]);
  });
}

export async function deleteOffLeaseRemark(id, userEmail) {
  await assertCanRemark(userEmail);

  const hit = await findInMirrorById(id);
  await assertOwns(hit, userEmail);

  await softDeleteMongoMirrorByKey(R_SHEET, hit.key);
  invalidateIndex();
  await enqueueSheetReplay('offleaseRemarks.deleteOffLeaseRemarkSheetWrite', [id], { actor: userEmail });

  return { message: 'DELETED', id: hit.id };
}

/** The outbox replay target for deleteOffLeaseRemark above — see
 *  updateOffLeaseRemarkSheetWrite's own comment just above. */
export async function deleteOffLeaseRemarkSheetWrite(id) {
  return withSheetLock(R_SHEET, async () => {
    const hit = await findById(id);
    await deleteRows(R_SHEET, [hit._rowNum]);
  });
}
