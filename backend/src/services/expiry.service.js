/**
 * Port of LMS.js lines 1358-1489 (Lease Expiry / Renewal "Documents" stage)
 * plus completeDocStage (LMS.js lines 5892-5985), which is the "Complete
 * Document Stage" action of the full lease-renewal workflow and belongs to
 * this same domain.
 *
 * Functions ported here:
 *   getExpiryDataByFilter, uploadAndSaveDeployedDocument, completeDocumentStage,
 *   saveExpiryAction, completeDocStage.
 *
 * DEPENDENCY NOTE: getExpiryDataByFilter calls _expiryOrderNoMap() (LMS.js
 * line 1025, just above this file's assigned range) and completeDocStage
 * calls _deployedClientName() (LMS.js line 681, well before this file's
 * assigned range). Those helpers are ported here too (faithfully, from the
 * original bodies) purely as dependencies so the in-range functions behave
 * identically — they were not otherwise assigned to this porting pass. If
 * another agent also ports the ranges that originally own them,
 * reconcile/dedupe against this copy.
 *
 * SHEETS-FIRST (reverted 2026-08-21). saveExpiryAction / completeDocStage
 * were briefly converted to the Mongo-first writeThrough pattern the same
 * day, then reverted at the user's explicit request: manual edits made
 * directly in the spreadsheet need to be visible to every reader
 * immediately, not after the next 5-minute reconcile cycle, so Sheets is
 * the read/write source of truth app-wide again and Mongo is kept as a
 * best-effort backup mirror via patchMongoMirrorRow.
 *
 * _normKey / _splitContainers: billing.service.js (the Collections domain)
 * normally owns these, but this standalone backend doesn't have that file —
 * they're just re-exports of utils/normalize.js's normKey/splitContainers
 * there, so import directly from normalize.js instead.
 */
import { ObjectId } from 'mongodb';
import { isCentral } from './centralSheets.service.js';
import {
  getSheetData,
  getRange,
  updateCell,
  updateRange,
  batchUpdateValues,
  appendRow,
  insertSheetIfMissing,
  colLetter,
  ensureColumnCount
} from './googleSheets.service.js';
import { patchMongoMirrorRow, getSheetDataFromMongo, getMongoRowsWithKeys, appendMongoMirrorRow } from './mongoSheetData.service.js';
import { getCollection } from './mongo.service.js';
import { enqueueSheetReplay } from './outbox.service.js';
import { uploadToDrive, extractFileId, deleteFromDrive } from './googleDrive.service.js';
import { safeStr, buildDisplayRow, parseDate, formatDateVal, dmyTime } from '../utils/format.js';
import { withSheetLock } from '../utils/sheetMutex.js';
import { checkActionPermission } from './permissions.service.js';
import { AppError, notFound } from '../utils/AppError.js';
import { SHEETS } from '../config/sheets.config.js';
import { cacheGetOrLoad, cacheRemove, cacheRemoveByPrefix } from '../utils/memoryCache.js';
import { normKey as _normKey, splitContainers as _splitContainers } from '../utils/normalize.js';
import { salePersonScopeFor, matchesSalePersonScope, canonicalSalePersonName, emailForSalePerson } from './salePersonAccess.service.js';
import { getSalePersonResolver } from './salesCrmLeads.service.js';
import { sendMail } from './email.service.js';
import { sendExpiryDecisionNotice } from './expiryDecisionNotice.service.js';
import { addPoAgreementHistoryEntry, getPoAgreementHistoryByContainer } from './poAgreementHistory.service.js';

/* =============================================
   getExpiryDataByFilter — LMS.js 1358-1406
============================================= */

/** Pads a row (or header row) to exactly `len` cells — Sheets API trims
 * trailing blank cells per-row, but the original Apps Script getValues()
 * range reads always return a fixed width. */
function padRow(row, len) {
  const out = row ? row.slice(0, len) : [];
  while (out.length < len) out.push('');
  return out;
}

/** "YYYY-MM-DD" from a Date's own local y/m/d fields — never
 *  date.toISOString(), which converts to UTC first and can shift the
 *  calendar date by one depending on the server's timezone. */
function _toLocalIsoDate(date) {
  const y = date.getFullYear(), m = String(date.getMonth() + 1).padStart(2, '0'), d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** Sheet cell (DD-MM-YYYY, a Sheets serial, or similar — whatever parseDate
 *  accepts) -> "YYYY-MM-DD", or null. poAgreementHistory.service.js (and the
 *  frontend reading it) expect plain ISO date strings, same shape the Add
 *  Period form's own <input type="date"> sends. */
function _cellToIso(v) {
  const d = parseDate(v);
  return d ? _toLocalIsoDate(d) : null;
}

/** First column whose header exactly matches one of `names` (case/space
 *  insensitive), or -1. Located by header rather than hardcoded index: this
 *  sheet has had columns inserted/removed by hand before (see the Off-Lease
 *  Tracking drift elsewhere in this codebase), and a positional read would
 *  silently use the wrong column instead of failing loudly. */
export function findHeaderCol(headers, ...names) {
  for (let h = 0; h < headers.length; h++) {
    const hd = String(headers[h] || '').trim().toLowerCase();
    if (names.includes(hd)) return h;
  }
  return -1;
}

/**
 * Container -> Order No map (LMS.js line 1025, _expiryOrderNoMap).
 * Ported here as a dependency of getExpiryDataByFilter — see file header note.
 */
const EXPIRY_ORDER_SOURCES = [SHEETS.OPERATION, SHEETS.NEW_LEASE]; // priority order
const EXPIRY_ORDMAP_CACHE_KEY = 'expiry_ordmap_v1';
const EXPIRY_ORDMAP_TTL_SECS = 300;

const _normClient = (v) => safeStr(v).trim().toLowerCase();

/* External FMS workbook's STAGE-9 tab — checked FIRST, ahead of this app's
   own Operation sheet/New Lease. Explicit request 2026-09-24, confirmed live
   on CRIU4025277: Operation sheet said OR251, but STAGE-9 carries its OWN
   "Lease" movement row for the exact same container + exact same client
   ("Orbicular Pharmaceutical Technologies Pvt Ltd") reading OR419 instead —
   two systems disagreeing on the same container's real order number.
   STAGE-9 is treated as the more authoritative one: it's Movement-Type-
   scoped ("Lease" only, so an Offlease/Sale/Internal Movement row for a
   reused container number can never leak in — the exact class of bug
   getDeliveredKeys/matchByContainer elsewhere in this app already guards
   against), whereas Operation sheet's own "Order No." column has no such
   scoping and can drift when the sheet is edited by hand. Column indices
   match stage8.service.js's own S9 map (ORDER_RECEIVED=1, MOVEMENT_TYPE=29,
   CONTAINER=31, CLIENT=36) — kept as literals here rather than importing
   that file's private constant, since this reads STAGE-9 for a completely
   unrelated purpose (Order No, not FMS movement/transport matching). */
const STAGE9_LEASE_ORDER = { ORDER_RECEIVED: 1, MOVEMENT_TYPE: 29, CONTAINER: 31, CLIENT: 36 };

export async function _expiryOrderNoMap() {
  // cacheGetOrLoad: this reads several sheets and is called on every Lease
  // Expiry page load — several tabs/users opening it in the same moment
  // used to mean that many independent copies of both reads.
  return cacheGetOrLoad(EXPIRY_ORDMAP_CACHE_KEY, EXPIRY_ORDMAP_TTL_SECS, async () => {
    /* BUG FOUND AND FIXED 2026-09-24, same day this STAGE-9 source was
       added: STAGE-9's `s9Map`/`s9ByClient` are kept SEPARATE from
       Operation-sheet's `map`/`byClient` (not merged into one shared pair)
       and checked in full — container-only included — before falling back
       to Operation sheet at all. Confirmed live on SZLU9909636: STAGE-9's
       own Lease row spells the client "LAURUS LABS LIMITED", Operation
       sheet spells the SAME real client "Laurus Labs Limited Unit 4" — two
       different strings for one client. A single shared byClient map let
       Operation sheet's differently-spelled entry (OR448) answer the
       client-specific lookup first, even though STAGE-9 (OR451) had a
       perfectly good CONTAINER-level match — client-spelling drift between
       two systems must never let the lower-priority source win just
       because it happened to also have that exact spelling on file. */
    const s9Map = {};      // container-only key -> Order No, STAGE-9 (Lease) only
    const s9ByClient = {}; // "containerKey::clientName" -> Order No, STAGE-9 (Lease) only
    const map = {};        // container-only key -> Order No, Operation sheet/New Lease
    const byClient = {};   // "containerKey::clientName" -> Order No, Operation sheet/New Lease

    try {
      const { rows } = await getSheetDataFromMongo(SHEETS.FMS_STAGE9);
      for (const row of rows) {
        if (safeStr(row[STAGE9_LEASE_ORDER.MOVEMENT_TYPE]).trim().toLowerCase() !== 'lease') continue;
        const o = safeStr(row[STAGE9_LEASE_ORDER.ORDER_RECEIVED]).trim();
        if (!o) continue;
        const client = _normClient(row[STAGE9_LEASE_ORDER.CLIENT]);
        for (const part of _splitContainers(row[STAGE9_LEASE_ORDER.CONTAINER])) {
          const k = _normKey(part);
          if (!k) continue;
          if (!s9Map[k]) s9Map[k] = o;
          if (client) {
            const ck = `${k}::${client}`;
            if (!s9ByClient[ck]) s9ByClient[ck] = o;
          }
        }
      }
    } catch (e) { /* never break the expiry screen — falls through to Operation sheet/New Lease below */ }

    for (const sheetName of EXPIRY_ORDER_SOURCES) {
      try {
        // Read-only map-building, no write ever derives a row number from
        // this read — safe to serve from the Mongo mirror.
        const { headers, rows } = await getSheetDataFromMongo(sheetName);
        if (!rows.length) continue;
        let ordCol = 3; // fallback: col D
        for (let h = 0; h < headers.length; h++) {
          const hd = String(headers[h] || '').trim().toLowerCase();
          if (hd.indexOf('order') !== -1 && hd.indexOf('no') !== -1) { ordCol = h; break; }
        }
        /* Added 2026-09-08 — a container number is not unique across lease
           cycles (confirmed live: CRIU4025507 leased first to Shree Agency
           (OR482), later to KPN Farm Fresh Pvt Ltd (OR524)); the container-
           only map below picks whichever row it reads FIRST for that
           container and never corrects it for a later cycle's different
           client, showing the wrong Order No forever once superseded. */
        let clientCol = -1;
        for (let h = 0; h < headers.length; h++) {
          const hd = String(headers[h] || '').trim().toLowerCase();
          if (hd.indexOf('client name') !== -1 || hd.indexOf('customer name') !== -1) { clientCol = h; break; }
        }
        for (const row of rows) {
          const o = safeStr(row[ordCol]).trim();
          if (!o) continue;
          const client = clientCol >= 0 ? _normClient(row[clientCol]) : '';
          const parts = _splitContainers(row[0]);
          for (const part of parts) {
            const k = _normKey(part);
            if (!k) continue;
            if (!map[k]) map[k] = o; // first non-blank wins within this tier -> Operation sheet takes priority over New Lease
            if (client) {
              const ck = `${k}::${client}`;
              if (!byClient[ck]) byClient[ck] = o;
            }
          }
        }
      } catch (e) { /* never break the expiry screen */ }
    }
    return { map, byClient, s9Map, s9ByClient };
  });
}

/** Order No for one container, disambiguated by client when the container
 *  number has been leased to more than one client over time — falls back to
 *  the plain container-only map when no client-specific entry exists (the
 *  overwhelming majority of containers, never reused). `clientName` is the
 *  DISPLAYED client for the row being built, not necessarily the sheet's own
 *  raw cell — same value the row shows everywhere else, so the Order No
 *  always matches what the rest of the row says.
 *
 * STAGE-9 (Lease-scoped, `s9Map`/`s9ByClient`) is checked FULLY — client
 * match, then container-only — before ANY Operation-sheet-sourced value, not
 * merged into the same byClient map. See _expiryOrderNoMap's own doc comment
 * for the exact bug (client-name spelling drift between the two systems)
 * this ordering fixes. */
export function _resolveOrderNo(ordMap, containerNo, clientName) {
  const k = _normKey(containerNo);
  if (!k) return '';
  const client = _normClient(clientName);
  if (client && ordMap.s9ByClient[`${k}::${client}`]) return ordMap.s9ByClient[`${k}::${client}`];
  if (ordMap.s9Map[k]) return ordMap.s9Map[k];
  if (client) {
    const viaClient = ordMap.byClient[`${k}::${client}`];
    if (viaClient) return viaClient;
  }
  return ordMap.map[k] || '';
}

const AGREEMENT_START_CACHE_KEY = 'agreement_start_map_v1';
const AGREEMENT_START_TTL_SECS = 300;

/**
 * Order No -> Agreement START date ("YYYY-MM-DD"), for the PO & Agreement
 * Tracker's coverage bar — explicit request 2026-10-16. The Deployed sheet
 * only ever tracked Agreement VALID UPTO (the expiry end), never when the
 * agreement actually started; this is sourced from "New lease reff"'s own
 * "Agreement Date" column instead (col N, index 13 — confirmed start/signing
 * date, not another expiry field, by its header match requiring "date" or
 * "valid" alongside "agreement"), keyed by Order No (col D, index 3) — same
 * sheet/columns verify.service.js's own agrMap already reads for Verify
 * Lease, same reasoning, independent read here rather than a cross-file
 * import (that map is scoped to verify.service.js's own request lifecycle).
 * No equivalent PO start date exists anywhere in this system — PO has no
 * entry in this map and the Tracker falls back to a single-day marker for
 * it, not a bar.
 */
export async function _agreementStartDateMap() {
  return cacheGetOrLoad(AGREEMENT_START_CACHE_KEY, AGREEMENT_START_TTL_SECS, async () => {
    const map = {};
    try {
      const { rows } = await getSheetDataFromMongo(SHEETS.NEW_LEASE_REFF);
      for (const raw of rows) {
        const r = padRow(raw, 15);
        const orderNo = safeStr(r[3]).trim(); // D = Order No
        if (!orderNo || map[orderNo]) continue; // first non-blank wins, same convention as _expiryOrderNoMap
        const d = parseDate(r[13]); // N = Agreement Date
        if (d) map[orderNo] = _toLocalIsoDate(d);
      }
    } catch (e) { /* never break the tracker page — falls back to no bar for every row */ }
    return map;
  });
}

const STAGE1_ADDRESS_CACHE_KEY = 'stage1_address_map_v1';
const STAGE1_ADDRESS_TTL_SECS = 300;

/**
 * Order No -> { billingAddress, dispatchAddress }, from the Stage 1 sales
 * order-intake form (SHEETS.STAGE1_ORDER_FORM — already mirrored into Mongo,
 * see mongoSheetMapping.js's own entry for it). Explicit request 2026-11-18
 * (pointed at this exact sheet's external-workbook URL, gid 914322806,
 * tab "STAGE1" — confirmed live via spreadsheets.get to be the SAME form
 * data this app already mirrors under SHEETS.STAGE1_ORDER_FORM: identical
 * header row, col 3 "Order Received Number", col 44 "Billing Address", col
 * 47 "Dispatch Address" — so this reads the existing mirror rather than
 * adding a second, redundant external-sheet sync for data already flowing
 * in). Same "first non-blank wins" convention as _agreementStartDateMap
 * above, keyed by the exact Order No string, untrimmed case (Order Nos are
 * written consistently uppercase at source, same as every other Order No
 * join in this file).
 */
export async function _stage1AddressMap() {
  return cacheGetOrLoad(STAGE1_ADDRESS_CACHE_KEY, STAGE1_ADDRESS_TTL_SECS, async () => {
    const map = {};
    try {
      const { rows } = await getSheetDataFromMongo(SHEETS.STAGE1_ORDER_FORM);
      for (const row of rows) {
        const orderNo = safeStr(row[3]).trim(); // Order Received Number
        if (!orderNo || map[orderNo]) continue; // first non-blank wins
        const billingAddress = safeStr(row[44]).trim();
        const dispatchAddress = safeStr(row[47]).trim();
        if (billingAddress || dispatchAddress) map[orderNo] = { billingAddress, dispatchAddress };
      }
    } catch (e) { /* never break Deployed Summary — falls back to blank for every row */ }
    return map;
  });
}

export const DEPLOYED_RAW_CACHE_KEY = 'deployed_raw_v1';
const DEPLOYED_RAW_TTL_SECS = 30;

/* Lease Expiry free-text notes live in Deployed column AI (0-based index 34).
 * Explicitly NOT AE (30) — that is "Renewal History Dates" and was briefly
 * mis-read as remarks (showed dates like 01-09-2026). Also not AD (29)
 * "Remarks", which belongs to Renew & Document. */
export const EXPIRY_REMARK_COL = 34; // AI
export const EXPIRY_REMARK_HEADER = 'Expiry Remarks';

function findExpiryRemarkCol(headers) {
  /* Dedicated names first (anywhere on the sheet). */
  const byName = findHeaderCol(headers, 'expiry remarks', 'lease expiry remarks', 'expiry comment');
  if (byName >= 0) return byName;
  /* Sheet column AI may already be labelled plain "Remarks" (confirmed live
     header[34] === "Remarks "). Only accept that on AI — never AD (29), which
     is Renew & Document's own Remarks column. Never fall back to AE (30)
     Renewal History Dates. */
  const aiHdr = String(headers[EXPIRY_REMARK_COL] || '').trim().toLowerCase();
  if (aiHdr === 'remarks' || aiHdr === 'expiry remarks') return EXPIRY_REMARK_COL;
  return -1;
}

/** The Deployed sheet's raw values, shared across every filterType and
 *  every caller — added 2026-08-26. My Task calls this function twice in
 *  one load ('pending' then 'documents'), each of which used to
 *  independently re-read the same sheet; callers filter/scope on top of
 *  this shared raw data, so caching it here costs nothing in correctness
 *  (nothing user-specific lives in the cache — scoping still happens fresh,
 *  per call, below) while cutting real duplicate reads. degradeOnError:
 *  a quota hit serves the last successful read instead of a hard failure —
 *  this is Lease Expiry's core data, worth a stale screen over a broken one. */
export async function _deployedRawValues() {
  return cacheGetOrLoad(DEPLOYED_RAW_CACHE_KEY, DEPLOYED_RAW_TTL_SECS, async () => {
    // Read-only display source (Lease Expiry / Deployed Summary / Detail /
    // My Task) — the write paths below (saveExpiryAction, completeDocStage,
    // completeDocumentStage) always re-read this sheet LIVE and re-resolve
    // their target row fresh, so this cached/Mongo copy never feeds a write.
    const { values } = await getSheetDataFromMongo(SHEETS.DEPLOYED);
    return { values };
  }, { degradeOnError: true });
}

/** Lower-cased alphanumerics only — the Tracker is typed by hand, so the
 *  same client reaches it as "Sai Life Science", "SAI LIFE SCIENCE" or
 *  "Sai Life Sciences Ltd." on different rows. */
const _nameKey = (v) => safeStr(v).toLowerCase().replace(/[^a-z0-9]/g, '');

/** Tolerant client comparison: exact after normalising, or either name
 *  contained in the other (so "ITC Ltd" matches "ITC Ltd Food Division").
 *  Deliberately NOT the fuzzy edit-distance match stage8.service.js uses —
 *  this decides which client's PO document a reviewer is shown, so a near
 *  miss must fail rather than guess. Short keys are rejected outright: a
 *  3-character name would be "contained in" almost anything. */
function _clientNamesAgree(a, b) {
  const x = _nameKey(a);
  const y = _nameKey(b);
  if (!x || !y) return false;
  if (x === y) return true;
  if (Math.min(x.length, y.length) < 5) return false;
  return x.includes(y) || y.includes(x);
}

/**
 * This container's PO & Agreement Tracker periods for THIS client, newest
 * coverage first. See the poAgrByContainer load in getExpiryDataByFilter
 * for why this join exists at all.
 *
 * Sorted by end date descending, with undated entries last rather than
 * dropped — a backfilled row with a missing end date is still a real
 * document somebody uploaded, and hiding it would recreate the very gap
 * the Tracker was built to close.
 */
function _trackerEntriesFor(byContainer, containerNo, clientName) {
  if (!byContainer) return [];
  const entries = byContainer.get(safeStr(containerNo).trim().toUpperCase());
  if (!entries?.length) return [];
  return entries
    .filter((e) => _clientNamesAgree(e.clientName, clientName))
    .map((e) => ({
      type: e.type,
      isPo: safeStr(e.type).trim().toLowerCase() === 'po',
      poNo: e.poNo,
      startDate: e.startDate,
      endDate: e.endDate,
      fileUrl: e.fileUrl,
      enteredBy: e.enteredBy,
      timestamp: e.timestamp
    }))
    .sort((a, b) => {
      const da = parseDate(a.endDate);
      const db = parseDate(b.endDate);
      if (da && db) return db - da;
      if (da) return -1;
      if (db) return 1;
      return 0;
    });
}

export async function getExpiryDataByFilter(filterType, user) {
  const { values, _stale, _staleSince } = await _deployedRawValues();
  if (values.length < 2) return { headers: [], data: [], validColIdx: -1 };

  const readWidth = Math.max(values[0]?.length || 0, 39);
  const allHeaders = padRow(values[0], readWidth);
  const allRows = values.slice(1).map((r) => padRow(r, readWidth));
  const expiryRemarkCol = findExpiryRemarkCol(allHeaders);
  // Real Agreement/PO file + PO No columns, resolved once here (same helper
  // every other Agreement/PO PDF reader in this app uses) — only actually
  // read below for filterType 'pending' (the PO & Agreement Tracker page's
  // click-through detail), but cheap enough to resolve unconditionally.
  const { agrCol: _poAgrCol, poCol: _poPoCol, poPdfCol: _poPoPdfCol, cycleCol: _poCycleCol } = _resolveRenewalColumns(allHeaders);

  let colIdx = -1;
  for (let h = 0; h <= 14; h++) {
    if (allHeaders[h] && String(allHeaders[h]).toLowerCase().indexOf('valid') !== -1) { colIdx = h; break; }
  }
  if (colIdx === -1) return { headers: allHeaders.slice(0, 15), data: [], validColIdx: -1 };

  /* PO Validity — a SECOND, independent expiry date (col M, "PO Validity").
     The header loop above matches the FIRST column containing "valid" and
     stops there (Agreement Valid Upto, col H) — PO Validity contains "valid"
     too but was never reached, so a container whose PO was about to lapse
     while its agreement still had months left showed as "Safe" instead of
     due for renewal. Searched separately, by a name that can't collide with
     the agreement column. */
  let poValidIdx = -1;
  for (let h = 0; h <= 14; h++) {
    const hd = String(allHeaders[h] || '').trim().toLowerCase();
    if (hd.indexOf('po') !== -1 && hd.indexOf('valid') !== -1) { poValidIdx = h; break; }
  }

  /* USER-WISE VISIBILITY. `user` is req.user — the identity requireAuth
   * resolved from the bearer token, never a frontend-supplied name/email/id.
   * A scoped caller (see salePersonAccess.service.js) only ever gets rows
   * whose "Sale Person" cell is theirs; everyone else (admins, and anyone
   * with no mapped Sale Person identity) is unaffected — same list as before
   * this feature existed.
   *
   * Located by header, not hardcoded to its current index 9 — see
   * findHeaderCol above. */
  const salePersonScope = await salePersonScopeFor(user);
  const salePersonCol = findHeaderCol(allHeaders, 'sale person');
  if (salePersonScope && salePersonCol === -1) {
    /* The column could not be located — fail CLOSED (show nothing) rather
       than fail open (show everyone's records) for a scoped user. This is a
       confidentiality feature: an empty list reads as a bug to report, which
       is the safe failure; a leaked list is not. Unscoped callers (the
       overwhelming majority) are entirely unaffected by this branch. */
    console.error('[EXPIRY-ACCESS] "Sale Person" column not found — showing nothing to a scoped user rather than everyone.');
    return { headers: allHeaders.slice(0, 15), data: [], validColIdx: (colIdx >= 1 ? colIdx + 1 : colIdx) };
  }

  /* ★ LIVE SALE PERSON. The sheet's own "Sale Person" cell is a stale copy —
     when an admin reassigns a company to another salesperson, that happens in
     the Sales CRM and the sheet is never updated. Resolve each row's owner
     from the CRM's existing_leads collection instead, keyed by Customer Name
     (salesCrmLeads.service.js — READ-ONLY; this app never reassigns anyone).
     A company the CRM doesn't know keeps the sheet value, so the column can
     never go blank, and a CRM outage degrades to exactly today's behaviour. */
  const customerCol = findHeaderCol(allHeaders, 'customer name', 'client name');
  const resolveSalePerson = await getSalePersonResolver();
  const liveSalePerson = (row) => {
    if (salePersonCol === -1) return '';
    const sheetValue = safeStr(row[salePersonCol]);
    const raw = customerCol === -1 ? sheetValue : (resolveSalePerson(row[customerCol]) || sheetValue);
    /* canonicalSalePersonName: the sheet/CRM carry more than one spelling
       for the same desk (e.g. "Sagar" and "Sagar-A") — normalize to the
       one business name that should ever be shown, so the same person's
       rows don't display under two different names depending on which
       source (CRM vs. sheet) happened to answer for that row. Applied here
       so filtering below and the value spliced into the display row are
       always the SAME canonical name. */
    return canonicalSalePersonName(raw);
  };

  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const ordMap = await _expiryOrderNoMap(); // ★ Order No joined by container

  /* PO & Agreement Tracker join — explicit request 2026-12-08 ("conatiner
     and clicnt name wise po and sgremnet shoe pick data po & agreemnet
     tracker"), from the Approval Pending detail modal, where PO PDF and
     Agreement PDF often read "—": the Deployed sheet carries only ONE
     current PO and ONE current Agreement per container (cols 24/25), so
     any document belonging to an EARLIER coverage period is invisible
     here. The Tracker's own backfill store holds exactly those periods —
     see poAgreementHistory.service.js's header for why it exists.
     Loaded ONCE for the whole request, not per row (one Mongo read against
     a tab of a few hundred rows), and only for the two filters whose UI
     actually shows documents. Best-effort: a failure here must never take
     down the renewal list itself, which is this function's real job. */
  let poAgrByContainer = null;
  if (filterType === 'documents' || filterType === 'approval') {
    try {
      poAgrByContainer = await getPoAgreementHistoryByContainer();
    } catch (e) {
      poAgrByContainer = null;
    }
  }

  const finalData = [];
  for (let ri = 0; ri < allRows.length; ri++) {
    const row = allRows[ri];
    if (!row[0] || String(row[0]).trim() === '') continue;
    const vVal = row[21], wVal = row[22];

    /* A container marked Off-Lease has LEFT this stage — it belongs to the
       Off-Lease pipeline now and must not appear here under any filter.
       The 'pending' test below only asks whether the Update cell is empty,
       so a row whose Status said Off-Lease still showed up whenever that
       cell had not been stamped. Status is the authority on which stage a
       container is in; Update is just when it last changed. */
    if (String(wVal || '').trim().toLowerCase().replace(/[\s-]/g, '') === 'offlease') continue;

    let include = false;
    // 'pending' is Lease Expiry's own list, not a to-do queue that empties as
    // rows get actioned — a container mid-renewal can still need renewing
    // again later, so it stays visible here permanently (Off-Lease above is
    // the only real exit). Renewed/Documents Pending rows carry actionStatus
    // below so the frontend can show that in progress instead of hiding it.
    const isDocsPending = wVal && String(wVal).trim().toLowerCase() === 'documents pending';
    // Explicit request 2026-09-29 (approval workflow): a submitted renewal
    // (Approval Status = 'Pending', set by completeDocStage/Submit) moves
    // OUT of the Documents Pending list and into its own Approval Pending
    // one below — never shown in both at once. A REJECTED row's Approval
    // Status is no longer 'Pending', so it falls straight back into
    // 'documents' here for the submitter to fix and resubmit.
    const awaitingApproval = isDocsPending && String(row[APPROVAL_STATUS_COL] || '').trim().toLowerCase() === 'pending';
    // Explicit request: 'documents' must show ONLY records still missing
    // their Agreement or PO copy — not every 'documents pending'-status row
    // unconditionally. Before this, a row whose Agreement AND PO had both
    // already been uploaded via Save (draft) but never pushed through
    // Submit (which is the only thing that used to change the status cell)
    // stayed on this list — and in the Renew Pending count — forever, since
    // nothing here checked the actual document fields. Once BOTH are
    // present, the record now drops off this list and out of the count
    // immediately, the same moment it's no longer actually missing anything
    // — "sent back" already exits via isDocsPending turning false (status
    // cleared by sendExpiryToPending), unchanged.
    const missingDocs = !safeStr(row[24]).trim() || !safeStr(row[25]).trim();
    if (filterType === 'pending') include = true;
    else if (filterType === 'renewed') include = (wVal && String(wVal).trim().toLowerCase() === 'renewed');
    else if (filterType === 'documents') include = isDocsPending && !awaitingApproval && missingDocs;
    else if (filterType === 'approval') include = awaitingApproval;
    // off-lease stages removed
    if (!include) continue;

    /* Filter on the SAME value the row will display. Filtering on the stale
       sheet cell while showing the live CRM name would hand a scoped user
       rows visibly labelled with someone else's name (and hide rows that had
       just been reassigned TO them). */
    const salePerson = liveSalePerson(row);
    if (salePersonScope && !matchesSalePersonScope(salePerson, salePersonScope)) continue;

    const expRaw = row[colIdx];
    const expDate = parseDate(expRaw); // Sheets API returns formatted strings, not Date objects — see format.js
    const poExpDate = poValidIdx >= 0 ? parseDate(row[poValidIdx]) : null;

    /* PO/AGREEMENT VALIDITY, rewritten 2026-09-03 (explicit request; replaces
     * the old "whichever date is sooner wins" rule below, keeping that
     * comment for context on what changed and why).
     *
     * OLD: whichever date is present and sooner wins — Math.min(agrDays,
     * poDays). A container with a healthy PO valid 28 days out but an
     * agreement that expired 156 days ago showed as 156 days OVERDUE,
     * because the more-negative number always won regardless of the OTHER
     * date being perfectly fine — confirmed live via a real container
     * (Agreement 31/03/2026 expired, PO 30/09/2026 still valid, shown as
     * "156d overdue").
     *
     * NEW: a record is only unsafe/expired if BOTH dates are expired — one
     * valid document is enough to keep the whole record valid, matching how
     * an actual lease/PO renewal works (either paper covers the container).
     *   - both valid           -> 'safe', unconditionally (two live documents
     *     is inherently safe, regardless of how soon either individually
     *     runs out — the OTHER one still covers it)
     *   - exactly one valid    -> banded on THAT date's own day-count (normal
     *     critical/warning/safe thresholds), `validSource` names which one
     *     so the UI can say so explicitly rather than leaving it ambiguous
     *   - neither valid (or neither present) -> 'overdue', days shown as the
     *     LESS-negative (nearer to today) of the two, i.e. the more
     *     recently-lapsed one — the more meaningful "how overdue" figure
     *     when both have expired, not whichever happens to be more negative
     *
     * A blank/unparseable cell never competes — it's treated the same as
     * "expired" for the both-invalid case, same as before.
     */
    const daysUntil = (d) => (d ? Math.ceil((d - today) / 86400000) : null);
    const agrDays = daysUntil(expDate);
    const poDays = daysUntil(poExpDate);
    const agrValid = agrDays !== null && agrDays >= 0;
    const poValid = poDays !== null && poDays >= 0;

    let days = '';
    let band = '';
    let validSource = 'none'; // 'agreement' | 'po' | 'both' | 'none' — which date the record is actually valid on
    if (agrValid && poValid) {
      validSource = 'both';
      days = Math.max(agrDays, poDays);
      band = 'safe';
    } else if (agrValid) {
      validSource = 'agreement';
      days = agrDays;
    } else if (poValid) {
      validSource = 'po';
      days = poDays;
    } else if (agrDays !== null || poDays !== null) {
      // Neither valid — the less-negative (more recently lapsed) of whichever
      // day-counts exist is the more meaningful "how overdue" figure.
      days = agrDays !== null && poDays !== null ? Math.max(agrDays, poDays) : (agrDays ?? poDays);
      band = 'overdue';
    }
    if (band === '' && typeof days === 'number') {
      // One valid date's own tier — never 'overdue' here, agrValid/poValid
      // already guarantees days >= 0 on this branch.
      if (days <= 7) band = 'critical';
      else if (days <= 30) band = 'warning';
      else band = 'safe';
    }

    /* Substitute the resolved owner on a COPY — the untouched `row` is what
       the Update/Status/PO/agreement reads below still use, and nothing here
       is ever written back to the sheet or to either database. */
    const displaySrc = row.slice();
    if (salePersonCol !== -1) displaySrc[salePersonCol] = salePerson;
    const displayRow = buildDisplayRow(displaySrc, 15, allHeaders);
    /* ★ Order No as the 2nd column (joined from New Lease by container) */
    displayRow.splice(1, 0, _resolveOrderNo(ordMap, row[0], customerCol >= 0 ? row[customerCol] : ''));
    if (filterType === 'renewed' || filterType === 'offlease') {
      displayRow.push(safeStr(vVal));
      displayRow.push(safeStr(wVal));
    }
    /* +2: allRows is values.slice(1) (header stripped), so index 0 is sheet
       row 2. Used by the Off-Lease action to address this EXACT Deployed
       row — see _lookupDeployedForOffLease's doc comment on the backend for
       why a container-number-only lookup there isn't safe (a returned
       lease's old row stays on the sheet, not deleted, so a container can
       have more than one row and a plain search can grab the wrong one). */
    const item = {
      row: displayRow,
      daysLeft: days,
      band,
      validSource,
      actionDate: safeStr(vVal),
      actionStatus: safeStr(wVal),
      remark: expiryRemarkCol >= 0 ? safeStr(row[expiryRemarkCol]) : '',
      salePerson,
      _rowNum: ri + 2
    };
    // Raw Agreement/PO dates, as plain "YYYY-MM-DD" (local calendar date,
    // not expDate.toISOString() — that converts to UTC first and can shift
    // the date by a day depending on server timezone) — added for the PO &
    // Agreement Tracker page, which needs the actual point-in-time dates,
    // not just the derived band this function already returns above.
    if (filterType === 'pending') {
      item.agreementDate = expDate ? _toLocalIsoDate(expDate) : null;
      item.poDate = poExpDate ? _toLocalIsoDate(poExpDate) : null;
      // Deployed Date (col G) — explicit request 2026-10-23: the PO &
      // Agreement Tracker's coverage checkboxes must never tick a month
      // before the container was actually deployed, even when a coverage
      // range (agreementStartDate) or the "extend to today" logic would
      // otherwise reach further back/forward than that.
      const deployedParsed = parseDate(row[6]);
      item.deployedDate = deployedParsed ? _toLocalIsoDate(deployedParsed) : null;
      // Agreement START date for the PO & Agreement Tracker's coverage
      // range — explicit request 2026-10-16 (a live example container,
      // CXRU1249797: Renewed Date 01-08-2026, Valid Till 30-09-2026 ->
      // Aug+Sep should both tick). col AA ("Renewed Date") is written by
      // every Save/Submit on the Documents form (saveRenewalDraft/
      // completeDocStage) and reflects the ACTUAL start of the container's
      // current agreement period — far better coverage than
      // _agreementStartDateMap's New Lease Reff join (~15% of containers,
      // and not necessarily the current renewal cycle). Falls back to that
      // join in dashboard.service.js only when this is blank (a container
      // that has never been through a renewal yet).
      const renewedParsed = parseDate(row[26]);
      item.renewedDate = renewedParsed ? _toLocalIsoDate(renewedParsed) : null;
      // The STAGED valid-till (col AB) — needed alongside renewedDate,
      // because the REAL "Agreement Valid Upto" (col H, read into
      // item.agreementDate above) does NOT update on Save/Submit; it only
      // gets promoted from AB once Pushpa actually Approves (see
      // saveRenewalDraft's own doc comment: "Deliberately does NOT touch:
      // Valid Upto (H/X)..."). Confirmed live 2026-10-16 on PCIU6016370: H
      // still showed a stale 30-03-2026 (already overdue) while AA/AB had
      // just been submitted for 01-10-2026 — explicit spec requirement
      // ("if I renew again in May... mark green") needs the tracker to
      // reflect a submitted renewal immediately, not wait for approval.
      // dashboard.service.js decides whether to actually trust this over H
      // (never when the submission was Rejected — see its own comment).
      const stagedValidTillParsed = parseDate(row[27]);
      item.stagedValidTill = stagedValidTillParsed ? _toLocalIsoDate(stagedValidTillParsed) : null;
      item.approvalStatus = safeStr(row[APPROVAL_STATUS_COL]);
      // For the PO & Agreement Tracker page's click-through detail view —
      // explicit request 2026-10-16 ("click the ticket open PO"): the
      // actual Agreement/PO file links, PO No and Billing Cycle, so
      // clicking a container there can show them without a second
      // round-trip. actionStatus (above, set for every filterType) already
      // tells the frontend whether this container is in 'documents
      // pending' — the only stage its Update Agreement form can save to.
      item.agreementUrl = safeStr(row[_poAgrCol]);
      item.poPdfUrl = safeStr(row[_poPoPdfCol]);
      item.poNo = safeStr(row[_poPoCol]);
      // Only the two real values this field is ever meant to hold — some
      // rows carry leftover data from before this column's current use
      // (e.g. a stray date) that isn't a billing cycle at all.
      const cycleRaw = safeStr(row[_poCycleCol]).trim();
      item.billingCycle = (cycleRaw === 'Monthly' || cycleRaw === 'Daily') ? cycleRaw : '';
      // For the Month-Wise Renew Tracking table (explicit spec 2026-10-16,
      // columns "Actual Renewal Entry Date" and "Remarks") — col AN is
      // stamped by both Save and Submit (whichever ran most recently); col
      // AD is the Remarks field from that same Documents form.
      item.renewalSubmittedDate = safeStr(row[RENEWAL_SUBMITTED_DATE_COL]);
      item.renewalRemarks = safeStr(row[29]);
      // Explicit request 2026-11-05 ("add the product code and location"),
      // immediate follow-up ("product code remove size and type" — col R
      // "Product Code" is blank on every live row, confirmed by the user's
      // own screenshot, all dashes): swapped for columns C ("Size") and D
      // ("Type") instead, same Deployed sheet.
      item.location = safeStr(row[4]);
      item.size = safeStr(row[2]);
      item.type = safeStr(row[3]);
    }
    if (filterType === 'documents' || filterType === 'approval') {
      item.poUrl = safeStr(row[24]);
      item.agrUrl = safeStr(row[25]);
      /* Explicit request 2026-09-28 (Save/Submit split): a previously-Saved
         draft's own AA-AD values, so reopening the "Update Agreement" form
         pre-fills what was already entered instead of showing it blank —
         these 4 only ever get written by saveRenewalDraft/completeDocStage,
         never displayed generically like the rest of `item.row` since a raw
         ISO timestamp isn't what a reader wants to see in the table. */
      item.draftRenewedDate = safeStr(row[26]);
      item.draftValidTill = safeStr(row[27]);
      item.draftSignedCopyUrl = safeStr(row[28]);
      item.draftRemarks = safeStr(row[29]);
      item.renewalSubmittedDate = safeStr(row[RENEWAL_SUBMITTED_DATE_COL]);
      /* Approval workflow, explicit request 2026-09-29 — see
         decideRenewalApproval's doc comment for what writes these. Exposed
         on BOTH filters: 'documents' needs approvalStatus/approvalRemarks so
         a rejected, reopened row can show the submitter WHY; 'approval'
         needs the draft PO/Billing Cycle/Validity + who submitted it so
         Pushpa can actually review the request. */
      item.approvalStatus = safeStr(row[APPROVAL_STATUS_COL]);
      item.approvalRemarks = safeStr(row[APPROVAL_REMARKS_COL]);
      item.approvalDate = safeStr(row[APPROVAL_DATE_COL]);
      item.approver = safeStr(row[APPROVER_COL]);
      item.draftPoNo = safeStr(row[DRAFT_PO_NO_COL]);
      item.draftPoFileUrl = safeStr(row[DRAFT_PO_FILE_COL]);
      item.draftBillingCycle = safeStr(row[DRAFT_BILLING_CYCLE_COL]);
      item.draftPoValidity = safeStr(row[DRAFT_PO_VALIDITY_COL]);
      item.draftPoValue = safeStr(row[DRAFT_PO_VALUE_COL]);
      item.draftAgreementValue = safeStr(row[DRAFT_AGREEMENT_VALUE_COL]);
      item.draftPoRenewDate = safeStr(row[DRAFT_PO_RENEW_DATE_COL]);
      item.draftOtherFileUrl = safeStr(row[DRAFT_OTHER_FILE_COL]);
      item.submittedBy = safeStr(row[SUBMITTED_BY_COL]);
      /* Container + client name, as asked — never container alone. The same
         box is re-leased to different clients over its life, so a
         container-only match would show one client's PO against another
         client's renewal. */
      const tracker = _trackerEntriesFor(poAgrByContainer, row[0], row[1]);
      item.trackerEntries = tracker;
      item.trackerPoUrl = tracker.find((t) => t.isPo && t.fileUrl)?.fileUrl || '';
      item.trackerPoNo = tracker.find((t) => t.isPo && t.poNo)?.poNo || '';
      item.trackerAgreementUrl = tracker.find((t) => !t.isPo && t.fileUrl)?.fileUrl || '';
    }
    finalData.push(item);
  }

  const displayHeaders = allHeaders.slice(0, 15);
  displayHeaders.splice(1, 0, 'Order No'); /* ★ matches the row splice above */
  if (filterType === 'renewed' || filterType === 'offlease') displayHeaders.push('Action Date', 'Status');

  /* ★ every column from index 1 shifted right by one, so the "Valid Upto"
     highlight index must shift too. */
  return {
    headers: displayHeaders, data: finalData, validColIdx: (colIdx >= 1 ? colIdx + 1 : colIdx),
    ...(_stale ? { _stale, _staleSince } : {})
  };
}

/**
 * `knownRow` (1-based Deployed sheet row): when given, addresses that EXACT
 * row directly instead of searching — Container No is NOT unique on
 * Deployed (a container re-leased after an earlier cycle keeps its old row
 * — see mongoSheetMapping.js's fullRefresh note on this sheet), so a plain
 * "first row matching this container" search can silently grab a stale,
 * already-superseded row. Confirmed 2026-08-29: GRMU3707464 and TRIU6632949
 * both carry multiple Deployed rows for different lease cycles; every
 * Lease Expiry action below used to resolve by container number alone.
 * Verified against `containerNo` first, so a stale/out-of-range reference
 * still fails loudly rather than silently writing under the wrong row.
 *
 * HARDENED 2026-08-31 (user directive, after the identical bug class
 * resurfaced in Off-Lease Tracking: this must never silently recur
 * anywhere): omitting knownRow is safe ONLY when the container genuinely
 * has one Deployed row — first-match is used in that case exactly as
 * before. A SECOND row for the same container now throws a clear,
 * actionable error instead of silently picking whichever comes first; see
 * offlease.service.js's _resolveOlRow for the identical fix and reasoning.
 */
function _resolveDeployedRow(containerNo, rows, knownRow) {
  if (knownRow != null) {
    const row = rows[knownRow - 2];
    if (!row || String(row[0]) != containerNo) { // eslint-disable-line eqeqeq
      throw new AppError(`Deployed sheet row ${knownRow} no longer matches ${containerNo} — it may have changed. Refresh and try again.`);
    }
    return knownRow;
  }
  let first = -1, count = 0;
  for (let i = 0; i < rows.length; i++) {
    if (String(rows[i][0]) != containerNo) continue; // eslint-disable-line eqeqeq
    count++;
    if (first === -1) first = i + 2;
  }
  if (count > 1) {
    throw new AppError(`${containerNo} has ${count} Deployed sheet records — open it from its own list row (not by container number alone) so the exact one can be targeted.`);
  }
  return first;
}

/** Same as _resolveDeployedRow but against the Mongo-mirrored, position-keyed
 *  (`row_<i>`) docs the Fast paths read — used by completeDocumentStageFast /
 *  saveExpiryActionFast. Same 2026-08-31 hardening applies. */
function _resolveDeployedMongoDoc(containerNo, docs, knownRow) {
  if (knownRow != null) {
    const doc = docs.find((d) => d.key === `row_${knownRow - 2}`);
    if (!doc || String(doc.row[0]) != containerNo) { // eslint-disable-line eqeqeq
      throw new AppError(`Deployed sheet row ${knownRow} no longer matches ${containerNo} — it may have changed. Refresh and try again.`);
    }
    return doc;
  }
  const allMatches = docs.filter((d) => String(d.row[0]) == containerNo); // eslint-disable-line eqeqeq
  if (allMatches.length > 1) {
    throw new AppError(`${containerNo} has ${allMatches.length} Deployed sheet records — open it from its own list row (not by container number alone) so the exact one can be targeted.`);
  }
  return allMatches[0];
}

/* =============================================
   uploadAndSaveDeployedDocument — LMS.js 1408-1439
   (extractFileId(url) itself is NOT re-defined here — the shared,
   already-ported googleDrive.service.js version is used instead, per the
   porting instructions.)
============================================= */
export async function uploadAndSaveDeployedDocument(base64Data, mimeType, fileName, containerNo, docType, callerEmail, knownRow) {
  await checkActionPermission('document', callerEmail);
  let url = '';
  try {
    url = await uploadToDrive(base64Data, mimeType, fileName);
    const result = await withSheetLock(SHEETS.DEPLOYED, async () => {
      const rows = await getRange(SHEETS.DEPLOYED, 'A2:A');
      if (!rows.length) throw new AppError('No data rows');
      const targetRow = _resolveDeployedRow(containerNo, rows, knownRow);
      if (targetRow === -1) throw notFound(`Not found: ${containerNo}`);
      const col0 = String(docType || '').trim().toLowerCase() === 'po' ? 24 : 25; // Y=24, Z=25 (0-based)
      await updateCell(SHEETS.DEPLOYED, targetRow, col0, url || '');
      await patchMongoMirrorRow(SHEETS.DEPLOYED, targetRow, [
        { range: `'${SHEETS.DEPLOYED}'!${colLetter(col0)}${targetRow}`, values: [[url || '']] }
      ]);
      // Same fix as renewLeaseWithAgreement/updateLeasePeriod/completeDocStage
      // — a directly-reachable write (not just an async replay target), so
      // without this the Documents tab's own PO/Agreement link column could
      // read stale for up to 30s right after the upload it's meant to show.
      cacheRemove(DEPLOYED_RAW_CACHE_KEY);
      cacheRemoveByPrefix('mytasks_v1'); // see saveExpiryActionFast's comment below — same sidebar-badge staleness class
      return { success: true, url, savedTo: col0 === 24 ? 'Y' : 'Z' };
    });
    return result;
  } catch (e) {
    if (url) {
      try { const fid = extractFileId(url); if (fid) await deleteFromDrive(fid); } catch (ignore) { /* best-effort cleanup */ }
    }
    throw e;
  }
}

/* =============================================
   completeDocumentStage — LMS.js 1441-1465
============================================= */
export async function completeDocumentStage(containerNo, callerEmail, knownRow) {
  await checkActionPermission('document', callerEmail);
  return withSheetLock(SHEETS.DEPLOYED, async () => {
    if (!containerNo || String(containerNo).trim() === '') throw new AppError('Container number is required');
    const { rows } = await getSheetData(SHEETS.DEPLOYED, undefined, 'A2:Z');
    if (!rows.length) throw new AppError('No data rows');

    const targetRow = _resolveDeployedRow(containerNo, rows, knownRow);
    if (targetRow === -1) throw notFound(`Not found: ${containerNo}`);
    const matched = rows[targetRow - 2];
    if (String(matched[22] || '').trim().toLowerCase() !== 'documents pending') return 'INVALID_STATE';
    // Either a PO reference or a signed Agreement copy is enough to move
    // forward — not all containers renew on an Agreement basis, some are
    // PO-only, so requiring BOTH blocked a real, legitimate renewal path.
    // Fixed 2026-08-20.
    if ((!matched[24] || String(matched[24]).trim() === '') && (!matched[25] || String(matched[25]).trim() === '')) {
      return 'MISSING_PO_OR_AGR';
    }

    const updates = [
      { range: `'${SHEETS.DEPLOYED}'!V${targetRow}`, values: [['']] },
      { range: `'${SHEETS.DEPLOYED}'!W${targetRow}`, values: [['']] }
    ];
    await batchUpdateValues(updates);
    await patchMongoMirrorRow(SHEETS.DEPLOYED, targetRow, updates);
    return 'OK';
  });
}

/**
 * Mongo-first fast path for completeDocumentStage — same design as
 * offlease.service.js's saveOffLeaseStageFast (see its header comment).
 * Decides against Mongo (already the read source), patches the Mongo doc
 * directly, then enqueues a replay of the ORIGINAL completeDocumentStage
 * above to make the same change on the real Google Sheet in the background.
 */
export async function completeDocumentStageFast(containerNo, callerEmail, knownRow) {
  // DATA_SOURCE=central: no mirror/outbox split — run the authoritative write directly.
  if (isCentral()) { const r = await completeDocumentStage(containerNo, callerEmail, knownRow); cacheRemove(DEPLOYED_RAW_CACHE_KEY); cacheRemoveByPrefix('mytasks_v1'); return r; }
  await checkActionPermission('document', callerEmail);
  if (!containerNo || String(containerNo).trim() === '') throw new AppError('Container number is required');

  const docs = await getMongoRowsWithKeys(SHEETS.DEPLOYED);
  const found = _resolveDeployedMongoDoc(containerNo, docs, knownRow);
  if (!found) throw notFound(`Not found: ${containerNo}`);
  if (String(found.row[22] || '').trim().toLowerCase() !== 'documents pending') return 'INVALID_STATE';
  if ((!found.row[24] || String(found.row[24]).trim() === '') && (!found.row[25] || String(found.row[25]).trim() === '')) {
    return 'MISSING_PO_OR_AGR';
  }

  await getCollection(SHEETS.DEPLOYED).updateOne({ key: found.key }, { $set: { 'row.21': '', 'row.22': '', updatedAt: new Date() } });
  cacheRemove(DEPLOYED_RAW_CACHE_KEY); // so the very next read (this page's own reload) sees it instantly, not up to 30s later
  // BUG FOUND AND FIXED 2026-09-03: this changes column W, the exact thing
  // tasks.service.js's getMyTasks() counts for the sidebar's "Renew &
  // Document" badge (renewPending) — but that whole counts object sits
  // behind its OWN 90s cache (mytasks_v1:<scope>), completely separate from
  // DEPLOYED_RAW_CACHE_KEY above, and nothing was busting it. Confirmed live:
  // the page's own KPI showed 8 while the sidebar badge still showed a
  // stale 6. Same fix pattern as the two-layer mongo_raw_v1 cache bug found
  // earlier today — a write like this must bust every cache layer sitting
  // between it and something that reads it, not just the nearest one.
  cacheRemoveByPrefix('mytasks_v1');
  // Pass the RESOLVED row through to the replay (derived from found.key when
  // knownRow wasn't given), not containerNo alone — so the live write a few
  // seconds later targets the exact same row this Fast patch just did, even
  // if a re-search by container number could land differently by then.
  const resolvedRow = knownRow ?? (parseInt(found.key.replace('row_', ''), 10) + 2);
  await enqueueSheetReplay('expiry.completeDocumentStage', [containerNo, callerEmail, resolvedRow], { actor: callerEmail });
  return 'OK';
}

/* =============================================
   saveExpiryAction — LMS.js 1467-1489

   SHEETS-FIRST (reverted 2026-08-21 — see roles.service.js's identical note
   for why: manual edits made directly in the spreadsheet must be visible
   the moment anyone reads it, not up to 5 minutes later. Live Sheets is the
   source of truth for both reads and writes across the app now; the Mongo
   mirror is kept in step as a backup copy via patchMongoMirrorRow, updated
   from the SAME {range,values} array already sent to Sheets so it can't
   drift, but nothing in the app depends on Mongo containing the truth. */
export async function saveExpiryAction(rowId, timestamp, status, callerEmail, knownRow) {
  await checkActionPermission('expiry', callerEmail);
  return withSheetLock(SHEETS.DEPLOYED, async () => {
    if (!rowId || String(rowId).trim() === '') throw new AppError('Container number is required');

    const { rows } = await getSheetData(SHEETS.DEPLOYED);
    if (!rows.length) throw new AppError('No data rows');

    const targetRow = _resolveDeployedRow(rowId, rows, knownRow);
    if (targetRow === -1) throw notFound(`Not found: ${rowId}`);
    if (rows[targetRow - 2][21] && String(rows[targetRow - 2][21]).trim() !== '') return 'ALREADY_PROCESSED';

    await _ensureDeployedEmailIdHeader();
    const dmy = dmyTime(new Date(timestamp));
    const updates = [
      { range: `'${SHEETS.DEPLOYED}'!V${targetRow}`, values: [[dmy]] },
      { range: `'${SHEETS.DEPLOYED}'!W${targetRow}`, values: [[status || '']] },
      { range: `'${SHEETS.DEPLOYED}'!${colLetter(DEPLOYED_EMAIL_ID_COL)}${targetRow}`, values: [[callerEmail || '']] }
    ];
    await batchUpdateValues(updates);
    // Best-effort backup mirror — a failure here must never fail a write
    // that already succeeded on the sheet; the next reconcile cycle
    // catches up regardless.
    await patchMongoMirrorRow(SHEETS.DEPLOYED, targetRow, updates);
    return 'OK';
  });
}

/**
 * Mongo-first fast path for saveExpiryAction — the Lease Expiry page's main
 * Renew/Off-Lease decision button, and the exact action that used to hit the
 * live-Sheets rate limit on this page. Same design as
 * offlease.service.js's saveOffLeaseStageFast: decide + patch Mongo
 * instantly, replay the ORIGINAL saveExpiryAction against the real sheet in
 * the background (env.outboxPollMs later, not instantly).
 */
export async function saveExpiryActionFast(rowId, timestamp, status, callerEmail, knownRow) {
  // DATA_SOURCE=central: no mirror/outbox split — run the authoritative write directly.
  if (isCentral()) { const r = await saveExpiryAction(rowId, timestamp, status, callerEmail, knownRow); cacheRemove(DEPLOYED_RAW_CACHE_KEY); cacheRemoveByPrefix('mytasks_v1'); return r; }
  await checkActionPermission('expiry', callerEmail);
  if (!rowId || String(rowId).trim() === '') throw new AppError('Container number is required');

  const docs = await getMongoRowsWithKeys(SHEETS.DEPLOYED);
  const found = _resolveDeployedMongoDoc(rowId, docs, knownRow);
  if (!found) throw notFound(`Not found: ${rowId}`);
  if (found.row[21] && String(found.row[21]).trim() !== '') return 'ALREADY_PROCESSED';

  const dmy = dmyTime(new Date(timestamp));
  await getCollection(SHEETS.DEPLOYED).updateOne(
    { key: found.key },
    { $set: { 'row.21': dmy, 'row.22': status || '', [`row.${DEPLOYED_EMAIL_ID_COL}`]: callerEmail || '', updatedAt: new Date() } }
  );
  cacheRemove(DEPLOYED_RAW_CACHE_KEY); // so the very next read (this page's own reload) sees it instantly, not up to 30s later
  cacheRemoveByPrefix('mytasks_v1'); // see completeDocumentStageFast's identical note above — this also changes column W
  // Resolved row through to the replay — see completeDocumentStageFast's
  // identical note above.
  const resolvedRow = knownRow ?? (parseInt(found.key.replace('row_', ''), 10) + 2);
  await enqueueSheetReplay('expiry.saveExpiryAction', [rowId, timestamp, status, callerEmail, resolvedRow], { actor: callerEmail });
  return 'OK';
}

/**
 * "Send Back" from Renew & Document's own Pending list to Lease Expiry —
 * explicit request 2026-09-30. Reverses exactly what saveExpiryAction wrote
 * (Action Date, column V; Status, column W — 'Documents Pending') back to
 * blank, which is what actually moves the record: getExpiryDataByFilter's
 * 'documents' branch requires W === 'documents pending' to include a row,
 * while its 'pending' branch includes every row unconditionally (see that
 * function's own doc comment) — so clearing these two cells is the same
 * "un-click Renew" action, same row, nothing duplicated or deleted. Guarded
 * against a row that's already moved on to Approval Pending (Approval Status
 * = 'Pending', set by completeDocStage) — that one needs Pushpa's own
 * Approve/Reject decision instead, not a plain send-back.
 *
 * Deliberately does NOT touch the AA-AD / DRAFT_ / Approval Status columns —
 * whatever was drafted stays in place, so if this container is Renewed
 * again later, re-opening "Update Agreement" still pre-fills it.
 */
export async function sendExpiryToPending(containerNo, callerEmail, knownRow) {
  await checkActionPermission('expiry', callerEmail);
  return withSheetLock(SHEETS.DEPLOYED, async () => {
    if (!containerNo || String(containerNo).trim() === '') throw new AppError('Container number is required');

    const { rows } = await getSheetData(SHEETS.DEPLOYED);
    if (!rows.length) throw new AppError('No data rows');

    const targetRow = _resolveDeployedRow(containerNo, rows, knownRow);
    if (targetRow === -1) throw notFound(`Not found: ${containerNo}`);
    const row = rows[targetRow - 2] || [];
    if (String(row[22] || '').trim().toLowerCase() !== 'documents pending') return 'INVALID_STATE';
    if (String(row[APPROVAL_STATUS_COL] || '').trim().toLowerCase() === 'pending') return 'AWAITING_APPROVAL';

    const updates = [
      { range: `'${SHEETS.DEPLOYED}'!V${targetRow}`, values: [['']] },
      { range: `'${SHEETS.DEPLOYED}'!W${targetRow}`, values: [['']] },
      { range: `'${SHEETS.DEPLOYED}'!${colLetter(DEPLOYED_EMAIL_ID_COL)}${targetRow}`, values: [['']] }
    ];
    await batchUpdateValues(updates);
    await patchMongoMirrorRow(SHEETS.DEPLOYED, targetRow, updates);
    cacheRemove(DEPLOYED_RAW_CACHE_KEY);
    cacheRemoveByPrefix('mytasks_v1');
    return 'OK';
  });
}

/**
 * Mongo-first fast path for sendExpiryToPending — same design as
 * saveExpiryActionFast above.
 */
export async function sendExpiryToPendingFast(containerNo, callerEmail, knownRow) {
  // DATA_SOURCE=central: no mirror/outbox split — run the authoritative write directly.
  if (isCentral()) { const r = await sendExpiryToPending(containerNo, callerEmail, knownRow); cacheRemove(DEPLOYED_RAW_CACHE_KEY); cacheRemoveByPrefix('mytasks_v1'); return r; }
  await checkActionPermission('expiry', callerEmail);
  if (!containerNo || String(containerNo).trim() === '') throw new AppError('Container number is required');

  const docs = await getMongoRowsWithKeys(SHEETS.DEPLOYED);
  const found = _resolveDeployedMongoDoc(containerNo, docs, knownRow);
  if (!found) throw notFound(`Not found: ${containerNo}`);
  if (String(found.row[22] || '').trim().toLowerCase() !== 'documents pending') return 'INVALID_STATE';
  if (String(found.row[APPROVAL_STATUS_COL] || '').trim().toLowerCase() === 'pending') return 'AWAITING_APPROVAL';

  await getCollection(SHEETS.DEPLOYED).updateOne(
    { key: found.key },
    { $set: { 'row.21': '', 'row.22': '', [`row.${DEPLOYED_EMAIL_ID_COL}`]: '', updatedAt: new Date() } }
  );
  cacheRemove(DEPLOYED_RAW_CACHE_KEY);
  cacheRemoveByPrefix('mytasks_v1');
  const resolvedRow = knownRow ?? (parseInt(found.key.replace('row_', ''), 10) + 2);
  await enqueueSheetReplay('expiry.sendExpiryToPending', [containerNo, callerEmail, resolvedRow], { actor: callerEmail });
  return 'OK';
}

/**
 * Live-Sheets write for Lease Expiry remarks (column AI). Used by the outbox
 * worker to replay what saveExpiryRemarkFast already applied to Mongo.
 *
 * Writes ONLY AI ("Expiry Remarks"). Does not touch Renewal History Dates
 * (AE), Renew & Document Remarks (AD), or Update/Status (V/W).
 */
export async function saveExpiryRemark(containerNo, remark, callerEmail, knownRow) {
  await checkActionPermission('expiry', callerEmail);
  return withSheetLock(SHEETS.DEPLOYED, async () => {
    if (!containerNo || String(containerNo).trim() === '') throw new AppError('Container number is required');

    const { headers, rows } = await getSheetData(SHEETS.DEPLOYED);
    if (!rows.length) throw new AppError('No data rows');

    const hdrs = headers.slice();
    while (hdrs.length <= EXPIRY_REMARK_COL) hdrs.push('');
    const existingHdr = String(hdrs[EXPIRY_REMARK_COL] || '').trim();
    const existingNorm = existingHdr.toLowerCase();
    const allowed = !existingHdr
      || existingNorm === EXPIRY_REMARK_HEADER.toLowerCase()
      || existingNorm === 'remarks';
    if (!allowed) {
      throw new AppError(`Deployed column AI is already "${existingHdr}" — cannot store Expiry Remarks there.`);
    }
    if (!existingHdr) {
      hdrs[EXPIRY_REMARK_COL] = EXPIRY_REMARK_HEADER;
      await updateCell(SHEETS.DEPLOYED, 1, EXPIRY_REMARK_COL, EXPIRY_REMARK_HEADER);
      try {
        await getCollection(SHEETS.DEPLOYED).updateOne({ _id: '__meta__' }, { $set: { headers: hdrs } });
      } catch (e) { /* non-fatal */ }
    }

    const targetRow = _resolveDeployedRow(containerNo, rows, knownRow);
    if (targetRow === -1) throw notFound(`Not found: ${containerNo}`);

    const text = safeStr(remark).trim();
    const updates = [
      { range: `'${SHEETS.DEPLOYED}'!${colLetter(EXPIRY_REMARK_COL)}${targetRow}`, values: [[text]] }
    ];
    await batchUpdateValues(updates);
    await patchMongoMirrorRow(SHEETS.DEPLOYED, targetRow, updates);
    cacheRemove(DEPLOYED_RAW_CACHE_KEY);
    return { result: 'OK', remark: text };
  });
}

/**
 * Mongo-first fast path for Lease Expiry remarks — write column AI on the
 * Deployed mirror immediately, then replay saveExpiryRemark against the live
 * sheet via the outbox (same pattern as saveExpiryActionFast).
 */
export async function saveExpiryRemarkFast(containerNo, remark, callerEmail, knownRow) {
  // DATA_SOURCE=central: no mirror/outbox split — run the authoritative write directly.
  if (isCentral()) { const r = await saveExpiryRemark(containerNo, remark, callerEmail, knownRow); cacheRemove(DEPLOYED_RAW_CACHE_KEY); cacheRemoveByPrefix('mytasks_v1'); return r; }
  await checkActionPermission('expiry', callerEmail);
  if (!containerNo || String(containerNo).trim() === '') throw new AppError('Container number is required');

  const docs = await getMongoRowsWithKeys(SHEETS.DEPLOYED);
  const found = _resolveDeployedMongoDoc(containerNo, docs, knownRow);
  if (!found) throw notFound(`Not found: ${containerNo}`);

  const text = safeStr(remark).trim();
  const col = getCollection(SHEETS.DEPLOYED);

  /* Stamp AI header on the Mongo meta doc first so the next list read
     resolves Expiry Remarks by name/column immediately. */
  const meta = await col.findOne({ _id: '__meta__' });
  const hdrs = Array.isArray(meta?.headers) ? meta.headers.slice() : [];
  while (hdrs.length <= EXPIRY_REMARK_COL) hdrs.push('');
  const existingHdr = String(hdrs[EXPIRY_REMARK_COL] || '').trim();
  const existingNorm = existingHdr.toLowerCase();
  const allowed = !existingHdr
    || existingNorm === EXPIRY_REMARK_HEADER.toLowerCase()
    || existingNorm === 'remarks';
  if (!allowed) {
    throw new AppError(`Deployed column AI is already "${existingHdr}" — cannot store Expiry Remarks there.`);
  }
  if (!existingHdr) {
    hdrs[EXPIRY_REMARK_COL] = EXPIRY_REMARK_HEADER;
    await col.updateOne({ _id: '__meta__' }, { $set: { headers: hdrs } });
  }

  await col.updateOne(
    { key: found.key },
    { $set: { [`row.${EXPIRY_REMARK_COL}`]: text, updatedAt: new Date() } }
  );
  cacheRemove(DEPLOYED_RAW_CACHE_KEY);
  cacheRemove(`mongo_raw_v1:${SHEETS.DEPLOYED}`);

  const resolvedRow = knownRow ?? (parseInt(found.key.replace('row_', ''), 10) + 2);
  await enqueueSheetReplay('expiry.saveExpiryRemark', [containerNo, text, callerEmail, resolvedRow], { actor: callerEmail });
  return { result: 'OK', remark: text };
}

/* =============================================
   completeDocStage — LMS.js 5892-5985 (renewal-log dependencies also ported
   here: _deployedClientName @681, _logRenewal @701 — see file header note)
============================================= */
const RENEWAL_LOG_SHEET = SHEETS.RENEWAL_LOG;
// Explicit request 2026-10-16 ("pls update the sheet heder and data") — the
// user pointed out this log had no Renewed Date, PO Valid Date, or Old
// Valid Till columns (only Old PO No/File and Old Agreement File).
// Appended at the end, never inserted — insertSheetIfMissing/the
// curHeaders-extension logic below both already assume append-only growth,
// same convention as every other positional sheet in this app.
// 'PO Renew Date' appended 2026-11-03 (explicit request: "shoe this data
// for Renewal Log add the po renew date"); 'PO Value'/'Agreement Value'/
// 'Billing Cycle' appended the same day, same explicit request ("po renew
// date save po value agremnet value and billing crycle data show") — the
// user had already manually typed these 3 header labels into the live
// sheet's Q/R/S columns before asking, so these positions were chosen to
// match what's already there rather than insert a duplicate set. MUST stay
// in sync with verify.service.js's own copy of this same array (both
// write-paths append to the SAME physical sheet; see _logRenewal's own doc
// comment).
const RENEWAL_LOG_HEADERS = ['Timestamp', 'Container No', 'Client Name', 'PO No', 'PO File', 'Agreement File', 'Valid Till', 'Updated By', 'Old PO No', 'Old PO File', 'Old Agreement File', 'Renewed Date', 'PO Valid Date', 'Old Agreement Date', 'Old PO Date', 'PO Renew Date', 'PO Value', 'Agreement Value', 'Billing Cycle'];

function _deployedClientName(headers, row) {
  try {
    for (let h = 0; h < headers.length; h++) {
      const hd = String(headers[h] || '').trim().toLowerCase();
      if ((hd.indexOf('client') !== -1 || hd.indexOf('customer') !== -1) && hd.indexOf('name') !== -1) {
        return safeStr(row[h]);
      }
    }
  } catch (e) { /* ignore */ }
  return '';
}

/**
 * The Renewal Log as report rows — one per renewal, newest first.
 *
 * SALE-PERSON SCOPING, added 2026-09-03 — explicit follow-up request: a
 * scoped Sales Executive must not see other Sales Executives' renewals
 * either, same as New Lease Report just above. This sheet has no "Sale
 * Person"/"Sale Exec" column of its own to fall back on (unlike New Lease's
 * SALE_EXEC cell) — the only signal available is `clientName`, resolved
 * through the live CRM. So this follows offlease.service.js's
 * `_offLeaseAccessGate` variant of the pattern (pure CRM lookup, FAIL CLOSED:
 * a client the CRM doesn't recognise is excluded for a scoped caller, not
 * shown) rather than getExpiryDataByFilter/getNewLeaseReport's
 * CRM-with-sheet-fallback variant, for the same reason Off-Lease uses it —
 * no sheet value exists here to fall back to.
 */
export async function getRenewalLogReport(user) {
  let rows = [];
  try {
    ({ rows } = await getSheetDataFromMongo(RENEWAL_LOG_SHEET));
  } catch (e) {
    return { headers: RENEWAL_LOG_HEADERS, data: [], error: e?.message || 'Could not read Renewal Log' };
  }

  const salePersonScope = await salePersonScopeFor(user);
  /* Explicit request 2026-09-28 (Reports page's own Sale-Person filter):
     resolved unconditionally now, not just for a scoped caller — this sheet
     has no Sale Person column of its own at all (unlike New Lease's real
     NL.SALE_EXEC — see getNewLeaseReport's liveSaleExec), so there is no
     cheaper sheet-value fallback to use for the common unscoped/admin case;
     the CRM lookup is the only source, same one already paid for below when
     scoped. getSalePersonResolver() caches its own read (30 min), so this
     doesn't add a fresh CRM call per request. */
  const resolveSalePerson = await getSalePersonResolver();

  const data = rows
    .filter((r) => safeStr(r[1]).trim() !== '')     // must have a container
    .map((r) => {
      const clientName = safeStr(r[2]).trim();
      return {
        timestamp: safeStr(r[0]).trim(),
        container: safeStr(r[1]).trim(),
        clientName,
        poNo: safeStr(r[3]).trim(),
        poFile: safeStr(r[4]).trim(),
        agreementFile: safeStr(r[5]).trim(),
        validTill: safeStr(r[6]).trim(),
        updatedBy: safeStr(r[7]).trim(),
        oldPoNo: safeStr(r[8]).trim(),
        oldPoFile: safeStr(r[9]).trim(),
        oldAgreementFile: safeStr(r[10]).trim(),
        // Explicit request 2026-11-03 ("shoe this data for Renewal Log add
        // the po renew date" / "po value agremnet value and billing crycle
        // data show") — indices 15-18, see RENEWAL_LOG_HEADERS.
        poRenewDate: safeStr(r[15]).trim(),
        poValue: safeStr(r[16]).trim(),
        agreementValue: safeStr(r[17]).trim(),
        billingCycle: safeStr(r[18]).trim(),
        // Same "displayed for everyone, not just a scoped caller" reasoning
        // as getNewLeaseReport's own saleExec field.
        saleExec: canonicalSalePersonName(resolveSalePerson(clientName) || '')
      };
    })
    .filter((row) => !salePersonScope || matchesSalePersonScope(row.saleExec, salePersonScope))
    .reverse();                                     // newest first

  return { headers: RENEWAL_LOG_HEADERS, data, count: data.length };
}

/**
 * New Lease rows for the month-wise report.
 *
 * Grouped downstream by Deployed Date — when the container actually went out —
 * rather than the approval timestamp, which records when paperwork cleared and
 * can fall in a different month from the deployment it describes.
 *
 * Column positions are fixed on this sheet.
 *
 * SALE-PERSON SCOPING, added 2026-09-03 — explicit request: a logged-in Sales
 * Executive must only see New Lease rows for clients assigned to them, using
 * the SAME scoping mechanism getExpiryDataByFilter already uses for Lease
 * Expiry (see this file's own header note there). `user` is `req.user`; an
 * admin (ROLES_ADMIN_EMAILS) or any login not mapped in
 * salePersonAccess.service.js's SALE_PERSON_BY_EMAIL sees every row,
 * unchanged from before this scoping existed.
 */
export async function getNewLeaseReport(user) {
  const NL = {
    CONTAINER: 0, CLIENT_CODE: 1, CLIENT_NAME: 2, ORDER_NO: 3, ORDER_TYPE: 4,
    QTY: 5, SALE_EXEC: 8, LOCATION: 9, SIZE: 10, PRODUCT_TYPE: 11, DEPLOYED_DATE: 12
  };

  let rows = [];
  try {
    // Read-only report, no write follows — safe for the Mongo mirror.
    ({ rows } = await getSheetDataFromMongo(SHEETS.NEW_LEASE));
  } catch (e) {
    return { data: [], error: e?.message || 'Could not read New Lease' };
  }

  const salePersonScope = await salePersonScopeFor(user);
  /* LIVE SALE PERSON, CRM-first with a fallback to this sheet's own Sale
   * Exec cell — identical reasoning to getExpiryDataByFilter's liveSalePerson:
   * the sheet cell is a snapshot from whenever this row was created and can
   * disagree with a client's CURRENT CRM-assigned owner (a reassignment
   * afterward). Filtering on a stale cell while a scoped user's OWN other
   * screens (Lease Expiry) already show the live name would both leak a
   * reassigned-away client and hide a newly-assigned one. Only resolved when
   * actually needed (a scoped caller) — getSalePersonResolver() is a real
   * CRM read, no reason to pay for it for the common unscoped/admin case.
   */
  const resolveSalePerson = salePersonScope ? await getSalePersonResolver() : null;
  const liveSaleExec = (r) => {
    const sheetValue = safeStr(r[NL.SALE_EXEC]).trim();
    // canonicalSalePersonName — see getExpiryDataByFilter's liveSalePerson
    // for why (same "Sagar"/"Sagar-A" style spelling split applies here).
    if (!resolveSalePerson) return canonicalSalePersonName(sheetValue);
    return canonicalSalePersonName(resolveSalePerson(r[NL.CLIENT_NAME]) || sheetValue);
  };

  const data = rows
    .filter((r) => safeStr(r[NL.CONTAINER]).trim() !== '')
    .map((r) => ({
      container: safeStr(r[NL.CONTAINER]).trim(),
      clientCode: safeStr(r[NL.CLIENT_CODE]).trim(),
      clientName: safeStr(r[NL.CLIENT_NAME]).trim(),
      orderNo: safeStr(r[NL.ORDER_NO]).trim(),
      orderType: safeStr(r[NL.ORDER_TYPE]).trim(),
      qty: safeStr(r[NL.QTY]).trim(),
      // Resolved (live) value — see liveSaleExec above. Kept as the DISPLAYED
      // value even for an unscoped caller, so this column reads identically
      // whoever is looking at it, not just for scoped Sales Executives.
      saleExec: liveSaleExec(r),
      location: safeStr(r[NL.LOCATION]).trim(),
      size: safeStr(r[NL.SIZE]).trim(),
      productType: safeStr(r[NL.PRODUCT_TYPE]).trim(),
      deployedDate: fmtCellDate(r[NL.DEPLOYED_DATE])
    }))
    // Filter on the SAME value just computed for display — see
    // getExpiryDataByFilter's identical comment for why filtering on a
    // different value than what's shown would be self-contradictory.
    .filter((row) => !salePersonScope || matchesSalePersonScope(row.saleExec, salePersonScope));

  return { data, count: data.length };
}

/** Deployed Date arrives as a Date, a Sheets serial or an already-formatted
 *  string depending on the row — normalised so the month grouping sees one
 *  shape. */
function fmtCellDate(v) {
  const d = parseDate(v);
  return d ? formatDateVal(d) : safeStr(v).trim();
}

/** Real Agreement/PO/PO PDF/Billing Cycle/PO Validity columns, resolved by
 *  header name (never hard-coded — it shifts). Shared by completeDocStage
 *  (Submit) and saveRenewalDraft (Save) — both write these SAME real fields
 *  (not just the AA-AD history columns), so extracted here rather than
 *  duplicated when Save was added 2026-09-28. Exported 2026-10-01 so
 *  offlease.service.js's container detail card can resolve the same
 *  Agreement/PO PDF columns on SHEETS.DEPLOYED (explicit request: "show
 *  agreement pdf and po pdf offlease"). */
export function _resolveRenewalColumns(hdrs0) {
  let agrCol = -1, poCol = -1, poPdfCol = -1, cycleCol = -1, poValidityCol = -1, poValueCol = -1, agreementValueCol = -1;
  for (let h = 0; h < hdrs0.length; h++) {
    const hd = String(hdrs0[h] || '').trim().toLowerCase();
    if (agrCol < 0 && hd.indexOf('agreement') !== -1 && hd.indexOf('valid') === -1 &&
      (hd.indexOf('pdf') !== -1 || hd.indexOf('file') !== -1 || hd.indexOf('copy') !== -1 || hd.indexOf('doc') !== -1)) agrCol = h;
    if (poPdfCol < 0 && hd.indexOf('po') !== -1 && hd.indexOf('pdf') !== -1) poPdfCol = h;
    if (cycleCol < 0 && hd.indexOf('billing') !== -1 && hd.indexOf('cycle') !== -1) cycleCol = h;
    if (poValidityCol < 0 && hd.indexOf('po') !== -1 && hd.indexOf('valid') !== -1) poValidityCol = h;
    /* PO Value: deliberately excludes any header containing 'draft' — the
       Draft PO Value column we just added (AY) itself matches 'po'+'value',
       and without this it could "promote" the draft column into itself
       rather than genuinely finding no real column. No hardcoded fallback
       either (unlike the others above): this app has never had a real
       PO-amount field before, so guessing a column number would risk
       silently overwriting something unrelated — stays -1 (promotion
       skipped) until a real "PO ... Value/Amount" column actually exists. */
    if (poValueCol < 0 && hd.indexOf('draft') === -1 && hd.indexOf('po') !== -1 &&
      (hd.indexOf('value') !== -1 || hd.indexOf('amount') !== -1)) poValueCol = h;
    /* Agreement Value — same reasoning/exclusions as poValueCol just above
       (excludes 'draft' so it can't match the Draft Agreement Value column
       we just added, AZ; no hardcoded fallback; stays -1 until a real
       "Agreement ... Value/Amount" column exists). */
    if (agreementValueCol < 0 && hd.indexOf('draft') === -1 && hd.indexOf('agreement') !== -1 &&
      (hd.indexOf('value') !== -1 || hd.indexOf('amount') !== -1)) agreementValueCol = h;
  }
  for (let h2 = 0; h2 < hdrs0.length; h2++) {
    const hd2 = String(hdrs0[h2] || '').trim().toLowerCase();
    if (poCol < 0 && hd2 === 'po') { poCol = h2; break; }
  }
  if (agrCol < 0) agrCol = 8;     // col I fallback
  if (poCol < 0) poCol = 10;      // col K fallback
  if (poPdfCol < 0) poPdfCol = 11; // col L fallback
  if (cycleCol < 0) cycleCol = 14; // col O fallback
  if (poValidityCol < 0) poValidityCol = 12; // col M fallback
  return { agrCol, poCol, poPdfCol, cycleCol, poValidityCol, poValueCol, agreementValueCol };
}

/** Appended 2026-09-28, explicit request — a persistent "when was this
 *  record last touched by Save or Submit" stamp, distinct from column V
 *  ("Update"/Action Date), which completeDocStage clears back to blank on
 *  Submit and was never a durable record to begin with. Past the sheet's
 *  real end at the time this was added (39 real headers, indices 0-38) —
 *  appended, never inserted, same convention as AA-AD. Ensuring the header
 *  cell is a cheap no-op once it's there; both Save and Submit call this. */
const RENEWAL_SUBMITTED_DATE_COL = 39; // AN
async function _ensureRenewalSubmittedDateHeader(hdrs0) {
  if (safeStr(hdrs0[RENEWAL_SUBMITTED_DATE_COL]).trim()) return;
  await updateRange(SHEETS.DEPLOYED, `${colLetter(RENEWAL_SUBMITTED_DATE_COL)}1:${colLetter(RENEWAL_SUBMITTED_DATE_COL)}1`, [['Renewal Submitted Date']]);
  hdrs0[RENEWAL_SUBMITTED_DATE_COL] = 'Renewal Submitted Date';
}

/**
 * Approval workflow columns — explicit request 2026-09-29, appended past
 * RENEWAL_SUBMITTED_DATE_COL (indices 40-48 at the time this was added,
 * AO-AW). The DRAFT_* columns exist because Submit (completeDocStage) no
 * longer writes the real PO/PO PDF/Billing Cycle/PO Validity columns at all
 * — see that function's own doc comment for why ("existing renewal/lease
 * data must remain unchanged" until Pushpa approves) — so these are staged
 * here instead, the same way AA-AD already stage Renewed Date/Valid Till/
 * Signed Copy/Remarks, and only get promoted into the real columns by
 * decideRenewalApproval on an Approve decision.
 */
const APPROVAL_STATUS_COL = 40;     // AO — '' | 'Pending' | 'Approved' | 'Sent Back' (older rows: 'Rejected' — see decideRenewalApproval's own comment)
const APPROVAL_REMARKS_COL = 41;    // AP
const APPROVAL_DATE_COL = 42;       // AQ
const APPROVER_COL = 43;            // AR
/** Signed Agreement copy column — exported 2026-12-03 so
 *  pendingUpload.service.js's attachTo targeting (see queuePendingUpload's
 *  own doc comment) can patch this exact cell once a background-retried
 *  Drive upload finally succeeds, without duplicating the literal. */
export const SIGNED_COPY_COL = 28;  // AC
const DRAFT_PO_NO_COL = 44;         // AS
export const DRAFT_PO_FILE_COL = 45; // AT — exported 2026-12-03, same reason as SIGNED_COPY_COL above.
const DRAFT_BILLING_CYCLE_COL = 46; // AU
const DRAFT_PO_VALIDITY_COL = 47;   // AV
const SUBMITTED_BY_COL = 48;        // AW — who clicked Submit, read back by decideRenewalApproval for the Renewal Log's "Updated By"
// Deployed column 49 (AX) is DEPLOYED_EMAIL_ID_COL (see its own export below)
// — AY is the next free column. Explicit request 2026-10-10: shown
// everywhere (table, detail modal, form) unlike every other Rate/Amount-
// style field in this app (isRateOrAmountHeader hides those system-wide) —
// a deliberate exception for this one field, scoped to the specific views
// that read item.draftPoValue by name, not the generic all-headers dump.
const DRAFT_PO_VALUE_COL = 50;      // AY
// AZ — next free column. Explicit request 2026-11-03 ("add the two oprion
// po value and agremenet value"): same shown-everywhere exception as
// DRAFT_PO_VALUE_COL just above (isRateOrAmountHeader does NOT hide this one).
const DRAFT_AGREEMENT_VALUE_COL = 51; // AZ
// BA — next free column. Explicit request 2026-11-03 ("add the Po renew
// date"): when the PO itself was renewed/raised — PO's own counterpart to
// Renewed Date (AA), distinct from PO Valid Date (DRAFT_PO_VALIDITY_COL),
// which is the PO's expiry, not when it was raised.
const DRAFT_PO_RENEW_DATE_COL = 52; // BA
// BB — next free column. Explicit request 2026-11-04 ("add this renew from
// other file upload"): a third, generic attachment alongside Signed Copy
// (Agreement basis) and PO File (PO basis) — for a renewal document that's
// neither of those (e.g. a covering letter, an addendum).
export const DRAFT_OTHER_FILE_COL = 53; // BB — exported 2026-12-03, same reason as SIGNED_COPY_COL above.

const APPROVAL_COL_HEADERS = {
  [APPROVAL_STATUS_COL]: 'Approval Status',
  [APPROVAL_REMARKS_COL]: 'Approval Remarks',
  [APPROVAL_DATE_COL]: 'Approval Date',
  [APPROVER_COL]: 'Approver',
  [DRAFT_PO_NO_COL]: 'Draft PO No',
  [DRAFT_PO_FILE_COL]: 'Draft PO File URL',
  [DRAFT_BILLING_CYCLE_COL]: 'Draft Billing Cycle',
  [DRAFT_PO_VALIDITY_COL]: 'Draft PO Validity',
  [SUBMITTED_BY_COL]: 'Submitted By',
  [DRAFT_PO_VALUE_COL]: 'Draft PO Value',
  [DRAFT_AGREEMENT_VALUE_COL]: 'Draft Agreement Value',
  [DRAFT_PO_RENEW_DATE_COL]: 'Draft PO Renew Date',
  [DRAFT_OTHER_FILE_COL]: 'Draft Other File URL'
};
async function _ensureApprovalColumnsHeader(hdrs0) {
  const missing = Object.keys(APPROVAL_COL_HEADERS).map(Number).filter((c) => !safeStr(hdrs0[c]).trim());
  for (const c of missing) {
    await updateRange(SHEETS.DEPLOYED, `${colLetter(c)}1:${colLetter(c)}1`, [[APPROVAL_COL_HEADERS[c]]]);
    hdrs0[c] = APPROVAL_COL_HEADERS[c];
  }
}

/** Explicit request 2026-10-01: "whenever a container is marked as Off-Lease
 *  or Renewed, automatically record... the email ID of the user who
 *  performed that action" — appended past SUBMITTED_BY_COL (48), the real
 *  live sheet's actual last column at the time this was added. Written
 *  alongside V (Update)/W (Status) at every place THIS APP sets them to a
 *  real value (the Renew/Off-Lease action itself), left untouched when V/W
 *  clear as part of forward progress (e.g. an Agreement finally gets
 *  uploaded), and cleared back to blank only at a genuine undo (Send Back /
 *  Reject-and-cancel) — same "revert what the action wrote" scope as those
 *  functions already clearing V/W.
 *
 *  ensureColumnCount before writing a header past the live grid's current
 *  width — see refunds.service.js's _ensureRefundsHeaderWidth and
 *  roles.service.js's _ensureTeamHeaderWidth for the "exceeds grid limits"
 *  incident this guards against; _ensureApprovalColumnsHeader above predates
 *  that lesson and only worked because the grid happened to already be wide
 *  enough. */
export const DEPLOYED_EMAIL_ID_COL = 49; // AX
let deployedEmailIdHeaderChecked = false;
export async function _ensureDeployedEmailIdHeader() {
  if (deployedEmailIdHeaderChecked) return;
  deployedEmailIdHeaderChecked = true;
  const { headers } = await getSheetData(SHEETS.DEPLOYED).catch(() => ({ headers: [] }));
  if (!headers.length || safeStr(headers[DEPLOYED_EMAIL_ID_COL]).trim()) return;
  await ensureColumnCount(SHEETS.DEPLOYED, DEPLOYED_EMAIL_ID_COL + 1);
  await updateRange(SHEETS.DEPLOYED, `${colLetter(DEPLOYED_EMAIL_ID_COL)}1:${colLetter(DEPLOYED_EMAIL_ID_COL)}1`, [['Email ID']]);
}

/**
 * "Save" (draft) for the Documents stage — explicit request 2026-09-28,
 * alongside completeDocStage below ("Submit"). Writes whichever of AA-AD
 * (Renewed Date/Valid Till/Signed Copy/Remarks) plus the DRAFT_* PO/PO File/
 * Billing Cycle/PO Validity columns were actually provided — a later
 * edit-and-resubmit reopens to its own prior draft, not blank fields, since
 * getExpiryDataByFilter's 'documents'/'approval' branches surface these same
 * columns back to the caller. Permissive on purpose (nothing is required): a
 * draft is allowed to be partial, unlike Submit.
 *
 * REDESIGNED 2026-09-29 (approval workflow, explicit request): this used to
 * also write the REAL Agreement/PO/PO PDF/Billing Cycle/PO Validity columns
 * (the ones the rest of the app reads) — now writes ONLY the draft/staging
 * ones. Nothing about the actual, live renewal record may change before
 * Pushpa approves it, and Save happens well before that; only
 * decideRenewalApproval ever touches the real columns now.
 *
 * Deliberately does NOT touch: Valid Upto (H/X), Update/Status (V/W — must
 * stay 'documents pending'), Approval Status (untouched until Submit sets it
 * to 'Pending'), the Renewal Log, or any notification. Only
 * RENEWAL_SUBMITTED_DATE_COL is stamped, same column Submit also stamps —
 * whichever action ran most recently is what that column shows.
 */
export async function saveRenewalDraft(containerNo, renewedDate, validTill, signedCopyUrl, remarks, poNo, poFileUrl, billingCycle, callerEmail, poValidity, knownRow, poValue, agreementValue, poRenewDate, otherFileUrl) {
  await checkActionPermission('renew', callerEmail);
  return withSheetLock(SHEETS.DEPLOYED, async () => {
    if (!containerNo || String(containerNo).trim() === '') throw new AppError('Container number is required');

    const { headers, rows } = await getSheetData(SHEETS.DEPLOYED);
    if (!rows.length) throw new AppError('No data rows');
    const hdrs0 = headers.slice();

    const targetRow = _resolveDeployedRow(containerNo, rows, knownRow);
    if (targetRow === -1) throw notFound(`Not found: ${containerNo}`);
    const matchedRow = rows[targetRow - 2];
    if (String(matchedRow[22] || '').trim().toLowerCase() !== 'documents pending') return 'INVALID_STATE';
    // Explicit request 2026-12-03: a container already sitting in Approval
    // Pending (e.g. Nov's submission awaiting Pushpa) must not be silently
    // overwritten by a second Save/Submit (e.g. Dec's) before she decides —
    // there's only one staging slot (AA-AD/DRAFT_*) per container, so a
    // second write before the first is resolved just destroys it with no
    // trace. Block it instead of overwriting.
    if (String(matchedRow[APPROVAL_STATUS_COL] || '').trim() === 'Pending') return 'ALREADY_PENDING_APPROVAL';

    await _ensureRenewalSubmittedDateHeader(hdrs0);
    await _ensureApprovalColumnsHeader(hdrs0);

    const updates = [];
    if (renewedDate) updates.push({ range: `'${SHEETS.DEPLOYED}'!AA${targetRow}`, values: [[fmtCellDate(renewedDate)]] });
    if (validTill) updates.push({ range: `'${SHEETS.DEPLOYED}'!AB${targetRow}`, values: [[fmtCellDate(validTill)]] });
    if (signedCopyUrl) updates.push({ range: `'${SHEETS.DEPLOYED}'!AC${targetRow}`, values: [[signedCopyUrl]] });
    if (remarks) updates.push({ range: `'${SHEETS.DEPLOYED}'!AD${targetRow}`, values: [[remarks]] });
    if (poNo) updates.push({ range: `'${SHEETS.DEPLOYED}'!${colLetter(DRAFT_PO_NO_COL)}${targetRow}`, values: [[poNo]] });
    if (poFileUrl) updates.push({ range: `'${SHEETS.DEPLOYED}'!${colLetter(DRAFT_PO_FILE_COL)}${targetRow}`, values: [[poFileUrl]] });
    if (billingCycle) updates.push({ range: `'${SHEETS.DEPLOYED}'!${colLetter(DRAFT_BILLING_CYCLE_COL)}${targetRow}`, values: [[billingCycle]] });
    if (poValidity) updates.push({ range: `'${SHEETS.DEPLOYED}'!${colLetter(DRAFT_PO_VALIDITY_COL)}${targetRow}`, values: [[fmtCellDate(poValidity)]] });
    if (poValue) updates.push({ range: `'${SHEETS.DEPLOYED}'!${colLetter(DRAFT_PO_VALUE_COL)}${targetRow}`, values: [[poValue]] });
    if (agreementValue) updates.push({ range: `'${SHEETS.DEPLOYED}'!${colLetter(DRAFT_AGREEMENT_VALUE_COL)}${targetRow}`, values: [[agreementValue]] });
    if (poRenewDate) updates.push({ range: `'${SHEETS.DEPLOYED}'!${colLetter(DRAFT_PO_RENEW_DATE_COL)}${targetRow}`, values: [[fmtCellDate(poRenewDate)]] });
    if (otherFileUrl) updates.push({ range: `'${SHEETS.DEPLOYED}'!${colLetter(DRAFT_OTHER_FILE_COL)}${targetRow}`, values: [[otherFileUrl]] });
    updates.push({ range: `'${SHEETS.DEPLOYED}'!${colLetter(RENEWAL_SUBMITTED_DATE_COL)}${targetRow}`, values: [[dmyTime(new Date())]] });

    await batchUpdateValues(updates);
    await patchMongoMirrorRow(SHEETS.DEPLOYED, targetRow, updates);
    cacheRemove(DEPLOYED_RAW_CACHE_KEY);

    return 'Draft saved — still pending';
  });
}

/**
 * Append-only log of every renewal Submit — explicit request 2026-12-03 (the
 * SMPP case: Nov's Submit got silently overwritten by Dec's resubmission
 * before Pushpa decided, because completeDocStage only ever has ONE staging
 * slot — AA-AD/DRAFT_* — per container). Nothing about that single-slot
 * draft/overwrite mechanism changes; this just ALSO keeps every submission's
 * own values around so a superseded one stays visible and independently
 * decidable from decideRenewalSubmissionLog below, instead of vanishing with
 * no trace the moment a newer one overwrites the slot.
 *
 * Mongo-only, no Sheets mirror — same convention as newLeaseQueue.service.js's
 * `_new_lease_queue` (operational queue state, not business data).
 */
const RENEWAL_SUBMISSION_LOG_COLLECTION = 'renewal_submission_log';

function _toRenewalSubmissionLogShape(doc) {
  return {
    id: String(doc._id),
    containerNo: doc.containerNo,
    clientName: doc.clientName,
    rowNum: doc.rowNum,
    submittedAt: doc.submittedAt,
    submittedBy: doc.submittedBy,
    renewedDate: doc.renewedDate,
    validTill: doc.validTill,
    signedCopyUrl: doc.signedCopyUrl,
    remarks: doc.remarks,
    poNo: doc.poNo,
    poFileUrl: doc.poFileUrl,
    billingCycle: doc.billingCycle,
    poValidity: doc.poValidity,
    poValue: doc.poValue,
    agreementValue: doc.agreementValue,
    poRenewDate: doc.poRenewDate,
    otherFileUrl: doc.otherFileUrl
  };
}

/** Every still-undecided entry in the append-only Renewal Submission Log —
 *  see decideRenewalSubmissionLog's own doc comment for why this exists
 *  alongside (not instead of) the ordinary single-slot Approval Pending
 *  list. Oldest first, so an easy-to-forget older submission (like Nov's in
 *  the SMPP case) surfaces above a newer one. */
export async function getPendingRenewalSubmissionLog() {
  const docs = await getCollection(RENEWAL_SUBMISSION_LOG_COLLECTION)
    .find({ status: 'Pending' }).sort({ submittedAt: 1 }).toArray();
  return docs.map(_toRenewalSubmissionLogShape);
}

/**
 * Decide a specific entry from the Renewal Submission Log above — explicit
 * request 2026-12-03. Decides against the log entry's OWN stored values, not
 * whatever currently sits in the draft columns (those may already belong to
 * a different, newer submission) — approving still promotes into the SAME
 * real Deployed columns decideRenewalApproval always has, so "whichever gets
 * approved last wins" falls out naturally, no merge logic needed.
 *
 * "Is this still the live draft, or has it been superseded?" — decided by
 * comparing the Deployed row's CURRENT RENEWAL_SUBMITTED_DATE_COL (AN,
 * stamped fresh by every Submit) against this log entry's own stored
 * `renewalSubmittedStamp`. If they still match (nobody has resubmitted
 * since THIS entry was made), approving it ALSO clears Approval Status and
 * V/W exactly like decideRenewalApproval's Approved branch does, dropping
 * the container out of Pending/Approval Pending too. If they differ, a
 * newer submission has since overwritten the slot — its own status is left
 * completely untouched here; it is a separate, still-pending log entry with
 * its own decision to make.
 *
 * Rejected: touches ONLY this log entry (status -> 'Sent Back'), never the
 * Deployed sheet — this log is a side record of history, not the single
 * source of truth decideRenewalApproval itself still reads for the
 * CURRENT slot's own Approval Status.
 */
export async function decideRenewalSubmissionLog(logId, decision, remarks, callerEmail) {
  await checkActionPermission('renewApproval', callerEmail);
  if (decision !== 'approved' && decision !== 'rejected') throw new AppError('decision must be "approved" or "rejected"');

  const col = getCollection(RENEWAL_SUBMISSION_LOG_COLLECTION);
  let logDoc;
  try {
    logDoc = await col.findOne({ _id: new ObjectId(logId) });
  } catch (e) {
    throw new AppError('Invalid renewal submission log id.');
  }
  if (!logDoc) throw notFound('Renewal submission log entry');
  if (logDoc.status !== 'Pending') return 'ALREADY_DECIDED';

  const stamp = dmyTime(new Date());

  if (decision === 'rejected') {
    await col.updateOne({ _id: logDoc._id }, { $set: {
      status: 'Sent Back', approvalRemarks: remarks || '', approvalDate: stamp, approver: callerEmail || ''
    } });
    try {
      await _sendRenewalRejectionEmail({
        container: logDoc.containerNo, clientName: logDoc.clientName, remarks: remarks || '',
        submittedBy: logDoc.submittedBy, salePersonName: '',
        renewedDate: logDoc.renewedDate, validTillDate: logDoc.validTill,
        signedCopyUrl: logDoc.signedCopyUrl, submissionRemarks: logDoc.remarks,
        poNo: logDoc.poNo, poFileUrl: logDoc.poFileUrl, poValidity: logDoc.poValidity,
        poValue: logDoc.poValue, agreementValue: logDoc.agreementValue,
        poRenewDate: logDoc.poRenewDate, otherFileUrl: logDoc.otherFileUrl, billingCycle: logDoc.billingCycle
      });
    } catch (e) { console.error('[RENEWAL-SUBMISSION-LOG-REJECTION-EMAIL]', e.message); }
    return 'Sent back';
  }

  /* Approved — promote THIS log entry's own values into the real columns,
     same shape decideRenewalApproval's Approved branch already uses.

     MONGO-FIRST since 2026-12-09, for the same reason and in the same sweep
     as decideRenewalApprovalApproveFast ("the user should not be able to
     see this error, they can submit and move ahead"): this branch used to
     read the live sheet and write it synchronously, so a quota hit surfaced
     the raw "Google Sheets API rate limit was hit" banner and lost the
     decision. Everything is resolved from the Mongo mirror and the live
     Sheets work is handed to the outbox.

     Unlike decideRenewalApprovalApproveFast, this one CANNOT replay itself:
     re-entering this function would hit the `status !== 'Pending'` guard
     above — which reads Mongo, already set to 'Approved' by then — and
     return ALREADY_DECIDED without ever writing the sheet. Hence the
     dedicated replay target below, carrying the resolved cells with it. */
  const docs = await getMongoRowsWithKeys(SHEETS.DEPLOYED);
  const { headers: hdrs0 } = await getSheetDataFromMongo(SHEETS.DEPLOYED);
  const found = _resolveDeployedMongoDoc(logDoc.containerNo, docs, logDoc.rowNum);
  if (!found) throw notFound(`Not found: ${logDoc.containerNo}`);
  const matchedRow = found.row;
  const targetRow = logDoc.rowNum ?? (parseInt(found.key.replace('row_', ''), 10) + 2);

  const { agrCol, poCol, poPdfCol, cycleCol, poValidityCol, poValueCol, agreementValueCol } = _resolveRenewalColumns(hdrs0);
  /* The three "old" values the Renewal Log records. Read from the mirror
     rather than with three live getRange calls, which is both faster and
     the whole point of this change — and correct, because the mirror still
     holds the pre-approval values at the moment the user clicks. They are
     captured HERE and carried to the replay, so the log records what was
     actually replaced even if the replay runs minutes later. */
  const oldAgr = safeStr(matchedRow[agrCol]);
  const oldPoNo = safeStr(matchedRow[poCol]);
  const oldPoPdf = safeStr(matchedRow[poPdfCol]);
  const oldPoDate = fmtCellDate(matchedRow[poValidityCol]);
  const oldValidTill = fmtCellDate(matchedRow[7]);

  const { renewedDate, validTill, signedCopyUrl, poNo, poFileUrl, billingCycle, poValidity, poValue, agreementValue, poRenewDate } = logDoc;

  // col index -> value, in place of the old range-keyed updates array: the
  // replay re-resolves the row itself, so a row number must not be baked
  // into the cell addresses here.
  const cells = {};
  if (signedCopyUrl) cells[agrCol] = signedCopyUrl;
  if (poNo) cells[poCol] = poNo;
  if (poFileUrl) cells[poPdfCol] = poFileUrl;
  if (billingCycle) cells[cycleCol] = billingCycle;
  if (poValidity) cells[poValidityCol] = poValidity;
  if (poValue && poValueCol >= 0) cells[poValueCol] = poValue;
  if (agreementValue && agreementValueCol >= 0) cells[agreementValueCol] = agreementValue;
  if (validTill) { cells[7] = validTill; cells[23] = validTill; } // H and X

  // Still the live draft (nobody resubmitted since this entry was made)?
  // Only then does approving it ALSO clear this container's Pending/
  // Approval Pending status — a superseded entry's approval must not
  // disturb whatever newer submission currently owns those columns.
  const stillLive = safeStr(matchedRow[RENEWAL_SUBMITTED_DATE_COL]) === safeStr(logDoc.renewalSubmittedStamp);
  if (stillLive) {
    cells[21] = ''; // V
    cells[22] = ''; // W
    cells[APPROVAL_STATUS_COL] = '';
    cells[APPROVAL_REMARKS_COL] = '';
    cells[APPROVAL_DATE_COL] = '';
    cells[APPROVER_COL] = '';
  }

  const mongoPatch = {};
  for (const [c, v] of Object.entries(cells)) mongoPatch[`row.${c}`] = v;
  await getCollection(SHEETS.DEPLOYED).updateOne({ key: found.key }, { $set: { ...mongoPatch, updatedAt: new Date() } });
  cacheRemove(DEPLOYED_RAW_CACHE_KEY);
  cacheRemoveByPrefix('mytasks_v1');

  await col.updateOne({ _id: logDoc._id }, { $set: {
    status: 'Approved', approvalRemarks: remarks || '', approvalDate: stamp, approver: callerEmail || ''
  } });

  await enqueueSheetReplay('expiry.decideRenewalSubmissionLogSheetWrite', [
    logDoc.containerNo, targetRow, cells,
    {
      container: logDoc.containerNo, clientName: logDoc.clientName,
      poNo, poFileUrl, agreementUrl: signedCopyUrl,
      oldPoNo, oldPoFileUrl: oldPoPdf, oldAgreementUrl: oldAgr,
      validTill, userEmail: logDoc.submittedBy, source: 'Renewal Approval (Pushpa) — Submission Log',
      renewedDate, poValidDate: poValidity, oldValidTill, oldPoDate, poRenewDate,
      poValue, agreementValue, billingCycle
    },
    {
      containerNo: logDoc.containerNo, clientName: logDoc.clientName, approverEmail: callerEmail,
      renewedDateIso: _cellToIso(renewedDate),
      agreementEndIso: validTill ? _cellToIso(validTill) : null,
      agreementUrl: signedCopyUrl,
      poEndIso: poValidity ? _cellToIso(poValidity) : null,
      poNo, poFileUrl
    }
  ], { actor: callerEmail });

  return 'Approved — renewal applied';
}

/** The outbox replay target for decideRenewalSubmissionLog's Approved
 *  branch — the live-Sheets half only; the Mongo mirror and the log entry's
 *  own status are already written by the time this runs.
 *
 *  `cells` is col-index -> value (not pre-built ranges) so the row is
 *  re-resolved live here: between the click and the replay the sheet may
 *  have gained or lost rows, and writing a stale row number would land the
 *  renewal on the wrong container. _logRenewal/_autoLogRenewalHistory live
 *  here too, not in the request path — both already swallow their own
 *  errors, so neither can fail this replay or cause a retry to double-log
 *  the cells. */
export async function decideRenewalSubmissionLogSheetWrite(containerNo, knownRow, cells, logInfo, historyInfo) {
  await withSheetLock(SHEETS.DEPLOYED, async () => {
    const rows = await getRange(SHEETS.DEPLOYED, 'A2:A');
    if (!rows.length) throw new AppError('No data rows');
    const targetRow = _resolveDeployedRow(containerNo, rows, knownRow);
    if (targetRow === -1) throw notFound(`Not found: ${containerNo}`);
    const updates = Object.entries(cells).map(([c, v]) => ({
      range: `'${SHEETS.DEPLOYED}'!${colLetter(Number(c))}${targetRow}`, values: [[v]]
    }));
    if (updates.length) await batchUpdateValues(updates);
    cacheRemove(DEPLOYED_RAW_CACHE_KEY);
  });

  await _logRenewal(logInfo);
  await _autoLogRenewalHistory(historyInfo);
}

/**
 * "Submit" for the Documents stage. REDESIGNED 2026-09-29 (approval
 * workflow, explicit request): submitting no longer applies the renewal —
 * it only stages everything (AA-AD plus the DRAFT_* PO/PO File/Billing
 * Cycle/PO Validity columns — same shape saveRenewalDraft/Save writes,
 * called here unconditionally since Submit's own renewedDate/validTill are
 * required) and hands it to Pushpa Shetty for approval: sets Approval
 * Status = 'Pending', records who submitted it and when, and emails her.
 * The real Agreement/PO/PO PDF/Billing Cycle/PO Validity columns and Valid
 * Upto (H/X) are NOT touched here — see decideRenewalApproval below, the
 * ONLY place those ever change now, and only once she approves. "Existing
 * renewal/lease data must remain unchanged" until then, per the request.
 *
 * Still requires Renewed Date/Valid Till (Submit, unlike Save, needs the
 * core decision made) and still guards on the container actually being in
 * 'documents pending' — unchanged from before this redesign. Leaves V/W
 * (status) exactly as 'documents pending': the record hasn't left the
 * renewal workflow, it has just moved from Renew & Document's "Pending" tab
 * to its "Approval Pending" one (see getExpiryDataByFilter's
 * awaitingApproval split) — from the submitter's point of view, indistinguishable
 * from "removed from Pending", which is what the request asked for.
 */
export async function completeDocStage(containerNo, renewedDate, validTill, signedCopyUrl, remarks, userEmail, poNo, poFileUrl, billingCycle, callerEmail, poValidity, knownRow, poValue, skipEmail, agreementValue, poRenewDate, otherFileUrl, skipLog = false) {
  await checkActionPermission('renew', callerEmail);
  return withSheetLock(SHEETS.DEPLOYED, async () => {
    if (!containerNo || String(containerNo).trim() === '') throw new AppError('Container number is required');
    // Renewed Date (renamed "Agreement Renew Date" on the form) is NOT
    // required — explicit request 2026-11-04 ("this not complusory"), same
    // reasoning Agreement Valid Till already got 2026-10-03 ("this is not
    // complusoly") and the Signed Copy/PO fields below: a renewal can go
    // through on a PO basis alone with no agreement, so there's no
    // agreement renewal date to give either.

    const { headers, rows } = await getSheetData(SHEETS.DEPLOYED);
    if (!rows.length) throw new AppError('No data rows');
    const hdrs0 = headers.slice();

    const targetRow = _resolveDeployedRow(containerNo, rows, knownRow);
    if (targetRow === -1) throw notFound(`Not found: ${containerNo}`);
    const matchedRow = rows[targetRow - 2];
    if (String(matchedRow[22] || '').trim().toLowerCase() !== 'documents pending') return 'INVALID_STATE';
    // Explicit request 2026-12-03: a container already sitting in Approval
    // Pending (e.g. Nov's submission awaiting Pushpa) must not be silently
    // overwritten by a second Save/Submit (e.g. Dec's) before she decides —
    // there's only one staging slot (AA-AD/DRAFT_*) per container, so a
    // second write before the first is resolved just destroys it with no
    // trace. Block it instead of overwriting.
    if (String(matchedRow[APPROVAL_STATUS_COL] || '').trim() === 'Pending') return 'ALREADY_PENDING_APPROVAL';

    await _ensureRenewalSubmittedDateHeader(hdrs0);
    await _ensureApprovalColumnsHeader(hdrs0);

    const stamp = dmyTime(new Date());
    const submittedBy = userEmail || callerEmail || '';
    const updates = [
      { range: `'${SHEETS.DEPLOYED}'!AA${targetRow}`, values: [[fmtCellDate(renewedDate)]] },
      { range: `'${SHEETS.DEPLOYED}'!AB${targetRow}`, values: [[fmtCellDate(validTill)]] },
      { range: `'${SHEETS.DEPLOYED}'!AC${targetRow}`, values: [[signedCopyUrl || '']] },
      { range: `'${SHEETS.DEPLOYED}'!AD${targetRow}`, values: [[remarks || '']] },
      { range: `'${SHEETS.DEPLOYED}'!${colLetter(DRAFT_PO_NO_COL)}${targetRow}`, values: [[poNo || '']] },
      { range: `'${SHEETS.DEPLOYED}'!${colLetter(DRAFT_PO_FILE_COL)}${targetRow}`, values: [[poFileUrl || '']] },
      { range: `'${SHEETS.DEPLOYED}'!${colLetter(DRAFT_BILLING_CYCLE_COL)}${targetRow}`, values: [[billingCycle || '']] },
      { range: `'${SHEETS.DEPLOYED}'!${colLetter(DRAFT_PO_VALIDITY_COL)}${targetRow}`, values: [[poValidity ? fmtCellDate(poValidity) : '']] },
      { range: `'${SHEETS.DEPLOYED}'!${colLetter(DRAFT_PO_VALUE_COL)}${targetRow}`, values: [[poValue || '']] },
      { range: `'${SHEETS.DEPLOYED}'!${colLetter(DRAFT_AGREEMENT_VALUE_COL)}${targetRow}`, values: [[agreementValue || '']] },
      { range: `'${SHEETS.DEPLOYED}'!${colLetter(DRAFT_PO_RENEW_DATE_COL)}${targetRow}`, values: [[poRenewDate ? fmtCellDate(poRenewDate) : '']] },
      { range: `'${SHEETS.DEPLOYED}'!${colLetter(DRAFT_OTHER_FILE_COL)}${targetRow}`, values: [[otherFileUrl || '']] },
      { range: `'${SHEETS.DEPLOYED}'!${colLetter(RENEWAL_SUBMITTED_DATE_COL)}${targetRow}`, values: [[stamp]] },
      // A resubmission after a prior Rejection clears that old decision out —
      // it no longer describes the request now being made.
      { range: `'${SHEETS.DEPLOYED}'!${colLetter(APPROVAL_STATUS_COL)}${targetRow}`, values: [['Pending']] },
      { range: `'${SHEETS.DEPLOYED}'!${colLetter(APPROVAL_REMARKS_COL)}${targetRow}`, values: [['']] },
      { range: `'${SHEETS.DEPLOYED}'!${colLetter(APPROVAL_DATE_COL)}${targetRow}`, values: [['']] },
      { range: `'${SHEETS.DEPLOYED}'!${colLetter(APPROVER_COL)}${targetRow}`, values: [['']] },
      { range: `'${SHEETS.DEPLOYED}'!${colLetter(SUBMITTED_BY_COL)}${targetRow}`, values: [[submittedBy]] }
    ];

    await batchUpdateValues(updates);
    await patchMongoMirrorRow(SHEETS.DEPLOYED, targetRow, updates);
    /* BUG FOUND AND FIXED 2026-09-03 (still applies): a write that changes
       which list this row shows in must bust the 30s _deployedRawValues()
       cache itself, or this page's own post-submit reload reads the
       pre-write snapshot and looks like nothing happened. */
    cacheRemove(DEPLOYED_RAW_CACHE_KEY);
    cacheRemoveByPrefix('mytasks_v1');

    // skipLog: set only when this call is the outbox worker REPLAYING a
    // completeDocStageFast write that already appended this submission's own
    // Renewal Submission Log entry immediately (see that function below) —
    // without this, the log would get a duplicate entry for the same Submit,
    // same "send/log once, from whichever path got there first" convention
    // skipEmail already uses just below.
    if (!skipLog) {
      try {
        await getCollection(RENEWAL_SUBMISSION_LOG_COLLECTION).insertOne({
          containerNo, clientName: _deployedClientName(hdrs0, matchedRow), rowNum: targetRow,
          submittedAt: new Date(), submittedBy, renewalSubmittedStamp: stamp,
          renewedDate: fmtCellDate(renewedDate), validTill: fmtCellDate(validTill),
          signedCopyUrl: signedCopyUrl || '', remarks: remarks || '',
          poNo: poNo || '', poFileUrl: poFileUrl || '', billingCycle: billingCycle || '',
          poValidity: poValidity ? fmtCellDate(poValidity) : '', poValue: poValue || '',
          agreementValue: agreementValue || '', poRenewDate: poRenewDate ? fmtCellDate(poRenewDate) : '',
          otherFileUrl: otherFileUrl || '',
          status: 'Pending', approvalRemarks: '', approvalDate: '', approver: ''
        });
      } catch (e) { console.error('[RENEWAL-SUBMISSION-LOG]', e.message); }
    }

    // skipEmail: set only when this call is the outbox worker REPLAYING a
    // completeDocStageFast write that already sent this email immediately
    // (see that function below) — without this, Pushpa would get the same
    // approval-request email twice, once right away and once again whenever
    // the queued Sheets write actually lands (seconds later, or minutes
    // later under quota pressure).
    if (!skipEmail) {
      try {
        await _sendRenewalApprovalRequestEmail({
          container: containerNo,
          clientName: _deployedClientName(hdrs0, matchedRow),
          renewedDate, validTill, poNo: poNo || '', billingCycle: billingCycle || '',
          submittedBy
        });
      } catch (e) { console.error('[RENEWAL-APPROVAL-EMAIL]', e.message); }
      const emailsCol = findHeaderCol(hdrs0, 'emails');
      await _sendRenewDecisionNotice({
        container: containerNo, clientName: _deployedClientName(hdrs0, matchedRow),
        clientEmailsText: emailsCol >= 0 ? safeStr(matchedRow[emailsCol]) : '',
        renewedDate, validTill, poNo, poValidity, billingCycle, submittedBy
      });
    }

    return 'Submitted for approval — awaiting Pushpa Shetty';
  });
}

/**
 * Mongo-first fast path for saveRenewalDraft ("Save" on the Update
 * Agreement form) — same design as completeDocumentStageFast/
 * saveExpiryActionFast above. Explicit request 2026-10-23: the live-Sheets
 * version above used to hit withQuotaRetry's "already locked out" error
 * during a Sheets quota outage and fail the WHOLE Save with a 500 — the
 * user's filled-in form data was simply lost, with nothing saved anywhere.
 * This always succeeds to Mongo first; the real Sheets write replays in the
 * background once quota allows (jobs/outboxWorker.js), with a persistent
 * log of exactly what's still pending (Sync Status page / _sync_outbox).
 *
 * Skips _ensureRenewalSubmittedDateHeader/_ensureApprovalColumnsHeader
 * (both live Sheets calls — exactly what this path exists to avoid): safe
 * because every container reachable here is already in 'documents pending',
 * meaning an earlier write already created these headers; the replay (the
 * unchanged original saveRenewalDraft) still calls them for real, covering
 * a genuine first-ever case.
 */
export async function saveRenewalDraftFast(containerNo, renewedDate, validTill, signedCopyUrl, remarks, poNo, poFileUrl, billingCycle, callerEmail, poValidity, knownRow, poValue, agreementValue, poRenewDate, otherFileUrl) {
  await checkActionPermission('renew', callerEmail);
  if (!containerNo || String(containerNo).trim() === '') throw new AppError('Container number is required');

  const docs = await getMongoRowsWithKeys(SHEETS.DEPLOYED);
  const found = _resolveDeployedMongoDoc(containerNo, docs, knownRow);
  if (!found) throw notFound(`Not found: ${containerNo}`);
  if (String(found.row[22] || '').trim().toLowerCase() !== 'documents pending') return 'INVALID_STATE';
  if (String(found.row[APPROVAL_STATUS_COL] || '').trim() === 'Pending') return 'ALREADY_PENDING_APPROVAL';

  // Same column set/semantics as the live saveRenewalDraft above (AA-AD,
  // DRAFT_*, RENEWAL_SUBMITTED_DATE_COL) — only write a field if it was
  // actually provided, same "a draft is allowed to be partial" rule.
  const patch = {};
  if (renewedDate) patch['row.26'] = fmtCellDate(renewedDate);
  if (validTill) patch['row.27'] = fmtCellDate(validTill);
  if (signedCopyUrl) patch['row.28'] = signedCopyUrl;
  if (remarks) patch['row.29'] = remarks;
  if (poNo) patch[`row.${DRAFT_PO_NO_COL}`] = poNo;
  if (poFileUrl) patch[`row.${DRAFT_PO_FILE_COL}`] = poFileUrl;
  if (billingCycle) patch[`row.${DRAFT_BILLING_CYCLE_COL}`] = billingCycle;
  if (poValidity) patch[`row.${DRAFT_PO_VALIDITY_COL}`] = fmtCellDate(poValidity);
  if (poValue) patch[`row.${DRAFT_PO_VALUE_COL}`] = poValue;
  if (agreementValue) patch[`row.${DRAFT_AGREEMENT_VALUE_COL}`] = agreementValue;
  if (poRenewDate) patch[`row.${DRAFT_PO_RENEW_DATE_COL}`] = fmtCellDate(poRenewDate);
  if (otherFileUrl) patch[`row.${DRAFT_OTHER_FILE_COL}`] = otherFileUrl;
  patch[`row.${RENEWAL_SUBMITTED_DATE_COL}`] = dmyTime(new Date());

  await getCollection(SHEETS.DEPLOYED).updateOne({ key: found.key }, { $set: { ...patch, updatedAt: new Date() } });
  cacheRemove(DEPLOYED_RAW_CACHE_KEY); // so the very next read (this page's own reload) sees it instantly, not up to 30s later

  // Resolved row through to the replay — see completeDocumentStageFast's
  // identical note above on why (the live write must target the SAME row
  // this Mongo patch just did, not re-search by container number later).
  const resolvedRow = knownRow ?? (parseInt(found.key.replace('row_', ''), 10) + 2);
  await enqueueSheetReplay('expiry.saveRenewalDraft', [containerNo, renewedDate, validTill, signedCopyUrl, remarks, poNo, poFileUrl, billingCycle, callerEmail, poValidity, resolvedRow, poValue, agreementValue, poRenewDate, otherFileUrl], { actor: callerEmail });

  return 'Draft saved — still pending';
}

/**
 * Mongo-first fast path for completeDocStage ("Submit" on the Update
 * Agreement form) — same design and same motivation as
 * saveRenewalDraftFast immediately above. The one real difference: the
 * live completeDocStage also sends Pushpa an approval-request email as
 * part of the same call. That email is sent HERE instead, immediately —
 * Mongo already has everything it needs (the whole approval workflow
 * reviews the STAGED data, which Mongo now holds, not the live Sheet cell)
 * — and the replayed completeDocStage call is passed skipEmail=true so
 * Pushpa doesn't get it a second time once the real Sheets write lands,
 * possibly minutes later under quota pressure.
 */
export async function completeDocStageFast(containerNo, renewedDate, validTill, signedCopyUrl, remarks, userEmail, poNo, poFileUrl, billingCycle, callerEmail, poValidity, knownRow, poValue, agreementValue, poRenewDate, otherFileUrl) {
  await checkActionPermission('renew', callerEmail);
  if (!containerNo || String(containerNo).trim() === '') throw new AppError('Container number is required');
  // Renewed Date not required — see completeDocStage's identical note above.

  const docs = await getMongoRowsWithKeys(SHEETS.DEPLOYED);
  const found = _resolveDeployedMongoDoc(containerNo, docs, knownRow);
  if (!found) throw notFound(`Not found: ${containerNo}`);
  if (String(found.row[22] || '').trim().toLowerCase() !== 'documents pending') return 'INVALID_STATE';
  if (String(found.row[APPROVAL_STATUS_COL] || '').trim() === 'Pending') return 'ALREADY_PENDING_APPROVAL';

  const stamp = dmyTime(new Date());
  const submittedBy = userEmail || callerEmail || '';
  const patch = {
    'row.26': fmtCellDate(renewedDate),
    'row.27': fmtCellDate(validTill),
    'row.28': signedCopyUrl || '',
    'row.29': remarks || '',
    [`row.${DRAFT_PO_NO_COL}`]: poNo || '',
    [`row.${DRAFT_PO_FILE_COL}`]: poFileUrl || '',
    [`row.${DRAFT_BILLING_CYCLE_COL}`]: billingCycle || '',
    [`row.${DRAFT_PO_VALIDITY_COL}`]: poValidity ? fmtCellDate(poValidity) : '',
    [`row.${DRAFT_PO_VALUE_COL}`]: poValue || '',
    [`row.${DRAFT_AGREEMENT_VALUE_COL}`]: agreementValue || '',
    [`row.${DRAFT_PO_RENEW_DATE_COL}`]: poRenewDate ? fmtCellDate(poRenewDate) : '',
    [`row.${DRAFT_OTHER_FILE_COL}`]: otherFileUrl || '',
    [`row.${RENEWAL_SUBMITTED_DATE_COL}`]: stamp,
    // A resubmission after a prior Rejection clears that old decision out —
    // same as the live version above.
    [`row.${APPROVAL_STATUS_COL}`]: 'Pending',
    [`row.${APPROVAL_REMARKS_COL}`]: '',
    [`row.${APPROVAL_DATE_COL}`]: '',
    [`row.${APPROVER_COL}`]: '',
    [`row.${SUBMITTED_BY_COL}`]: submittedBy
  };

  await getCollection(SHEETS.DEPLOYED).updateOne({ key: found.key }, { $set: { ...patch, updatedAt: new Date() } });
  cacheRemove(DEPLOYED_RAW_CACHE_KEY);
  cacheRemoveByPrefix('mytasks_v1');

  const resolvedRow = knownRow ?? (parseInt(found.key.replace('row_', ''), 10) + 2);

  // Renewal Submission Log — appended HERE, instantly, same reasoning as the
  // approval email just below: Mongo already has everything this entry
  // needs, and the queued live replay (skipLog=true, last arg) must not add
  // a second, duplicate entry for the same Submit. See
  // RENEWAL_SUBMISSION_LOG_COLLECTION's own doc comment above completeDocStage.
  try {
    await getCollection(RENEWAL_SUBMISSION_LOG_COLLECTION).insertOne({
      containerNo, clientName: safeStr(found.row[1]), rowNum: resolvedRow,
      submittedAt: new Date(), submittedBy, renewalSubmittedStamp: stamp,
      renewedDate: fmtCellDate(renewedDate), validTill: fmtCellDate(validTill),
      signedCopyUrl: signedCopyUrl || '', remarks: remarks || '',
      poNo: poNo || '', poFileUrl: poFileUrl || '', billingCycle: billingCycle || '',
      poValidity: poValidity ? fmtCellDate(poValidity) : '', poValue: poValue || '',
      agreementValue: agreementValue || '', poRenewDate: poRenewDate ? fmtCellDate(poRenewDate) : '',
      otherFileUrl: otherFileUrl || '',
      status: 'Pending', approvalRemarks: '', approvalDate: '', approver: ''
    });
  } catch (e) { console.error('[RENEWAL-SUBMISSION-LOG]', e.message); }

  try {
    await _sendRenewalApprovalRequestEmail({
      container: containerNo,
      // B (index 1) = Client Name, fixed position — no live headers
      // available here to do the name-based lookup _deployedClientName
      // does; this whole Fast-path family already treats the Deployed
      // sheet's column layout as fixed (see e.g. the hardcoded 21/22 used
      // throughout saveExpiryActionFast/completeDocumentStageFast above).
      clientName: safeStr(found.row[1]),
      renewedDate, validTill, poNo: poNo || '', billingCycle: billingCycle || '',
      submittedBy
    });
  } catch (e) { console.error('[RENEWAL-APPROVAL-EMAIL]', e.message); }
  await _sendRenewDecisionNotice({
    container: containerNo, clientName: safeStr(found.row[1]),
    clientEmailsText: safeStr(found.row[38]), // "Emails" — same fixed-layout assumption as the rest of this Fast path
    renewedDate, validTill, poNo, poValidity, billingCycle, submittedBy
  });

  await enqueueSheetReplay('expiry.completeDocStage', [containerNo, renewedDate, validTill, signedCopyUrl, remarks, userEmail, poNo, poFileUrl, billingCycle, callerEmail, poValidity, resolvedRow, poValue, true, agreementValue, poRenewDate, otherFileUrl, true], { actor: callerEmail });

  return 'Submitted for approval — awaiting Pushpa Shetty';
}

/**
 * Pushpa's Approve/Reject decision — explicit request 2026-09-29. Guarded on
 * Approval Status already being 'Pending' (set by completeDocStage above).
 * This is now the ONLY place the real Agreement/PO/PO PDF/Billing Cycle/PO
 * Validity columns and Valid Upto (H/X) actually change — completeDocStage
 * only ever stages the DRAFT_ / AA-AD columns, never the real ones, so
 * nothing is "updated as Renewed" until this runs, per the request.
 *
 * Approved: promotes the staged draft into the real columns exactly like
 * the OLD completeDocStage used to do directly (same "capture old values
 * first, for the Renewal Log" shape, same H/X push, same V/W clear —
 * finished, drops out of both Pending and Approval Pending), then logs +
 * sends the existing renewal-completed notification, crediting the ORIGINAL
 * submitter (SUBMITTED_BY_COL) as "Updated By", not the approver.
 *
 * Rejected: only Approval Status/Remarks/Date/Approver change. V/W stays
 * 'documents pending' — Approval Status is no longer 'Pending', so
 * getExpiryDataByFilter's own split puts it back in the ordinary "Pending"
 * tab (not Approval Pending) for the submitter to fix and resubmit. Nothing
 * in the main system is touched. Notifies the row's own Sale Person +
 * Shivani Dhall, per the request.
 */
export async function decideRenewalApproval(containerNo, decision, remarks, callerEmail, knownRow, skipEmail = false) {
  await checkActionPermission('renewApproval', callerEmail);
  if (decision !== 'approved' && decision !== 'rejected') throw new AppError('decision must be "approved" or "rejected"');

  return withSheetLock(SHEETS.DEPLOYED, async () => {
    if (!containerNo || String(containerNo).trim() === '') throw new AppError('Container number is required');

    const { headers, rows } = await getSheetData(SHEETS.DEPLOYED);
    if (!rows.length) throw new AppError('No data rows');
    const hdrs0 = headers.slice();

    const targetRow = _resolveDeployedRow(containerNo, rows, knownRow);
    if (targetRow === -1) throw notFound(`Not found: ${containerNo}`);
    const matchedRow = rows[targetRow - 2];
    if (String(matchedRow[APPROVAL_STATUS_COL] || '').trim().toLowerCase() !== 'pending') return 'INVALID_STATE';

    const stamp = dmyTime(new Date());
    /* BUG FOUND AND FIXED 2026-10-29 ("mail reject... database col mai bhi
       reject aaraha hai", re: Renew Approval's "Send Back" button): the
       2026-10-10 relabel only changed what the UI/email SAID, deliberately
       leaving the stored cell value as 'Rejected' (see that commit's own
       comment, still on CompleteDocumentModal.jsx) to avoid touching every
       read site. Now writing 'Sent Back' here too, since the raw sheet
       column and the email were still confusingly showing "Reject" even
       though the button and banner say "Send Back". Every read site that
       compares against this value (RenewDocumentPage.jsx's status filter/
       badge, CompleteDocumentModal.jsx's banner) now accepts EITHER string
       — see isRenewalSentBack below — so existing rows already written as
       'Rejected' keep displaying correctly; only NEW decisions write the
       new label. */
    const updates = [
      { range: `'${SHEETS.DEPLOYED}'!${colLetter(APPROVAL_STATUS_COL)}${targetRow}`, values: [[decision === 'approved' ? 'Approved' : 'Sent Back']] },
      { range: `'${SHEETS.DEPLOYED}'!${colLetter(APPROVAL_REMARKS_COL)}${targetRow}`, values: [[remarks || '']] },
      { range: `'${SHEETS.DEPLOYED}'!${colLetter(APPROVAL_DATE_COL)}${targetRow}`, values: [[stamp]] },
      { range: `'${SHEETS.DEPLOYED}'!${colLetter(APPROVER_COL)}${targetRow}`, values: [[callerEmail || '']] }
    ];

    const submittedBy = safeStr(matchedRow[SUBMITTED_BY_COL]);
    const validTillDraft = safeStr(matchedRow[27]); // AB, staged by Submit
    const clientName = _deployedClientName(hdrs0, matchedRow);

    if (decision === 'rejected') {
      await batchUpdateValues(updates);
      await patchMongoMirrorRow(SHEETS.DEPLOYED, targetRow, updates);
      cacheRemove(DEPLOYED_RAW_CACHE_KEY);

      // skipEmail — set when decideRenewalApprovalRejectFast already sent
      // this from Mongo data moments ago and this call is just its
      // background replay catching the real Sheets cell up; same
      // "send once, from whichever path got there first" convention as
      // completeDocStageFast's own skipEmail.
      if (!skipEmail) try {
        const salePersonColIdx = hdrs0.findIndex((h) => String(h || '').trim().toLowerCase() === 'sale person');
        const salePersonName = salePersonColIdx >= 0 ? safeStr(matchedRow[salePersonColIdx]) : '';
        /* Explicit request 2026-10-29 ("jo renew kiya hai uska data and
           remaks... sab bhi dikh na chahiye hai"): the email used to carry
           only Container/Client/Submitted By/the send-back reason — none of
           what was actually SUBMITTED (what the email is about in the first
           place). Same AA-AD/AS-AY draft columns formFromDraft's own
           pre-fill reads (CompleteDocumentModal.jsx) — this is the exact
           same submission, just read straight from the sheet instead of
           round-tripping through the frontend. */
        await _sendRenewalRejectionEmail({
          container: containerNo, clientName, remarks: remarks || '',
          submittedBy, salePersonName,
          renewedDate: fmtCellDate(matchedRow[26]),
          validTillDate: fmtCellDate(matchedRow[27]),
          signedCopyUrl: safeStr(matchedRow[28]),
          submissionRemarks: safeStr(matchedRow[29]),
          poNo: safeStr(matchedRow[DRAFT_PO_NO_COL]),
          poFileUrl: safeStr(matchedRow[DRAFT_PO_FILE_COL]),
          poValidity: fmtCellDate(matchedRow[DRAFT_PO_VALIDITY_COL]),
          poValue: safeStr(matchedRow[DRAFT_PO_VALUE_COL]),
          agreementValue: safeStr(matchedRow[DRAFT_AGREEMENT_VALUE_COL]),
          poRenewDate: fmtCellDate(matchedRow[DRAFT_PO_RENEW_DATE_COL]),
          otherFileUrl: safeStr(matchedRow[DRAFT_OTHER_FILE_COL]),
          billingCycle: safeStr(matchedRow[DRAFT_BILLING_CYCLE_COL])
        });
      } catch (e) { console.error('[RENEWAL-REJECTION-EMAIL]', e.message); }

      return 'Rejected — sent back to Pending';
    }

    // Approved — promote the staged draft into the real columns.
    const { agrCol, poCol, poPdfCol, cycleCol, poValidityCol, poValueCol, agreementValueCol } = _resolveRenewalColumns(hdrs0);
    const [oldAgrCell, oldPoNoCell, oldPoPdfCell] = await Promise.all([
      getRange(SHEETS.DEPLOYED, `${colLetter(agrCol)}${targetRow}:${colLetter(agrCol)}${targetRow}`),
      getRange(SHEETS.DEPLOYED, `${colLetter(poCol)}${targetRow}:${colLetter(poCol)}${targetRow}`),
      getRange(SHEETS.DEPLOYED, `${colLetter(poPdfCol)}${targetRow}:${colLetter(poPdfCol)}${targetRow}`)
    ]);
    const oldAgr = safeStr(oldAgrCell?.[0]?.[0]);
    const oldPoNo = safeStr(oldPoNoCell?.[0]?.[0]);
    const oldPoPdf = safeStr(oldPoPdfCell?.[0]?.[0]);
    // Old PO Date (explicit request 2026-10-16) — the PO Validity value
    // this approval is about to overwrite. Read straight from matchedRow
    // (captured at the top of this function, before any writes), same as
    // Old Agreement Date's matchedRow[7] — no extra getRange call needed.
    const oldPoDate = fmtCellDate(matchedRow[poValidityCol]);

    const signedCopyUrl = safeStr(matchedRow[28]); // AC
    const poNo = safeStr(matchedRow[DRAFT_PO_NO_COL]);
    const poFileUrl = safeStr(matchedRow[DRAFT_PO_FILE_COL]);
    const billingCycle = safeStr(matchedRow[DRAFT_BILLING_CYCLE_COL]);
    const poValidity = safeStr(matchedRow[DRAFT_PO_VALIDITY_COL]);
    const poValue = safeStr(matchedRow[DRAFT_PO_VALUE_COL]);
    const agreementValue = safeStr(matchedRow[DRAFT_AGREEMENT_VALUE_COL]);

    if (signedCopyUrl) updates.push({ range: `'${SHEETS.DEPLOYED}'!${colLetter(agrCol)}${targetRow}`, values: [[signedCopyUrl]] });
    if (poNo) updates.push({ range: `'${SHEETS.DEPLOYED}'!${colLetter(poCol)}${targetRow}`, values: [[poNo]] });
    if (poFileUrl) updates.push({ range: `'${SHEETS.DEPLOYED}'!${colLetter(poPdfCol)}${targetRow}`, values: [[poFileUrl]] });
    if (billingCycle) updates.push({ range: `'${SHEETS.DEPLOYED}'!${colLetter(cycleCol)}${targetRow}`, values: [[billingCycle]] });
    if (poValidity) updates.push({ range: `'${SHEETS.DEPLOYED}'!${colLetter(poValidityCol)}${targetRow}`, values: [[poValidity]] });
    // poValueCol/agreementValueCol are -1 (no real column found) on most
    // sheets today — see _resolveRenewalColumns' own doc comment; this
    // simply does nothing until one exists.
    if (poValue && poValueCol >= 0) updates.push({ range: `'${SHEETS.DEPLOYED}'!${colLetter(poValueCol)}${targetRow}`, values: [[poValue]] });
    if (agreementValue && agreementValueCol >= 0) updates.push({ range: `'${SHEETS.DEPLOYED}'!${colLetter(agreementValueCol)}${targetRow}`, values: [[agreementValue]] });
    if (validTillDraft) {
      updates.push({ range: `'${SHEETS.DEPLOYED}'!H${targetRow}`, values: [[validTillDraft]] });
      updates.push({ range: `'${SHEETS.DEPLOYED}'!X${targetRow}`, values: [[validTillDraft]] });
    }
    updates.push({ range: `'${SHEETS.DEPLOYED}'!V${targetRow}`, values: [['']] });
    updates.push({ range: `'${SHEETS.DEPLOYED}'!W${targetRow}`, values: [['']] });

    await batchUpdateValues(updates);
    await patchMongoMirrorRow(SHEETS.DEPLOYED, targetRow, updates);
    cacheRemove(DEPLOYED_RAW_CACHE_KEY);
    cacheRemoveByPrefix('mytasks_v1');

    await _logRenewal({
      container: containerNo, clientName,
      poNo, poFileUrl, agreementUrl: signedCopyUrl,
      oldPoNo, oldPoFileUrl: oldPoPdf, oldAgreementUrl: oldAgr,
      validTill: fmtCellDate(validTillDraft), userEmail: submittedBy, source: 'Renewal Approval (Pushpa)',
      // New columns (explicit request 2026-10-16) — the start date entered
      // on the Documents form (AA, staged by Save/Submit, still present on
      // matchedRow from the read at the top of this function) and the PO's
      // own valid-till, plus the Agreement valid-till THIS approval is
      // about to overwrite (matchedRow[7] — col H, read before any of the
      // updates above were applied).
      renewedDate: safeStr(matchedRow[26]), poValidDate: poValidity, oldValidTill: fmtCellDate(matchedRow[7]), oldPoDate,
      poRenewDate: fmtCellDate(matchedRow[DRAFT_PO_RENEW_DATE_COL]),
      poValue, agreementValue, billingCycle
    });

    await _autoLogRenewalHistory({
      containerNo, clientName, approverEmail: callerEmail,
      renewedDateIso: _cellToIso(matchedRow[26]),
      agreementEndIso: validTillDraft ? _cellToIso(validTillDraft) : null,
      agreementUrl: signedCopyUrl,
      poEndIso: poValidity ? _cellToIso(poValidity) : null,
      poNo, poFileUrl
    });

    return 'Approved — renewal applied';
  });
}

/**
 * Mongo-first fast path for decideRenewalApproval's REJECTED/"Send Back"
 * branch only — explicit request 2026-10-29 ("pls solve this error", the
 * same "Google Sheets API rate limit" failure already fixed for Save/
 * Submit, now hit on Pushpa's own Approve/Send Back decision). Same design
 * as saveRenewalDraftFast/completeDocStageFast above: always succeeds to
 * Mongo first, the real Sheets write replays in the background once quota
 * allows, with a persistent log of exactly what's still pending.
 *
 * Deliberately NOT covering the 'approved' decision: that branch reads
 * several OLD cell values live (for the Renewal Log's audit trail) and then
 * promotes the staged draft into the REAL Agreement/PO/PO PDF/Billing
 * Cycle/PO Validity columns plus a separate Renewal Log append — a
 * materially bigger, financial-document-adjacent write than this one's 4
 * cells, and not the action failing in the report that prompted this fix
 * (Pushpa was Sending Back, not Approving). Still goes through the
 * original, unchanged, live decideRenewalApproval — same robustness it
 * always had, not worse than before this fix.
 */
export async function decideRenewalApprovalRejectFast(containerNo, remarks, callerEmail, knownRow) {
  await checkActionPermission('renewApproval', callerEmail);
  if (!containerNo || String(containerNo).trim() === '') throw new AppError('Container number is required');

  /* Headers ARE read here, unlike saveRenewalDraftFast/completeDocStageFast
     above — this path needs them for the SAME salePersonName/clientName
     resolution the live decideRenewalApproval uses (by header name, not a
     fixed index — Sale Person's column position isn't guaranteed). Fetched
     separately from the row/key resolution below rather than destructuring
     getSheetDataFromMongo's own `rows`: that function's rows are NOT
     guaranteed to be in sheet-row order (no .sort() — see its own
     definition in mongoSheetData.service.js), unlike getMongoRowsWithKeys'
     rows, which ARE explicitly sorted by the row_N suffix. Using
     getSheetDataFromMongo's unordered rows with _resolveDeployedRow's own
     positional "row = i+2" math would risk patching the WRONG container's
     row — caught in review before this ever ran. Both calls are still pure
     Mongo (the second internally cached too, mongo_raw_v1:Deployed sheet),
     so this stays just as resilient to a Sheets quota outage either way. */
  const [{ headers: hdrs0 }, docs] = await Promise.all([
    getSheetDataFromMongo(SHEETS.DEPLOYED),
    getMongoRowsWithKeys(SHEETS.DEPLOYED)
  ]);
  const found = _resolveDeployedMongoDoc(containerNo, docs, knownRow);
  if (!found) throw notFound(`Not found: ${containerNo}`);
  const matchedRow = found.row;
  if (String(matchedRow[APPROVAL_STATUS_COL] || '').trim().toLowerCase() !== 'pending') return 'INVALID_STATE';

  const stamp = dmyTime(new Date());
  const patch = {
    [`row.${APPROVAL_STATUS_COL}`]: 'Sent Back',
    [`row.${APPROVAL_REMARKS_COL}`]: remarks || '',
    [`row.${APPROVAL_DATE_COL}`]: stamp,
    [`row.${APPROVER_COL}`]: callerEmail || ''
  };
  await getCollection(SHEETS.DEPLOYED).updateOne({ key: found.key }, { $set: { ...patch, updatedAt: new Date() } });
  cacheRemove(DEPLOYED_RAW_CACHE_KEY);

  const submittedBy = safeStr(matchedRow[SUBMITTED_BY_COL]);
  const clientName = _deployedClientName(hdrs0, matchedRow);

  try {
    const salePersonColIdx = hdrs0.findIndex((h) => String(h || '').trim().toLowerCase() === 'sale person');
    const salePersonName = salePersonColIdx >= 0 ? safeStr(matchedRow[salePersonColIdx]) : '';
    await _sendRenewalRejectionEmail({
      container: containerNo, clientName, remarks: remarks || '',
      submittedBy, salePersonName,
      renewedDate: fmtCellDate(matchedRow[26]),
      validTillDate: fmtCellDate(matchedRow[27]),
      signedCopyUrl: safeStr(matchedRow[28]),
      submissionRemarks: safeStr(matchedRow[29]),
      poNo: safeStr(matchedRow[DRAFT_PO_NO_COL]),
      poFileUrl: safeStr(matchedRow[DRAFT_PO_FILE_COL]),
      poValidity: fmtCellDate(matchedRow[DRAFT_PO_VALIDITY_COL]),
      poValue: safeStr(matchedRow[DRAFT_PO_VALUE_COL]),
      agreementValue: safeStr(matchedRow[DRAFT_AGREEMENT_VALUE_COL]),
      poRenewDate: fmtCellDate(matchedRow[DRAFT_PO_RENEW_DATE_COL]),
      otherFileUrl: safeStr(matchedRow[DRAFT_OTHER_FILE_COL]),
      billingCycle: safeStr(matchedRow[DRAFT_BILLING_CYCLE_COL])
    });
  } catch (e) { console.error('[RENEWAL-REJECTION-EMAIL]', e.message); }

  const resolvedRow = knownRow ?? (parseInt(found.key.replace('row_', ''), 10) + 2);
  await enqueueSheetReplay('expiry.decideRenewalApproval', [containerNo, 'rejected', remarks, callerEmail, resolvedRow, true], { actor: callerEmail });

  return 'Sent Back — sent back to Pending';
}

/**
 * Mongo-first fast path for decideRenewalApproval's APPROVED branch —
 * explicit report 2026-12-09, with a screenshot of this exact modal showing
 * "Google Sheets API rate limit was hit. Please wait a few minutes before
 * trying again." above the Approve / Send Back buttons: "this issue I am
 * facing again and again... they should be able to submit the form within a
 * second or two and after submitting the form it should get stored in the
 * mongo DB and if the sheet API limit is hit then there should be a sync
 * which will fill the sheet afterwards... the user should not be able to see
 * this error, they can submit and move ahead".
 *
 * This completes the pair. decideRenewalApprovalRejectFast (above) covered
 * Send Back on 2026-10-29 and its doc comment deliberately left Approve on
 * the live path, reasoning that Approve was "a materially bigger,
 * financial-document-adjacent write" and "not the action failing in the
 * report that prompted this fix". That reasoning no longer holds: Approve IS
 * now the failing action, and leaving one of two side-by-side buttons able
 * to throw a raw quota error is exactly the inconsistency being reported.
 * The size of the write is an argument for replaying it reliably, not for
 * running it synchronously — a quota hit mid-way through the live path
 * loses the approval outright, whereas the outbox retries until it lands.
 *
 * The live decideRenewalApproval is reused UNCHANGED as the replay (already
 * registered as 'expiry.decideRenewalApproval'), so the Renewal Log append
 * and the PO/Agreement history auto-log happen there, exactly once, with the
 * old cell values read fresh off the sheet at replay time — the sheet still
 * holds the pre-approval values then, because only Mongo has been patched.
 * That is also why the replay's own `pending` guard still passes.
 */
export async function decideRenewalApprovalApproveFast(containerNo, remarks, callerEmail, knownRow) {
  await checkActionPermission('renewApproval', callerEmail);
  if (!containerNo || String(containerNo).trim() === '') throw new AppError('Container number is required');

  // Headers for the name-based column resolution, rows for the target doc —
  // both pure Mongo, and both for the same reasons spelled out in
  // decideRenewalApprovalRejectFast's own comment (getSheetDataFromMongo's
  // rows are NOT row-ordered; getMongoRowsWithKeys' are).
  const [{ headers: hdrs0 }, docs] = await Promise.all([
    getSheetDataFromMongo(SHEETS.DEPLOYED),
    getMongoRowsWithKeys(SHEETS.DEPLOYED)
  ]);
  const found = _resolveDeployedMongoDoc(containerNo, docs, knownRow);
  if (!found) throw notFound(`Not found: ${containerNo}`);
  const matchedRow = found.row;
  if (String(matchedRow[APPROVAL_STATUS_COL] || '').trim().toLowerCase() !== 'pending') return 'INVALID_STATE';

  /* The same promotion the live Approved branch performs, written to the
     mirror instead of the sheet. Kept deliberately in lockstep with that
     branch — if a column is added there it must be added here too, or the
     UI would show a half-applied renewal until the replay lands. */
  const { agrCol, poCol, poPdfCol, cycleCol, poValidityCol, poValueCol, agreementValueCol } = _resolveRenewalColumns(hdrs0);
  const validTillDraft = safeStr(matchedRow[27]);   // AB, staged by Submit
  const signedCopyUrl = safeStr(matchedRow[28]);    // AC
  const poNo = safeStr(matchedRow[DRAFT_PO_NO_COL]);
  const poFileUrl = safeStr(matchedRow[DRAFT_PO_FILE_COL]);
  const billingCycle = safeStr(matchedRow[DRAFT_BILLING_CYCLE_COL]);
  const poValidity = safeStr(matchedRow[DRAFT_PO_VALIDITY_COL]);
  const poValue = safeStr(matchedRow[DRAFT_PO_VALUE_COL]);
  const agreementValue = safeStr(matchedRow[DRAFT_AGREEMENT_VALUE_COL]);

  const stamp = dmyTime(new Date());
  const patch = {
    [`row.${APPROVAL_STATUS_COL}`]: 'Approved',
    [`row.${APPROVAL_REMARKS_COL}`]: remarks || '',
    [`row.${APPROVAL_DATE_COL}`]: stamp,
    [`row.${APPROVER_COL}`]: callerEmail || ''
  };
  // Each guarded exactly as the live branch guards it: an empty draft value
  // must not blank a real column that already holds something.
  if (signedCopyUrl) patch[`row.${agrCol}`] = signedCopyUrl;
  if (poNo) patch[`row.${poCol}`] = poNo;
  if (poFileUrl) patch[`row.${poPdfCol}`] = poFileUrl;
  if (billingCycle) patch[`row.${cycleCol}`] = billingCycle;
  if (poValidity) patch[`row.${poValidityCol}`] = poValidity;
  // -1 on most sheets today — no real column exists yet, so nothing to set.
  if (poValue && poValueCol >= 0) patch[`row.${poValueCol}`] = poValue;
  if (agreementValue && agreementValueCol >= 0) patch[`row.${agreementValueCol}`] = agreementValue;
  if (validTillDraft) {
    patch['row.7'] = validTillDraft;    // H — Agreement Valid Upto
    patch['row.23'] = validTillDraft;   // X — the renewal-tracking mirror of H
  }
  patch['row.21'] = '';  // V — clears 'documents pending'
  patch['row.22'] = '';  // W

  await getCollection(SHEETS.DEPLOYED).updateOne({ key: found.key }, { $set: { ...patch, updatedAt: new Date() } });
  cacheRemove(DEPLOYED_RAW_CACHE_KEY);
  cacheRemoveByPrefix('mytasks_v1');

  const resolvedRow = knownRow ?? (parseInt(found.key.replace('row_', ''), 10) + 2);
  /* skipEmail=true is passed for symmetry with the reject path, but it is
     inert here: the Approved branch sends no email of its own. Keeping the
     argument list identical to the reject enqueue above means the one
     registered replay kind takes the same shape from both callers. */
  await enqueueSheetReplay('expiry.decideRenewalApproval', [containerNo, 'approved', remarks, callerEmail, resolvedRow, true], { actor: callerEmail });

  return 'Approved — renewal applied';
}

/* ★★★ RENEWAL LOG — every renewal (Update Lease Period + Complete Document
   Stage) appends ONE row here. Creates the "Renewal Log" sheet + headers on
   first use. Never throws — a logging failure must not block the real renewal.
   ALWAYS APPENDS — never looks up or overwrites a prior row for the same
   container (explicit requirement 2026-08-25 — see the identical note on
   verify.service.js's own copy of this function, which both write-paths
   must agree with since they write the same sheet). */
export async function _logRenewal(info) {
  try {
    await insertSheetIfMissing(RENEWAL_LOG_SHEET, RENEWAL_LOG_HEADERS);
    const { headers: curHeaders } = await getSheetData(RENEWAL_LOG_SHEET, undefined, 'A1:1');
    if (curHeaders.length < RENEWAL_LOG_HEADERS.length) {
      const missing = RENEWAL_LOG_HEADERS.slice(curHeaders.length);
      await updateRange(RENEWAL_LOG_SHEET, `${colLetter(curHeaders.length)}1:${colLetter(RENEWAL_LOG_HEADERS.length - 1)}1`, [missing]);
    }
    const stamp = dmyTime(new Date());
    const logRow = [
      stamp, info.container || '', info.clientName || '', info.poNo || '',
      info.poFileUrl || '', info.agreementUrl || '', info.validTill || '', info.userEmail || '',
      info.oldPoNo || '', info.oldPoFileUrl || '', info.oldAgreementUrl || '',
      info.renewedDate || '', info.poValidDate || '', info.oldValidTill || '', info.oldPoDate || '', info.poRenewDate || '',
      info.poValue || '', info.agreementValue || '', info.billingCycle || ''
    ];
    await appendRow(RENEWAL_LOG_SHEET, logRow);
    await appendMongoMirrorRow(RENEWAL_LOG_SHEET, logRow);
    // Same try/catch as the log write above — a mail failure must not be
    // mistaken for the renewal itself failing, and this only ever fires
    // once the append has actually succeeded.
    await _sendRenewalNotification(stamp, info);
  } catch (e) { console.error('[RENEWAL-LOG]', e.message); }
}

/**
 * Explicit request 2026-11-05 ("renew approval automaticlly... agremnet and
 * po wise"): every time a renewal is approved, record the period JUST
 * approved into the same "Master Po and Agreement data" history
 * (poAgreementHistory.service.js) the manual Add Period form writes to — the
 * one feeding the Tracker's coverage grid and timeline chart. Without this,
 * every renewal's PREVIOUS period would need a manual backfill to stay
 * visible once this approval overwrites the current Agreement/PO fields;
 * this makes that automatic going forward (Add Period remains for gaps that
 * already happened before this existed).
 *
 * Logs the period as of THIS approval (start = renewedDate, the date entered
 * on the Documents form; end = the new valid-till) rather than reconstructing
 * the OLD, now-superseded period — there's no reliable OLD start date on
 * file to use (same gap the whole feature exists to work around). This still
 * fully captures history over time: the period approved today is "current"
 * now and gets superseded (and thus needs its history row) only at the NEXT
 * approval, which logs itself the same way then.
 *
 * PO has no start date field anywhere in this system (same note as
 * PoAgreementTrackerPage.jsx's own resolveCoverageRange) — reuses
 * renewedDate as PO's implicit start too, same heuristic the Tracker's own
 * coverage grid already uses for the current period's PO range.
 *
 * Best-effort, same as _logRenewal above — never lets a history-logging
 * failure fail the approval that already succeeded.
 */
async function _autoLogRenewalHistory({ containerNo, clientName, approverEmail, renewedDateIso, agreementEndIso, agreementUrl, poEndIso, poNo, poFileUrl }) {
  try {
    if (renewedDateIso && agreementEndIso) {
      await addPoAgreementHistoryEntry({
        containerNo, clientName, type: 'Agreement',
        startDate: renewedDateIso, endDate: agreementEndIso, fileUrl: agreementUrl,
        enteredBy: approverEmail || 'Auto — Renewal Approval'
      });
    }
    if (renewedDateIso && poEndIso) {
      await addPoAgreementHistoryEntry({
        containerNo, clientName, type: 'PO',
        startDate: renewedDateIso, endDate: poEndIso, fileUrl: poFileUrl, poNo,
        enteredBy: approverEmail || 'Auto — Renewal Approval'
      });
    }
  } catch (e) { console.error('[RENEWAL-HISTORY-AUTOLOG]', e.message); }
}

/** Vertical table, same convention as offlease.service.js's
 *  _sendOffLeaseNotification — one row per RENEWAL_LOG_HEADERS column,
 *  values exactly as just appended above. */
/** Notice to client / sale person / Pushpa / CRM that a container was moved to Renew. */
async function _sendRenewDecisionNotice(i) {
  await sendExpiryDecisionNotice({
    decision: 'Renew', container: i.container, clientName: i.clientName, clientEmailsText: i.clientEmailsText,
    actedBy: i.submittedBy,
    fields: [
      ['Renewed Date', fmtCellDate(i.renewedDate)],
      ['Agreement Valid Till', fmtCellDate(i.validTill)],
      ['PO No', i.poNo || ''],
      ['PO Valid Date', i.poValidity ? fmtCellDate(i.poValidity) : ''],
      ['Billing Cycle', i.billingCycle || '']
    ]
  });
}

async function _sendRenewalNotification(stamp, info) {
  const fields = [
    ['Timestamp', stamp],
    ['Container No', info.container || ''],
    ['Client Name', info.clientName || ''],
    ['PO No', info.poNo || ''],
    ['PO File', info.poFileUrl || ''],
    ['Agreement File', info.agreementUrl || ''],
    ['Agreement Valid Till', info.validTill || ''],
    ['Updated By', info.userEmail || ''],
    ['Old PO No', info.oldPoNo || ''],
    ['Old PO File', info.oldPoFileUrl || ''],
    ['Old Agreement File', info.oldAgreementUrl || '']
  ];

  const subject = `Renew & Document Notification – ${info.container || 'Unknown Container'}`;
  const body = fields.map(([label, val]) => `${label}: ${val || '-'}`).join('\n') + '\n';

  const isUrl = (s) => /^https?:\/\//i.test(s);
  const th = (s) => `<td style="padding:8px 12px;border:1px solid #ddd;background:#f4f4f4;font-weight:bold;font-size:13px;white-space:nowrap;">${s}</td>`;
  const td = (s) => `<td style="padding:8px 12px;border:1px solid #ddd;font-size:13px;">${s ? (isUrl(s) ? `<a href="${s}">${s}</a>` : s) : '-'}</td>`;
  const html = `
    <table style="border-collapse:collapse;font-family:Arial,sans-serif;">
      ${fields.map(([label, val]) => `<tr>${th(label)}${td(val)}</tr>`).join('')}
    </table>
  `;

  // shivani.dhall@crystalgroup.in added 2026-10-06 (explicit request) — she
  // was already notified on Reject (_sendRenewalRejectionEmail below) but not
  // on Approve, so she only ever heard about a renewal when it went wrong.
  await sendMail({ to: 'support@crystalgroup.in, shivani.dhall@crystalgroup.in', subject, body, html });
  console.log(`[RENEWAL-LOG-EMAIL] sent for ${info.container}`);
}

/** Sent by completeDocStage/Submit to Pushpa Shetty — explicit request
 *  2026-09-29 — the trigger for her to open Renew & Document's new Approval
 *  Pending tab and decide. Same vertical-table convention as
 *  _sendRenewalNotification above, one row per field actually being
 *  requested (not the full row — this is a request to review, not a log of
 *  what changed). */
async function _sendRenewalApprovalRequestEmail(info) {
  const fields = [
    ['Container No', info.container || ''],
    ['Client Name', info.clientName || ''],
    ['Renewed Date', info.renewedDate || ''],
    ['Valid Till', info.validTill || ''],
    ['PO No', info.poNo || '-'],
    ['Billing Cycle', info.billingCycle || '-'],
    ['Submitted By', info.submittedBy || '']
  ];
  const subject = `Renewal Approval Needed – ${info.container || 'Unknown Container'}`;
  const body = `A renewal has been submitted and needs your approval in Renew & Document.\n\n`
    + fields.map(([label, val]) => `${label}: ${val || '-'}`).join('\n') + '\n';
  const th = (s) => `<td style="padding:8px 12px;border:1px solid #ddd;background:#f4f4f4;font-weight:bold;font-size:13px;white-space:nowrap;">${s}</td>`;
  const td = (s) => `<td style="padding:8px 12px;border:1px solid #ddd;font-size:13px;">${s || '-'}</td>`;
  const html = `
    <p>A renewal has been submitted and needs your approval in Renew &amp; Document.</p>
    <table style="border-collapse:collapse;font-family:Arial,sans-serif;">
      ${fields.map(([label, val]) => `<tr>${th(label)}${td(val)}</tr>`).join('')}
    </table>
  `;
  await sendMail({ to: 'pushpa.shetty@crystalgroup.in', subject, body, html });
  console.log(`[RENEWAL-APPROVAL-EMAIL] sent for ${info.container}`);
}

/** Sent by decideRenewalApproval on a Send Back decision — explicit request
 *  2026-09-29 — to the row's own Sale Person (resolved by name via
 *  emailForSalePerson; silently skipped if that name isn't one of the
 *  mapped logins, same "best effort" shape the rest of this file's
 *  notifications already use) and unconditionally to Shivani Dhall.
 *
 *  BUG FOUND AND FIXED 2026-10-29 ("this not reject iam send back button"):
 *  this still said "Rejected"/"rejected" throughout, even though the
 *  button, the on-screen banner and (as of today) the stored sheet value
 *  all say "Sent Back" — the ONE place still using the old wording. Renamed
 *  the subject, body copy and the "Rejection Remarks" field label; function
 *  name/log-tag left as-is (internal only, nobody reads those). */
async function _sendRenewalRejectionEmail(info, toOverride) {
  const salePersonEmail = info.salePersonName ? emailForSalePerson(info.salePersonName) : null;
  const toList = toOverride ? [toOverride] : [salePersonEmail, 'shivani.dhall@crystalgroup.in'].filter(Boolean);
  if (!toList.length) return;
  const to = toList.join(', ');

  const identityFields = [
    ['Container No', info.container || ''],
    ['Client Name', info.clientName || ''],
    ['Submitted By', info.submittedBy || '']
  ];
  /* What was actually submitted — explicit request 2026-10-29 ("jo renew
     kiya hai uska data... sab bhi dikh na chahiye hai"), see
     decideRenewalApproval's own comment on where these come from. Only the
     Agreement OR the PO side is usually filled (never both mandatory — same
     "basis" convention CompleteDocumentModal.jsx's own fields use), so blank
     ones just show '-' rather than implying something's missing. */
  const submissionFields = [
    ['Renewed Date', info.renewedDate || ''],
    ['Agreement Valid Till', info.validTillDate || ''],
    ['Signed Copy', info.signedCopyUrl || ''],
    ['Other File', info.otherFileUrl || ''],
    ['PO No', info.poNo || ''],
    ['PO File', info.poFileUrl || ''],
    ['PO Renew Date', info.poRenewDate || ''],
    ['PO Valid Date', info.poValidity || ''],
    ['PO Value', info.poValue || ''],
    ['Agreement Value', info.agreementValue || ''],
    ['Billing Cycle', info.billingCycle || ''],
    ['Submission Remarks', info.submissionRemarks || '']
  ];
  const sendBackFields = [
    ['Send Back Remarks', info.remarks || '']
  ];
  const subject = `Renewal Sent Back – ${info.container || 'Unknown Container'}`;
  const plainLine = ([label, val]) => `${label}: ${val || '-'}`;
  const body = `Pushpa Shetty sent this renewal request back. It is back in Renew & Document's Pending list for correction.\n\n`
    + identityFields.map(plainLine).join('\n') + '\n\n'
    + 'Submitted:\n' + submissionFields.map(plainLine).join('\n') + '\n\n'
    + sendBackFields.map(plainLine).join('\n') + '\n';
  const th = (s) => `<td style="padding:8px 12px;border:1px solid #ddd;background:#f4f4f4;font-weight:bold;font-size:13px;white-space:nowrap;">${s}</td>`;
  const isUrl = (s) => /^https?:\/\//i.test(String(s || ''));
  const td = (s) => `<td style="padding:8px 12px;border:1px solid #ddd;font-size:13px;">${isUrl(s) ? `<a href="${s}">Open</a>` : (s || '-')}</td>`;
  const section = (title, fields) => `
    <p style="font-family:Arial,sans-serif;font-weight:bold;margin-top:16px;">${title}</p>
    <table style="border-collapse:collapse;font-family:Arial,sans-serif;">
      ${fields.map(([label, val]) => `<tr>${th(label)}${td(val)}</tr>`).join('')}
    </table>
  `;
  const html = `
    <p>Pushpa Shetty sent this renewal request back. It is back in Renew &amp; Document's Pending list for correction.</p>
    <table style="border-collapse:collapse;font-family:Arial,sans-serif;">
      ${identityFields.map(([label, val]) => `<tr>${th(label)}${td(val)}</tr>`).join('')}
    </table>
    ${section('Submitted', submissionFields)}
    ${section('Send Back Reason', sendBackFields)}
  `;
  await sendMail({ to, subject, body, html });
  console.log(`[RENEWAL-REJECTION-EMAIL] sent for ${info.container} to ${to}`);
}
