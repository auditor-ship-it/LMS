/**
 * Which days a record has NOT had its daily remark — explicit request
 * 2026-12-28. Days run from the later of the rule start and the day the record
 * entered its current stage, up to `today` (server date). A remark satisfies
 * only its own day. Today is "due" (not yet missed) until the day is over.
 */
export function missingRemarkDays({ start, today, entryAt, remarkDates }) {
  if (!start || !today) return { missed: [], dueToday: false };
  let from = start;
  if (entryAt) {
    const d = new Date(entryAt);
    if (!Number.isNaN(d.getTime())) {
      const k = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      if (k > from) from = k;
    }
  }
  const have = new Set(remarkDates || []);
  const missed = [];
  let dueToday = false;
  // Walk day by day in UTC-noon space so DST/zone shifts can't skip or repeat a day.
  const cur = new Date(`${from}T12:00:00Z`);
  const end = new Date(`${today}T12:00:00Z`);
  for (let guard = 0; cur <= end && guard < 400; guard++) {
    const k = cur.toISOString().slice(0, 10);
    if (!have.has(k)) { if (k === today) dueToday = true; else missed.push(k); }
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return { missed, dueToday };
}

/** "28/12/2026 09:30:00" -> "2026-12-28" (same stamp shape the server writes). */
export function stampDay(stamp) {
  const m = /^\s*(\d{1,2})[/-](\d{1,2})[/-](\d{4})/.exec(String(stamp ?? ''));
  return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : null;
}

/** "2026-12-28" -> "28-Dec". */
export function shortDay(k) {
  const [, m, d] = String(k).split('-');
  const M = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${d}-${M[Number(m) - 1] || m}`;
}
