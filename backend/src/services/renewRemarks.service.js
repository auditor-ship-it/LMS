/**
 * RENEW APPROVAL PENDING REMARKS
 *
 * A live comment thread per row on the Renew Approval Pending page (explicit
 * request 2026-10-05: "click the row and open then remarks comment option").
 * Same shape as Off-Lease's dashboard remarks (offleaseRemarks.service.js —
 * sanitizeRemarkHtml/remarkToText are reused from there verbatim, HTML
 * sanitising has nothing Off-Lease-specific about it), but kept as its own
 * sheet/service rather than sharing Off-Lease's: that one is gated by
 * Off-Lease's own offlease1-9 permissions, and reusing it here would let
 * anyone with Off-Lease access (but no Renew & Document access) read or post
 * into a Renew Approval Pending thread, and vice versa.
 *
 * Keyed on container + ROW NUMBER, not lease ID — the Deployed sheet this
 * page reads from (expiry.service.js's getExpiryDataByFilter) has no lease ID
 * column, but a container can still carry more than one row on it across
 * renewal cycles (an old row is never deleted — see that file's own doc
 * comment), so row number is what disambiguates them here instead.
 *
 * Append-only, like every other comment-thread sheet in this app — nothing is
 * overwritten, every entry keeps who wrote it and when.
 */
import { getSheetData, appendRow, insertSheetIfMissing, updateRange, deleteRows } from './googleSheets.service.js';
import { getSheetDataFromMongo, appendMongoMirrorRow, getMongoRowsWithKeys, patchMongoMirrorRowByKey, softDeleteMongoMirrorByKey } from './mongoSheetData.service.js';
import { enqueueSheetReplay } from './outbox.service.js';
import { SHEETS } from '../config/sheets.config.js';
import { safeStr } from '../utils/format.js';
import { AppError, accessDenied, notFound } from '../utils/AppError.js';
import { withSheetLock } from '../utils/sheetMutex.js';
import { userHasAction } from './permissions.service.js';
import { isRolesAdmin } from './roles.service.js';
import { cacheGet, cachePut, cacheRemove } from '../utils/memoryCache.js';
import { sanitizeRemarkHtml, remarkToText } from './offleaseRemarks.service.js';
import { getExpiryDataByFilter } from './expiry.service.js';

const R_SHEET = SHEETS.RENEW_REMARKS;

/* `Remark ID` is column A and is what edit/delete target — rows are
   append-only and a container can hold many remarks, so position alone is
   not a stable handle (see offleaseRemarks.service.js's identical note). */
export const R_HEADERS = [
  'Remark ID', 'Container No', 'Row Num', 'Remark', 'Remark Text', 'Timestamp', 'Entered By', 'Edited On'
];

/** Anyone who can submit, complete, or approve a renewal may comment —
 *  mirrors offleaseRemarks.service.js's "any desk permission" rule. */
const REMARK_PERMS = ['document', 'renew', 'renewApproval'];

const isMissingSheet = (e) => String(e?.message || '').includes('Unable to parse range');

const pad2 = (n) => String(n).padStart(2, '0');
const dmyTime = (d) => `${safeStr(d)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;

const key = (container, rowNum) =>
  `${safeStr(container).trim().toUpperCase()}::${safeStr(rowNum).trim()}`;

/* ----------------------------------------------------------------- reading */

function _mapRemarkRows(rows) {
  return rows
    .map((r, i) => ({
      id: safeStr(r[0]),
      containerNo: safeStr(r[1]),
      rowNum: safeStr(r[2]),
      html: safeStr(r[3]),
      text: safeStr(r[4]),
      timestamp: safeStr(r[5]),
      enteredBy: safeStr(r[6]),
      editedOn: safeStr(r[7]),
      _rowNum: i + 2
    }))
    .filter((r) => r.containerNo.trim() !== '');
}

/** LIVE read — only the write path (edit/delete) needs this, to resolve the
 *  exact row an action targets (see offleaseRemarks.service.js's identical
 *  readAll/readAllFromMirror split and its doc comment on why). */
async function readAll() {
  try {
    const { rows } = await getSheetData(R_SHEET);
    return _mapRemarkRows(rows);
  } catch (e) {
    if (isMissingSheet(e)) return [];
    throw e;
  }
}

async function readAllFromMirror() {
  const { rows } = await getSheetDataFromMongo(R_SHEET);
  return _mapRemarkRows(rows);
}

const ROWS_CACHE_KEY = 'renew:remark-rows';
const ROWS_TTL_SECONDS = 60;

function invalidateIndex() { cacheRemove(ROWS_CACHE_KEY); }

async function readAllCached() {
  const hit = cacheGet(ROWS_CACHE_KEY);
  if (hit) return hit;
  const rows = await readAllFromMirror();
  cachePut(ROWS_CACHE_KEY, rows, ROWS_TTL_SECONDS);
  return rows;
}

/** Confirms this container+rowNum is actually in the CALLER's own visible
 *  Renew Approval Pending list before showing or accepting a comment on it —
 *  same confidentiality boundary the page itself enforces (sale-person
 *  scoping, via getExpiryDataByFilter), rather than a fresh, separately
 *  maintained access check. A row that has moved on (approved/rejected since)
 *  simply 404s here, same as it would disappear from the page. */
async function assertVisible(containerNo, rowNum, user) {
  const rows = (await getExpiryDataByFilter('approval', user)).data || [];
  const want = key(containerNo, rowNum);
  const hit = rows.some((r) => key(r.row?.[0], r._rowNum) === want);
  if (!hit) throw notFound(`Not found: ${safeStr(containerNo)}`);
}

/** The full thread for one row, newest first. */
export async function getRenewRemarkThread(containerNo, rowNum, user) {
  await assertVisible(containerNo, rowNum, user);
  const k = key(containerNo, rowNum);
  return (await readAllCached())
    .filter((r) => key(r.containerNo, r.rowNum) === k)
    .reverse();
}

/* ----------------------------------------------------------------- writing */

async function assertCanRemark(userEmail) {
  const allowed = await Promise.all(REMARK_PERMS.map((p) => userHasAction(userEmail, p)));
  if (!allowed.some(Boolean)) throw accessDenied();
}

function prepareBody(html) {
  const clean = sanitizeRemarkHtml(html);
  const text = remarkToText(clean);
  if (!text) throw new AppError('Remark cannot be empty');
  return { clean, text };
}

let remarkSeq = 0;
function newRemarkId() {
  remarkSeq = (remarkSeq + 1) % 1000;
  return `R${Date.now().toString(36)}${remarkSeq.toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
}

/* MONGO-FIRST — explicit report 2026-12-09 ("this issue I am facing again
   and again... they should be able to submit the form within a second or
   two and after submitting the form it should get stored in the mongo DB
   and if the sheet API limit is hit then there should be a sync which will
   fill the sheet afterwards... the user should not be able to see this
   error, they can submit and move ahead... whenever sheets API is hit for
   any other feature as well it should add the data afterwards").

   This service is the Renew-side twin of offleaseRemarks.service.js, which
   got exactly this treatment on 2026-11-10 (add) and 2026-11-23
   (edit/delete). All three writes here were missed both times and still
   went straight to live Sheets, so a quota hit surfaced the raw error and
   lost the remark — on the same Renew Approval Pending page whose Approve
   button prompted this report. Mirrored on the proven twin deliberately,
   function for function, so the two stay comparable. */
export async function addRenewRemark({ containerNo, rowNum, html }, userEmail, user) {
  await assertCanRemark(userEmail);
  await assertVisible(containerNo, rowNum, user);

  const container = safeStr(containerNo).trim().toUpperCase();
  if (!container) throw new AppError('Container number is required');

  const { clean, text } = prepareBody(html);
  const id = newRemarkId();
  const row = [id, container, safeStr(rowNum).trim(), clean, text, dmyTime(new Date()), userEmail || '', ''];

  // The mirror is what every reader already reads (readAllFromMirror), so
  // the remark is visible the moment this returns.
  await appendMongoMirrorRow(R_SHEET, row);
  invalidateIndex();
  await enqueueSheetReplay('renewRemarks.addRenewRemarkSheetWrite', [row], { actor: userEmail });

  return {
    message: 'SAVED',
    remark: { id, containerNo: container, rowNum: row[2], html: clean, text, timestamp: row[5], enteredBy: row[6] }
  };
}

/** The outbox replay target for addRenewRemark — the live-Sheets append
 *  only. The Mongo mirror is already written above, so this never touches
 *  Mongo; the scheduled reconcile is what settles any drift between the
 *  mirror's synthetic key and where this append actually lands. */
export async function addRenewRemarkSheetWrite(row) {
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

/** Edit and delete are limited to the remark's own author, plus roles admins
 *  — same reasoning as offleaseRemarks.service.js's identical assertOwns. */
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
 *  (position-keyed row_N, stable even when a later row is soft-deleted) —
 *  what the Mongo-first edit/delete below patch directly, instead of
 *  resolving a live-sheet row number up front. Twin of
 *  offleaseRemarks.service.js's findInMirrorById. */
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
    rowNum: safeStr(entry.row[2]),
    html: safeStr(entry.row[3]),
    text: safeStr(entry.row[4]),
    timestamp: safeStr(entry.row[5]),
    enteredBy: safeStr(entry.row[6]),
    editedOn: safeStr(entry.row[7])
  };
}

// MONGO-FIRST — see addRenewRemark's own doc comment above.
export async function updateRenewRemark(id, html, userEmail) {
  await assertCanRemark(userEmail);
  const { clean, text } = prepareBody(html);

  const hit = await findInMirrorById(id);
  await assertOwns(hit, userEmail);

  const timestamp = dmyTime(new Date());
  // Body columns (D:E, 0-based 3:4) plus the edited stamp (H, 0-based 7) —
  // the original author and creation time are the record, never rewritten.
  await patchMongoMirrorRowByKey(R_SHEET, hit.key, { 3: clean, 4: text, 7: timestamp });
  invalidateIndex();
  await enqueueSheetReplay('renewRemarks.updateRenewRemarkSheetWrite', [id, clean, text, timestamp], { actor: userEmail });

  return { message: 'UPDATED', remark: { ...hit, html: clean, text } };
}

/** The outbox replay target for updateRenewRemark — the live-Sheets write
 *  only. Resolves the row fresh from a live read (findById), because the
 *  live sheet's row numbering is its own and may have shifted since. */
export async function updateRenewRemarkSheetWrite(id, clean, text, timestamp) {
  return withSheetLock(R_SHEET, async () => {
    const hit = await findById(id);
    await updateRange(R_SHEET, `D${hit._rowNum}:E${hit._rowNum}`, [[clean, text]]);
    await updateRange(R_SHEET, `H${hit._rowNum}:H${hit._rowNum}`, [[timestamp]]);
  });
}

// MONGO-FIRST — see addRenewRemark's own doc comment above.
export async function deleteRenewRemark(id, userEmail) {
  await assertCanRemark(userEmail);

  const hit = await findInMirrorById(id);
  await assertOwns(hit, userEmail);

  await softDeleteMongoMirrorByKey(R_SHEET, hit.key);
  invalidateIndex();
  await enqueueSheetReplay('renewRemarks.deleteRenewRemarkSheetWrite', [id], { actor: userEmail });

  return { message: 'DELETED', id: hit.id };
}

/** The outbox replay target for deleteRenewRemark — see
 *  updateRenewRemarkSheetWrite's own comment just above. */
export async function deleteRenewRemarkSheetWrite(id) {
  return withSheetLock(R_SHEET, async () => {
    const hit = await findById(id);
    await deleteRows(R_SHEET, [hit._rowNum]);
  });
}
