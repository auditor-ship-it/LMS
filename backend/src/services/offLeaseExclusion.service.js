/**
 * "A container that is going Off-Lease gets NO expiry mail" — explicit request
 * 2026-12-25 (Lease Expiry digest listed three Excellent Projects site cabins
 * that were already off-leased).
 *
 * The Deployed sheet's own Status = "Off-Lease" already hides a row from
 * getExpiryDataByFilter('pending'), but that flag is stamped a moment AFTER
 * the container enters Off-Lease Tracking, and not every path stamps it — so
 * every expiry-type digest also checks Off-Lease Tracking itself, via this
 * helper (single source of truth for the rule).
 *
 * Matched on container + client, not container alone: container names such as
 * "Site Cabin 52" are reused across clients, and an old Off-Lease row for one
 * client must never silence the expiry mails of a later lease of the same
 * container to someone else.
 */
import { getSheetDataFromMongo } from './mongoSheetData.service.js';
import { SHEETS } from '../config/sheets.config.js';

const OL_CONTAINER_COL = 0;
const OL_CLIENT_COL = 5;

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

export const offLeaseKey = (container, client) => `${String(container || '').trim().toUpperCase()}|${norm(client)}`;

/** Pure: builds the key set from Off-Lease Tracking rows. */
export function buildOffLeaseKeySet(olRows) {
  const set = new Set();
  for (const r of olRows || []) {
    const c = String(r?.[OL_CONTAINER_COL] || '').trim();
    if (c) set.add(offLeaseKey(c, r[OL_CLIENT_COL]));
  }
  return set;
}

/** Mongo-mirror read (no live Sheets call). */
export async function loadOffLeaseKeySet() {
  const { rows } = await getSheetDataFromMongo(SHEETS.OFF_LEASE_TRACKING);
  return buildOffLeaseKeySet(rows);
}

export const isGoingOffLease = (set, container, client) => set.has(offLeaseKey(container, client));
