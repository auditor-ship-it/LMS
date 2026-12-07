/**
 * The amount a Stage 4A line actually carries forward.
 *
 * Explicit request 2026-12-07: "sitaram ne 3000 kiya hai ... akash sir ne
 * usko kuch nahi kiya hai tho na woh form submitted ke baad 3000 hi aayega,
 * value change ho rahe hai tho woh change value dikhega" — leaving the
 * approver's cell blank must keep the inspector's own estimate, not blank
 * it and not zero it.
 *
 * This is the frontend mirror of _olApprovedInspectionTotal in
 * backend/src/services/offlease.service.js, which applies the identical rule
 * per line when it totals an approved inspection. Keep the two in step: if
 * the fallback changes on one side it must change on the other, or the
 * figure shown while reviewing will stop matching the figure stored.
 */
/** A money cell as a number or nothing — mirrors _olEstimateCell on the
 *  server. Some estimate columns in the sheet still hold legacy text (the
 *  "Marked" left over in column EK, reported 2026-12-07), which must never
 *  be displayed as if it were a cost. */
function numericOrBlank(v) {
  const s = String(v ?? '').trim();
  if (s === '') return '';
  const n = Number(s.replace(/,/g, ''));
  return Number.isFinite(n) ? s : '';
}

export function finalAmountOf(item) {
  const akash = numericOrBlank(item?.akashAmount);
  if (akash !== '') return akash;
  const original = numericOrBlank(item?.originalEstimate);
  return original === '' ? '—' : original;
}
