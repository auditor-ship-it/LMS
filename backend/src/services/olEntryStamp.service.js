/**
 * Off-Lease entry stamp, per container AND client — the Deployed sheet's
 * "Update" cell on a row whose Status reads Off-Lease; it is when Stage 1's
 * clock starts.
 *
 * BUG FOUND AND FIXED 2026-12-28 (live report: SITE CABIN 56/59/52 showed
 * "120d 18h Delay" though off-leased only days earlier): the stamp was looked
 * up by container number alone and the FIRST Off-Lease row won. A container
 * name like "Site Cabin 56" belongs to different clients over time, so an
 * earlier client's off-lease (24-Jul-2026, Orbittal) was handed to the new
 * lease (Excellent Projects, 24-Dec-2026). Now every Off-Lease Deployed row
 * is kept per container with its client, and the one matching THIS record's
 * client is used. If the client matches none and there are several rows,
 * nothing is returned rather than guessing a wrong date.
 */
import { safeStr } from '../utils/format.js';
import { normKey } from '../utils/normalize.js';
import { clientMatches } from './stage8.service.js';

/** Map<containerKey, Array<{client, stamp}>> from the Deployed sheet. */
export function buildEntryStampMap(rows, { updCol, stsCol, clientCol = 1 }) {
  const map = new Map();
  if (updCol < 0) return map;
  for (const r of rows) {
    if (stsCol >= 0 && !/off[\s-]?lease/i.test(safeStr(r[stsCol]))) continue;
    const k = normKey(r[0]);
    if (!k) continue;
    const stamp = safeStr(r[updCol]).trim();
    if (!map.has(k)) map.set(k, []);
    map.get(k).push({ client: safeStr(r[clientCol]), stamp });
  }
  return map;
}

/** The entry stamp for this container + client, or ''. */
export function pickEntryStamp(map, container, client) {
  const list = map.get(normKey(container));
  if (!list || !list.length) return '';
  const wanted = safeStr(client).trim();
  if (wanted) {
    const hit = list.find((e) => e.stamp && clientMatches(e.client, wanted));
    if (hit) return hit.stamp;
  }
  const withStamp = list.filter((e) => e.stamp);
  // One candidate only: no ambiguity, same answer the old container-only lookup gave.
  return withStamp.length === 1 ? withStamp[0].stamp : '';
}
