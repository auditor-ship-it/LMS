/**
 * Daily-remark rule for Off-Lease records — explicit request 2026-12-28
 * ("aaj se daily stage-wise remark rahega... jis date pe update nahi karega
 * woh date pending dikhega"). Pure helpers; the dashboard controller joins
 * them onto each record and the frontend works out which days are missing.
 *
 * Remark timestamps are written by offleaseRemarks.service.js's dmyTime, i.e.
 * "dd/MM/yyyy HH:mm:ss" in SERVER-LOCAL time, so "today" here is the server's
 * local date too — the same clock, so a remark written today always counts
 * for today.
 */
export const REMARK_RULE_START = '2026-12-28';

const pad = (n) => String(n).padStart(2, '0');

/** "28/12/2026 09:30:00" or "28-12-2026 ..." -> "2026-12-28", or null. */
export function remarkDay(stamp) {
  const m = /^\s*(\d{1,2})[/-](\d{1,2})[/-](\d{4})/.exec(String(stamp ?? ''));
  return m ? `${m[3]}-${pad(m[2])}-${pad(m[1])}` : null;
}

export function todayKey(now = new Date()) {
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** Distinct days (>= rule start) on which this record got a remark that counts
 *  for its CURRENT stage: tagged with that stage, or untagged (record-wide). */
export function remarkDaysForStage(remarkRows, currentStageNum) {
  const want = currentStageNum == null ? '' : String(currentStageNum).trim();
  const days = new Set();
  for (const r of remarkRows || []) {
    const st = String(r.stage ?? '').trim();
    if (st && st !== want) continue;
    const d = remarkDay(r.timestamp);
    if (d && d >= REMARK_RULE_START) days.add(d);
  }
  return [...days].sort();
}
