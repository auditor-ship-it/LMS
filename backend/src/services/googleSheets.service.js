import { google } from 'googleapis';
import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';
import { touchSource } from '../utils/requestContext.js';
import { getGlobalQuotaLock, tripGlobalQuotaLock } from '../utils/quotaLock.js';
import {
  isCentral, googleDisabled, parseA1, centralGetValues, centralGetSheetData, centralWriteRange,
  centralBatchUpdate, centralAppendRows, centralDeleteRows, centralEnsureHeader, mirrorToCentral, centralHasTab, parseQualifiedRange } from './centralSheets.service.js';

/* DATA_SOURCE=central: every function below serves the central `lease`
   tables instead (centralSheets.service.js) and Google is never called. */

/** Every exported function below that actually calls the Sheets API goes
 *  through this first — the one place that makes "did this request touch
 *  Google Sheets" visible in the terminal, for every domain, migrated or not. */
function logSheetsAccess(operation, sheetName, ssId = env.googleSheetId) {
  touchSource('sheets');
  logger.debug(`[SHEETS] ${operation} | Spreadsheet: ${ssId} | Sheet: ${sheetName}`);
}

/** Same detection errorHandler.js uses for the user-facing 429 message —
 *  duplicated (not imported) to keep this service independent of the
 *  middlewares layer; it's a 2-line check, not worth a shared-utils import. */
function isQuotaError(err) {
  const status = err?.code || err?.response?.status;
  const message = String(err?.message || err?.response?.data?.error?.message || '');
  return status === 429 || /quota exceeded/i.test(message);
}

/**
 * BUG FOUND AND FIXED 2026-12-15 — the reason Sheets->Mongo kept dying.
 *
 * googleapis/gaxios applies NO request timeout by default. A stalled
 * connection to Google therefore never settles, and nothing in this file
 * noticed: withQuotaRetry below is bounded, but only around a promise that
 * is assumed to resolve or reject eventually.
 *
 * sheetsReconcile.job.js awaits these reads inside a cycle guarded by
 * cycleInProgress, reset in a finally. A promise that never settles never
 * reaches that finally, so the flag stays true and EVERY later cron tick
 * returns immediately — the reconcile is dead until the next deploy.
 *
 * Confirmed live: Render up 41 minutes without a restart, exactly one
 * reconcile cycle completed at 11:09, then nothing at all — all 24 sheet
 * mirrors stale, the smallest (1 document) as stale as the largest. Manual
 * sheet edits stopped reaching Mongo entirely. This had been happening for
 * days, each deploy appearing to fix it because the restart cleared the
 * stuck flag.
 *
 * 90s is far longer than the slowest real read here (a few seconds) and
 * well inside the 5-minute cron, so a stall now fails, is logged, and the
 * cycle carries on to the next sheet.
 */
const GOOGLE_HTTP_TIMEOUT_MS = Number(process.env.GOOGLE_HTTP_TIMEOUT_MS) || 90000;
google.options({ timeout: GOOGLE_HTTP_TIMEOUT_MS });

const RETRY_ATTEMPTS = 5;
const RETRY_BASE_MS = 1000;

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

/**
 * Wraps a live Sheets API call with retry + exponential backoff + jitter on
 * quota/429 errors ONLY (every other error — auth, not-found, malformed
 * range — rethrows immediately, no point retrying those). This is the
 * shared Google Cloud project's quota (client-portal/incentive/sales/
 * lease-management all draw from the same service account) — a 429 here
 * usually means another app on the box is mid-burst, not that this specific
 * call is wrong, so backing off and retrying is the correct response rather
 * than failing the user's request outright.
 *
 * Every read AND write in this file goes through this — a write that hits
 * a transient quota wall now self-heals instead of silently never reaching
 * the sheet (the exact "why isn't my entry in the sheet" failure mode).
 *
 * TWO pile-on guards, added 2026-08-26 after a burst of concurrent requests
 * (several browser tabs' worth) each independently ran their own full
 * 5-attempt/~15s retry cycle before any of them reported failure — meaning
 * the burst that exhausted the quota kept hammering it for another 15+
 * seconds afterward, escalating a brief spike into a full lockout:
 *
 *   1. Checked BEFORE every attempt, including the first: if some OTHER
 *      concurrent call has already confirmed the quota is out (the global
 *      lock is active), this one fails immediately with no live call at
 *      all — no point making attempt N+1 against a wall attempt N-from-
 *      another-request already hit moments ago.
 *   2. Tripped the INSTANT this call itself first sees a quota error — not
 *      after all 5 attempts exhaust — so every other concurrent request's
 *      next guard-1 check sees it within milliseconds instead of ~15s later.
 */
/* Exported 2026-10-29 ("why again again this error") so googleDrive.service.js
   can wrap its own live calls (uploadToDrive especially) in the SAME
   retry/backoff/global-lock protection every Sheets call already has. Drive
   and Sheets draw from the same shared Google Cloud project quota (same
   service account — see this function's own doc comment above), but
   uploadToDrive had none of this: a transient quota blip there threw
   straight up and failed the WHOLE Save/Submit instantly, even on the
   already-Mongo-first Renew & Document form — the Sheets WRITE for that form
   no longer needs to be synchronous at all (saveRenewalDraftFast/
   completeDocStageFast, expiry.service.js), but the file upload that runs
   BEFORE either of them is called was still a single unprotected live call. */
export async function withQuotaRetry(label, fn) {
  let lastErr;
  for (let attempt = 1; attempt <= RETRY_ATTEMPTS; attempt++) {
    const lock = getGlobalQuotaLock();
    if (lock) {
      throw lastErr || new Error(`Google Sheets API rate limit was recently hit (${label} skipped — already locked out).`);
    }
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!isQuotaError(err)) throw err;
      tripGlobalQuotaLock();
      if (attempt === RETRY_ATTEMPTS) throw err;
      const delay = RETRY_BASE_MS * 2 ** (attempt - 1) + Math.floor(Math.random() * 300);
      logger.warn(`[SHEETS] Quota hit on ${label} — retrying in ${delay}ms (attempt ${attempt}/${RETRY_ATTEMPTS})`);
      await sleep(delay);
    }
  }
  throw lastErr;
}

const SCOPES = [
  'https://www.googleapis.com/auth/spreadsheets',
  'https://www.googleapis.com/auth/drive'
];

let _authClient = null;
let _sheetsClient = null;

function getAuthClient() {
  if (!_authClient) {
    _authClient = new google.auth.JWT({
      email: env.googleClientEmail,
      key: env.googlePrivateKey,
      scopes: SCOPES
    });
    logger.info('[SYNC] Google Sheets connection established');
  }
  return _authClient;
}

export function getSheetsClient() {
  if (isCentral()) throw googleDisabled('Google Sheets API');
  if (!_sheetsClient) {
    _sheetsClient = google.sheets({ version: 'v4', auth: getAuthClient() });
  }
  return _sheetsClient;
}

export function getDriveAuthClient() {
  if (isCentral()) throw googleDisabled('Google Drive');
  return getAuthClient();
}

export function colLetter(idx0) {
  let n = idx0 + 1;
  let s = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

// Cache of sheetName -> numeric sheetId, per spreadsheet.
const sheetIdCache = new Map();

export async function getSheetId(sheetName, ssId = env.googleSheetId) {
  if (isCentral()) throw googleDisabled('spreadsheets.get (sheet id)');
  const cacheKey = `${ssId}::${sheetName}`;
  if (sheetIdCache.has(cacheKey)) return sheetIdCache.get(cacheKey);
  logSheetsAccess('getSheetId (spreadsheets.get)', sheetName, ssId);
  const sheets = getSheetsClient();
  const meta = await withQuotaRetry('getSheetId', () => sheets.spreadsheets.get({ spreadsheetId: ssId }));
  const sheet = (meta.data.sheets || []).find((s) => s.properties.title === sheetName);
  if (!sheet) throw new Error(`Sheet not found: '${sheetName}'`);
  sheetIdCache.set(cacheKey, sheet.properties.sheetId);
  return sheet.properties.sheetId;
}

export function clearSheetIdCache() {
  sheetIdCache.clear();
}

/**
 * Reads the full used range of a sheet. Returns { headers, rows, values }
 * where `values` is the raw 2D array (headers included as values[0]).
 */
export async function getSheetData(sheetName, ssId = env.googleSheetId, range = 'A1:ZZ') {
  if (isCentral()) return centralGetSheetData(sheetName, ssId, range);
  logSheetsAccess('getSheetData (values.get)', sheetName, ssId);
  const sheets = getSheetsClient();
  const res = await withQuotaRetry(`getSheetData(${sheetName})`, () => sheets.spreadsheets.values.get({
    spreadsheetId: ssId,
    range: `'${sheetName}'!${range}`,
    valueRenderOption: 'UNFORMATTED_VALUE',
    dateTimeRenderOption: 'FORMATTED_STRING'
  }));
  const values = res.data.values || [];
  const headers = values[0] || [];
  const rows = values.slice(1);
  return { headers, rows, values };
}

/**
 * @param renderOption 'UNFORMATTED_VALUE' (default) or 'FORMULA'. FORMULA
 *   returns the cell's formula rather than its result, which is the only way
 *   to recover a link from a =HYPERLINK() cell — values.get otherwise hands
 *   back just the display text. Use it on a narrow range: under FORMULA,
 *   dates come back as serial numbers rather than formatted strings.
 */
export async function getRange(sheetName, a1Range, ssId = env.googleSheetId, renderOption = 'UNFORMATTED_VALUE') {
  // Central holds values, not formulas: a FORMULA read gets the values.
  if (isCentral()) return centralGetValues(sheetName, a1Range, ssId);
  logSheetsAccess(`getRange (values.get ${a1Range})`, sheetName, ssId);
  const sheets = getSheetsClient();
  const res = await withQuotaRetry(`getRange(${sheetName})`, () => sheets.spreadsheets.values.get({
    spreadsheetId: ssId,
    range: `'${sheetName}'!${a1Range}`,
    valueRenderOption: renderOption,
    dateTimeRenderOption: 'FORMATTED_STRING'
  }));
  return res.data.values || [];
}

const dual = (label, tab, ssId, fn) => mirrorToCentral(label + ' ' + tab, async () => { if (centralHasTab(tab, ssId)) await fn(); });

export async function appendRow(sheetName, rowArray, ssId = env.googleSheetId) {
  if (isCentral()) return { rowNum: await centralAppendRows(sheetName, [rowArray], ssId) };
  logSheetsAccess('appendRow (values.append)', sheetName, ssId);
  const sheets = getSheetsClient();
  const res = await withQuotaRetry(`appendRow(${sheetName})`, () => sheets.spreadsheets.values.append({
    spreadsheetId: ssId,
    range: `'${sheetName}'!A1`,
    valueInputOption: 'USER_ENTERED',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: [rowArray] }
  }));
  const updatedRange = res.data.updates?.updatedRange || '';
  const m = updatedRange.match(/![A-Z]+(\d+):/);
  const rowNum = m ? Number(m[1]) : null;
  dual('appendRow', sheetName, ssId, () => (rowNum ? centralWriteRange(sheetName, rowNum, 0, [rowArray], ssId) : centralAppendRows(sheetName, [rowArray], ssId)));
  return { rowNum };
}

export async function appendRows(sheetName, rows2D, ssId = env.googleSheetId) {
  if (isCentral()) { await centralAppendRows(sheetName, rows2D || [], ssId); return; }
  logSheetsAccess(`appendRows (values.append x${rows2D?.length || 0})`, sheetName, ssId);
  const sheets = getSheetsClient();
  const res = await withQuotaRetry(`appendRows(${sheetName})`, () => sheets.spreadsheets.values.append({
    spreadsheetId: ssId,
    range: `'${sheetName}'!A1`,
    valueInputOption: 'USER_ENTERED',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: rows2D }
  }));
  const first = Number(((res?.data?.updates?.updatedRange || '').match(/![A-Z]+(d+):/) || [])[1]) || null;
  dual('appendRows', sheetName, ssId, () => (first ? centralWriteRange(sheetName, first, 0, rows2D || [], ssId) : centralAppendRows(sheetName, rows2D || [], ssId)));
}

/** 1-based row number, full row overwrite starting at column A. */
export async function updateRow(sheetName, rowNum, rowArray, ssId = env.googleSheetId) {
  if (isCentral()) return centralWriteRange(sheetName, rowNum, 0, [rowArray], ssId);
  logSheetsAccess(`updateRow (values.update row ${rowNum})`, sheetName, ssId);
  const sheets = getSheetsClient();
  const endCol = colLetter(Math.max(rowArray.length - 1, 0));
  await withQuotaRetry(`updateRow(${sheetName})`, () => sheets.spreadsheets.values.update({
    spreadsheetId: ssId,
    range: `'${sheetName}'!A${rowNum}:${endCol}${rowNum}`,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: [rowArray] }
  }));
  dual('updateRow', sheetName, ssId, () => centralWriteRange(sheetName, rowNum, 0, [rowArray], ssId));
}

/** 1-based row number, 0-based column index. */
export async function updateCell(sheetName, rowNum, col0, value, ssId = env.googleSheetId) {
  if (isCentral()) return centralWriteRange(sheetName, rowNum, col0, [[value]], ssId);
  logSheetsAccess(`updateCell (values.update row ${rowNum} col ${colLetter(col0)})`, sheetName, ssId);
  const sheets = getSheetsClient();
  const col = colLetter(col0);
  await withQuotaRetry(`updateCell(${sheetName})`, () => sheets.spreadsheets.values.update({
    spreadsheetId: ssId,
    range: `'${sheetName}'!${col}${rowNum}`,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: [[value]] }
  }));
  dual('updateCell', sheetName, ssId, () => centralWriteRange(sheetName, rowNum, col0, [[value]], ssId));
}

/**
 * Widens a sheet's grid so it has at least `minCols` columns.
 *
 * The values API cannot write outside the existing grid — it fails with
 * "Range (...) exceeds grid limits" rather than growing the sheet. Anything
 * that appends new columns has to call this first.
 *
 * No-ops when the grid is already wide enough, so it is safe to call on every
 * pass. Returns the number of columns added.
 */
export async function ensureColumnCount(sheetName, minCols, ssId = env.googleSheetId) {
  if (isCentral()) return 0; // central rows have no grid limit
  const sheets = getSheetsClient();
  const meta = await withQuotaRetry(`ensureColumnCount.get(${sheetName})`, () => sheets.spreadsheets.get({
    spreadsheetId: ssId,
    fields: 'sheets(properties(sheetId,title,gridProperties(columnCount)))'
  }));
  const sheet = (meta.data.sheets || []).find((s) => s.properties.title === sheetName);
  if (!sheet) throw new Error(`Sheet not found: '${sheetName}'`);

  const current = sheet.properties.gridProperties?.columnCount ?? 0;
  if (current >= minCols) return 0;

  const add = minCols - current;
  logSheetsAccess(`ensureColumnCount (+${add} cols -> ${minCols})`, sheetName, ssId);
  await withQuotaRetry(`ensureColumnCount.append(${sheetName})`, () => sheets.spreadsheets.batchUpdate({
    spreadsheetId: ssId,
    requestBody: {
      requests: [{
        appendDimension: { sheetId: sheet.properties.sheetId, dimension: 'COLUMNS', length: add }
      }]
    }
  }));
  return add;
}

export async function updateRange(sheetName, a1Range, values2D, ssId = env.googleSheetId) {
  if (isCentral()) { const b = parseA1(a1Range); return centralWriteRange(sheetName, b.r0 + 1, b.c0, values2D, ssId); }
  logSheetsAccess(`updateRange (values.update ${a1Range})`, sheetName, ssId);
  const sheets = getSheetsClient();
  await withQuotaRetry(`updateRange(${sheetName})`, () => sheets.spreadsheets.values.update({
    spreadsheetId: ssId,
    range: `'${sheetName}'!${a1Range}`,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: values2D }
  }));
  dual('updateRange', sheetName, ssId, () => { const b = parseA1(a1Range); return centralWriteRange(sheetName, b.r0 + 1, b.c0, values2D, ssId); });
}

export async function batchUpdateValues(updates, ssId = env.googleSheetId) {
  if (isCentral()) return centralBatchUpdate(updates, ssId);
  // updates: [{ range: "'Sheet'!A2:B2", values: [[...]] }, ...]
  const sheetNames = [...new Set((updates || []).map((u) => (u.range.match(/^'([^']+)'/) || [])[1] || '?'))].join(', ');
  logSheetsAccess(`batchUpdateValues (values.batchUpdate x${updates?.length || 0})`, sheetNames, ssId);
  const sheets = getSheetsClient();
  await withQuotaRetry(`batchUpdateValues(${sheetNames})`, () => sheets.spreadsheets.values.batchUpdate({
    spreadsheetId: ssId,
    requestBody: { valueInputOption: 'USER_ENTERED', data: updates }
  }));
  for (const u of updates || []) {
    const p = parseQualifiedRange(u.range);
    if (p) dual('batchUpdateValues', p.tab, ssId, () => centralWriteRange(p.tab, p.startRow, p.startCol, u.values, ssId));
  }
}

/** Deletes 1-based row numbers (any order/duplicates handled), batched, highest-first so indices stay valid. */
export async function deleteRows(sheetName, rowNums, ssId = env.googleSheetId) {
  if (!rowNums || !rowNums.length) return;
  if (isCentral()) return centralDeleteRows(sheetName, rowNums, ssId);
  logSheetsAccess(`deleteRows (batchUpdate x${rowNums.length})`, sheetName, ssId);
  const sheetId = await getSheetId(sheetName, ssId);
  const uniqueSorted = [...new Set(rowNums)].sort((a, b) => b - a);
  const sheets = getSheetsClient();
  const requests = uniqueSorted.map((rowNum) => ({
    deleteDimension: {
      range: {
        sheetId,
        dimension: 'ROWS',
        startIndex: rowNum - 1,
        endIndex: rowNum
      }
    }
  }));
  await withQuotaRetry(`deleteRows(${sheetName})`, () => sheets.spreadsheets.batchUpdate({
    spreadsheetId: ssId,
    requestBody: { requests }
  }));
  dual('deleteRows', sheetName, ssId, () => centralDeleteRows(sheetName, rowNums, ssId));
}

export async function deleteSheetIfExists(sheetName, ssId = env.googleSheetId) {
  if (isCentral()) { logger.warn(`[CENTRAL] deleteSheetIfExists('${sheetName}') ignored — central mode never drops tabs`); return; }
  logSheetsAccess('deleteSheetIfExists (spreadsheets.get)', sheetName, ssId);
  const sheets = getSheetsClient();
  const meta = await withQuotaRetry(`deleteSheetIfExists.get(${sheetName})`, () => sheets.spreadsheets.get({ spreadsheetId: ssId }));
  const sheet = (meta.data.sheets || []).find((s) => s.properties.title === sheetName);
  if (!sheet) return;
  await withQuotaRetry(`deleteSheetIfExists.delete(${sheetName})`, () => sheets.spreadsheets.batchUpdate({
    spreadsheetId: ssId,
    requestBody: { requests: [{ deleteSheet: { sheetId: sheet.properties.sheetId } }] }
  }));
  clearSheetIdCache();
}

export async function insertSheetIfMissing(sheetName, headerRow, ssId = env.googleSheetId) {
  if (isCentral()) return centralEnsureHeader(sheetName, headerRow, ssId); // never creates a tab
  logSheetsAccess('insertSheetIfMissing (spreadsheets.get)', sheetName, ssId);
  const sheets = getSheetsClient();
  const meta = await withQuotaRetry(`insertSheetIfMissing.get(${sheetName})`, () => sheets.spreadsheets.get({ spreadsheetId: ssId }));
  const exists = (meta.data.sheets || []).some((s) => s.properties.title === sheetName);
  if (exists) return;
  await withQuotaRetry(`insertSheetIfMissing.add(${sheetName})`, () => sheets.spreadsheets.batchUpdate({
    spreadsheetId: ssId,
    requestBody: { requests: [{ addSheet: { properties: { title: sheetName } } }] }
  }));
  clearSheetIdCache();
  if (headerRow && headerRow.length) {
    await updateRow(sheetName, 1, headerRow, ssId);
  }
}

/** Case-insensitive header lookup: returns 0-based column index or -1. */
export function findColByHeader(headers, name) {
  const target = String(name).trim().toLowerCase();
  return headers.findIndex((h) => String(h || '').trim().toLowerCase() === target);
}

/** Finds the first header matching any of several candidate names (case-insensitive substring). */
export function findColByHeaderPatterns(headers, patterns) {
  const lc = headers.map((h) => String(h || '').trim().toLowerCase());
  for (const p of patterns) {
    const idx = lc.findIndex((h) => h.indexOf(String(p).toLowerCase()) !== -1);
    if (idx !== -1) return idx;
  }
  return -1;
}
