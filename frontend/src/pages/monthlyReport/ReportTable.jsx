import { useMemo, useState } from 'react';
import { renderCellValue } from '../../components/ui/CellValue.jsx';
import styles from './MonthlyReportPage.module.css';

/**
 * The compact list table used on the Monthly Report tabs (request 2027-01-01:
 * "table formatting aise karo, same aise" — the layout of the Transportation
 * Billing Report): S.No first, small upper-case headers you can click to sort,
 * a search box, one-line rows (only the columns in `wrapCols` wrap), an empty
 * cell shown as a dash.
 *
 * rows: [{ cells: [...], className? }] — cells are the raw values, so sorting and
 * search work on what the person reads. `renderCell(value, colIndex)` may return
 * a node (a pill, say); otherwise the normal cell renderer (links, dashes) is used.
 */
const plain = (v) => (v === null || v === undefined ? '' : String(v));

/* dd-mm-yyyy / dd.mm.yyyy / dd/mm/yyyy sort as dates, numbers as numbers, the rest as text. */
function sortKey(v) {
  const s = plain(v).trim();
  const d = /^(\d{1,2})[-./](\d{1,2})[-./](\d{4})/.exec(s);
  if (d) return { t: 0, n: Number(`${d[3]}${d[2].padStart(2, '0')}${d[1].padStart(2, '0')}`) };
  if (/^-?\d+(\.\d+)?$/.test(s)) return { t: 0, n: Number(s) };
  return { t: 1, s: s.toLowerCase() };
}
function compare(a, b) {
  const x = sortKey(a); const y = sortKey(b);
  if (x.t !== y.t) return x.t - y.t;
  if (x.t === 0) return x.n - y.n;
  return x.s.localeCompare(y.s, undefined, { numeric: true });
}

export function ReportTable({ head, rows, wrapCols = [], renderCell, searchPlaceholder = 'Search…', empty = 'Nothing to show.' }) {
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState({ col: -1, dir: 'asc' });

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    let out = rows.map((r, i) => ({ ...r, _i: i }));
    if (q) out = out.filter((r) => r.cells.some((c) => plain(c).toLowerCase().includes(q)));
    if (sort.col >= 0) {
      out.sort((a, b) => (sort.dir === 'asc' ? 1 : -1) * compare(a.cells[sort.col], b.cells[sort.col]) || a._i - b._i);
    }
    return out;
  }, [rows, query, sort]);

  const toggleSort = (col) => setSort((s) => (s.col !== col ? { col, dir: 'asc' } : s.dir === 'asc' ? { col, dir: 'desc' } : { col: -1, dir: 'asc' }));
  const wrap = new Set(wrapCols);

  return (
    <>
      <div className={styles.rtBar}>
        <input
          type="search"
          className={styles.rtSearch}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={searchPlaceholder}
          aria-label="Search this list"
        />
        <span className={styles.rtCount}>{query.trim() ? `${shown.length} of ${rows.length}` : `${rows.length}`} row{rows.length === 1 ? '' : 's'}</span>
      </div>
      <div className={styles.tableWrap}>
        <table className={styles.rtTable}>
          <thead>
            <tr>
              <th className={styles.rtSno}>S.No</th>
              {head.map((h, ci) => (
                <th key={h} className={wrap.has(ci) ? styles.rtWrap : ''} aria-sort={sort.col === ci ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                  <button type="button" className={styles.rtSortBtn} onClick={() => toggleSort(ci)} title="Click to sort">
                    {h}<span className={styles.rtArrow}>{sort.col === ci ? (sort.dir === 'asc' ? '▴' : '▾') : '▾'}</span>
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {shown.map((r, ri) => (
              <tr key={r._i} className={r.className || ''}>
                <td className={styles.rtSno}>{ri + 1}</td>
                {r.cells.map((v, ci) => (
                  <td key={ci} className={wrap.has(ci) ? styles.rtWrap : ''}>{renderCell ? (renderCell(v, ci) ?? renderCellValue(v)) : renderCellValue(v)}</td>
                ))}
              </tr>
            ))}
            {!shown.length && <tr><td colSpan={head.length + 1} className={styles.empty}>{empty}</td></tr>}
          </tbody>
        </table>
      </div>
    </>
  );
}
