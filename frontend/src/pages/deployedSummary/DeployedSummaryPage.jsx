import { useMemo, useState } from 'react';
import * as XLSX from 'xlsx';
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import { PageHeader, Card, Button, Select, StatCard, DataGrid, ActionMenu, ErrorState, EmptyState, renderCellValue } from '../../components/ui/index.js';
import { SkeletonTable } from '../../components/ui/Skeleton.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { apiErrorMessage } from '../../shared/auth/index.js';
import { fetchDeployedSummary, fetchDeployedDetail, fetchDeployedSummaryExport, fetchDeployedSummaryExportMonthCategories } from '../../services/deployedSummary.service.js';
import styles from './DeployedSummaryPage.module.css';

/* CHANGED 2027-01-01: Closing = Opening + Net only; 'finalBilling' is listed for
   information and is NOT added to Closing. (Until then it sat between Net and
   Closing so the column read as Opening + Net + Final Billing = Closing.) Closing began
   including off-leased containers whose Final Billing Date falls in that
   month on 2026-12-09 (explicit request), which by itself would have left
   Opening + Net silently short of Closing with nothing on screen to explain
   the gap. Its own detail panel is the SAME 'finalBilling' category the
   "Final Billing Due" KPI card opens. */
const GROUPS = [
  { key: 'opening', label: 'Opening Deployed' },
  { key: 'addition', label: 'Addition' },
  { key: 'deletion', label: 'Deletion' },
  { key: 'net', label: 'Net Movement' },
  { key: 'finalBilling', label: 'Final Billing (Off-Lease, not in Closing)' },
  { key: 'closing', label: 'Closing Deployed' }
];

/* View 2's own row set — same underlying categories as GROUPS (opening/
   addition/deletion/closing), just the legacy report's own wording and no
   Net Movement row, which that report never had. Explicit request
   2026-11-10 ("show view 2 same this format"): View 2 reuses View 1's exact
   months-as-columns table (MovementTable), just with THIS row list. */
const LEGACY_GROUPS = [
  { key: 'opening', label: 'Total no. of Containers (Opening)' },
  { key: 'addition', label: 'Add: New Client Added' },
  { key: 'deletion', label: 'Less: Container Returned Back' },
  { key: 'closing', label: 'Total no. of Containers (Closing)' }
];

// 'PO No' added 2026-10-27 (explicit request: "po no show for this" — the
// export had PO PDF, a link, but never the actual PO Number) — the backend
// now returns c.poNo (dashboard.service.js's getDeployedDetailData,
// resolved by header via _resolveRenewalColumns), inserted here right after
// Billing Type.
// Billing Cycle/Rate added 2026-11-03 (explicit request: "deployed sheet
// add the Rate, billing cycle, location") — Location was already here; Rate
// is a deliberate exception to isRateOrAmountHeader's system-wide hiding,
// same as the backend Excel export (deployedSummaryExcel.service.js).
// 'Billing Address' / 'Dispatch Address' added 2026-11-18 (explicit request,
// joined from the Stage 1 order form by Order No — see dashboard.service.js's
// _stage1AddressMap for the exact source).
const DETAIL_HEADERS = ['Container', 'Order No', 'Client Code', 'Client Name', 'Size', 'Type', 'Billing Type', 'Billing Cycle', 'PO No', 'PO Validity', 'Agreement PDF', 'PO PDF', 'Billing Address', 'Dispatch Address', 'Location', 'Deployed Date', 'Valid Upto', 'Movement'];

/** Triggers a browser download from an axios blob response — explicit
 *  request 2026-10-27 ("highlight nahi dikh raha hai color mai"): these
 *  exports now come pre-built (and pre-highlighted) from the server
 *  instead of being assembled client-side, so this just saves the file the
 *  server already sent. Filename comes from the server's own
 *  Content-Disposition header, not guessed client-side. */
function downloadBlobResponse(res, fallbackFilename) {
  const disposition = res.headers?.['content-disposition'] || '';
  const match = /filename="?([^"]+)"?/.exec(disposition);
  const filename = match ? match[1] : fallbackFilename;
  const url = URL.createObjectURL(res.data);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/** apiErrorMessage can't read a Blob response body directly (axios still
 *  returns the error payload as a Blob when the request was configured
 *  with responseType: 'blob', even though the server sent ordinary JSON) —
 *  this reads it as text and parses it first, falling back to the normal
 *  message otherwise. */
async function blobErrorMessage(e) {
  const data = e?.response?.data;
  if (data instanceof Blob) {
    try {
      const parsed = JSON.parse(await data.text());
      if (parsed?.error) return parsed.error;
    } catch { /* not JSON — fall through to the generic message */ }
  }
  return apiErrorMessage(e);
}

/**
 * Reads one summary cell out of a Deployed Summary row — same shape
 * GET /dashboard/deployed-summary returns (dashboard.service.js): plain
 * numbers per category/type, per-size breakdowns under row._sz.
 */
function getVal(row, category, typeVal, sizeVal, types) {
  if (!row || !row[category]) return 0;
  if (!typeVal && !sizeVal) return row[category].total || 0;
  if (typeVal && !sizeVal) return row[category][typeVal] || 0;
  if (typeVal && sizeVal) {
    return (row._sz && row._sz[category] && row._sz[category][typeVal] && row._sz[category][typeVal][sizeVal]) || 0;
  }
  let total = 0;
  for (const t of types || []) {
    total += (row._sz && row._sz[category] && row._sz[category][t] && row._sz[category][t][sizeVal]) || 0;
  }
  return total;
}

/**
 * Deployed Summary — month-wise deployed-container movement (opening /
 * addition / deletion / net / closing), with a type/size filter and a
 * container-level drill-down per cell. Backed by GET /dashboard/deployed-
 * summary and /dashboard/deployed-detail — the same Deployed-sheet-derived
 * numbers the original app's Deployed Summary page shows, ported into this
 * backend's own dashboard.service.js (Deployed Summary only reads
 * SHEETS.DEPLOYED, so it doesn't drag in Accounts & Collection's
 * report-suite dependencies).
 */
export function DeployedSummaryPage() {
  const { data, loading, error, reload } = useAsync(fetchDeployedSummary, []);
  const [typeVal, setTypeVal] = useState('');
  const [sizeVal, setSizeVal] = useState('');
  const [selection, setSelection] = useState(null);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState('');
  const [monthExporting, setMonthExporting] = useState('');
  const [categoryExporting, setCategoryExporting] = useState('');

  const sizeOptions = useMemo(() => {
    if (!data) return [];
    if (typeVal && data.typeSizes && data.typeSizes[typeVal]) return data.typeSizes[typeVal];
    return data.sizes || [];
  }, [data, typeVal]);

  const onTypeChange = (v) => { setTypeVal(v); setSizeVal(''); setSelection(null); };
  const onSizeChange = (v) => { setSizeVal(v); setSelection(null); };

  const exportToExcel = async () => {
    if (!data || !data.months || !data.months.length) return;
    setExporting(true);
    setExportError('');
    try {
      // Explicit request 2026-10-27 ("highlight nahi dikh raha hai color
      // mai"): unfiltered, this now downloads the server-built file (real
      // cell highlighting — yellow for recently updated, red for an
      // off-lease Final Billing Date due, plus a "Changes vs last month"
      // sheet) instead of assembling one client-side, which could never
      // show colors at all (the browser `xlsx` package silently drops
      // cell styles). Only falls back to the old client-side build below
      // when a Type/Size filter is active — the server endpoint doesn't
      // support that scoping yet, so a filtered export still works, just
      // without highlighting until that's added too.
      if (!typeVal && !sizeVal) {
        const res = await fetchDeployedSummaryExport();
        downloadBlobResponse(res, `Deployed-Summary-${data.months[0].replace(/\s+/g, '-')}.xlsx`);
        return;
      }

      const { months, rows, types } = data;
      const filterSuffix = typeVal && sizeVal ? ` (${typeVal} — ${sizeVal})` : typeVal ? ` (${typeVal})` : sizeVal ? ` (Size: ${sizeVal})` : '';

      const summaryAoa = [
        [`Category${filterSuffix}`, ...months],
        ...GROUPS.map((grp) => [grp.label, ...months.map((m, mIdx) => getVal(rows[mIdx], grp.key, typeVal, sizeVal, types))])
      ];
      const summarySheet = XLSX.utils.aoa_to_sheet(summaryAoa);
      summarySheet['!cols'] = [{ wch: 20 }, ...months.map(() => ({ wch: 12 }))];

      // "Closing" for the latest month = every container currently deployed
      // — same source the drill-down uses, just for the whole fleet rather
      // than one cell.
      const { containers = [] } = await fetchDeployedDetail(months[0], 'closing', typeVal, sizeVal);
      const detailAoa = [
        ['Container', 'Order No', 'Client Code', 'Client Name', 'Size', 'Type', 'Billing Type', 'PO No', 'PO Validity', 'Agreement PDF', 'PO PDF', 'Billing Address', 'Dispatch Address', 'Location', 'Deployed Date', 'Valid Upto'],
        ...containers.map((c) => [c.container, c.orderNo, c.clientCode, c.clientName, c.size, c.type, c.billingType, c.billingCycle, c.poNo, c.poValidity, c.agreementUrl, c.poAttachment, c.billingAddress, c.dispatchAddress, c.location, c.deployedDate, c.validUpto])
      ];
      const detailSheet = XLSX.utils.aoa_to_sheet(detailAoa);
      detailSheet['!cols'] = [{ wch: 16 }, { wch: 12 }, { wch: 12 }, { wch: 26 }, { wch: 10 }, { wch: 10 }, { wch: 12 }, { wch: 14 }, { wch: 14 }, { wch: 22 }, { wch: 22 }, { wch: 16 }, { wch: 14 }, { wch: 14 }];

      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, summarySheet, 'Summary');
      XLSX.utils.book_append_sheet(wb, detailSheet, 'Deployed Containers');
      const stamp = months[0].replace(' ', '-');
      XLSX.writeFile(wb, `Deployed-Summary-${stamp}.xlsx`);
    } catch (e) {
      setExportError(await blobErrorMessage(e));
    } finally {
      setExporting(false);
    }
  };

  /** Shared builder for the "all categories for one month" / "one category
   *  for all months" exports — `sections` is [{key, label, containers}],
   *  `format` picks which file actually gets built+saved. */
  const buildSectionedExport = (title, stamp, sections, format) => {
    if (format === 'excel') {
      const wb = XLSX.utils.book_new();
      sections.forEach((sec) => {
        const aoa = [DETAIL_HEADERS, ...sec.containers.map((c) => [c.container, c.orderNo, c.clientCode, c.clientName, c.size, c.type, c.billingType, c.billingCycle, c.poNo, c.poValidity, c.agreementUrl, c.poAttachment, c.billingAddress, c.dispatchAddress, c.location, c.deployedDate, c.validUpto, c.movement])];
        const sheet = XLSX.utils.aoa_to_sheet(aoa);
        sheet['!cols'] = [{ wch: 16 }, { wch: 12 }, { wch: 12 }, { wch: 26 }, { wch: 10 }, { wch: 10 }, { wch: 12 }, { wch: 14 }, { wch: 14 }, { wch: 22 }, { wch: 22 }, { wch: 16 }, { wch: 14 }, { wch: 14 }, { wch: 10 }];
        XLSX.utils.book_append_sheet(wb, sheet, sec.label.slice(0, 31));
      });
      XLSX.writeFile(wb, `${stamp}.xlsx`);
      return;
    }

    const doc = new jsPDF({ orientation: 'landscape' });
    doc.setFontSize(13);
    doc.text(title, 14, 15);
    let nextY = 22;
    sections.forEach((sec, i) => {
      doc.setFontSize(11);
      doc.text(`${sec.label} (${sec.containers.length})`, 14, nextY);
      if (sec.containers.length) {
        autoTable(doc, {
          startY: nextY + 3,
          head: [DETAIL_HEADERS],
          body: sec.containers.map((c) => [c.container, c.orderNo, c.clientCode, c.clientName, c.size, c.type, c.billingType, c.billingCycle, c.poNo, c.poValidity, c.agreementUrl, c.poAttachment, c.billingAddress, c.dispatchAddress, c.location, c.deployedDate, c.validUpto, c.movement]),
          styles: { fontSize: 7 },
          headStyles: { fillColor: [5, 35, 121] },
          margin: { top: 22 }
        });
        nextY = doc.lastAutoTable.finalY + 12;
      } else {
        nextY += 10;
      }
      if (nextY > 180 && i < sections.length - 1) { doc.addPage(); nextY = 15; }
    });
    doc.save(`${stamp}.pdf`);
  };

  /** Pick "Export to Excel" or "Export to PDF" for a month column header ->
   *  exports ALL 5 categories for that month (Opening/Addition/Deletion/
   *  Net/Closing) in the chosen format only. */
  const exportMonthAll = async (monthLabel, format) => {
    setMonthExporting(monthLabel);
    setExportError('');
    try {
      // Explicit request 2026-10-27 ("highlight nahi dikh raha hai color
      // mai") — this is the EXACT export the request pointed at
      // ("Deployed-Oct-2026-All-Categories..."). Same server-built,
      // highlighted-file swap as exportToExcel above, same Type/Size-filter
      // fallback caveat (server endpoint doesn't support that scoping yet).
      // PDF is untouched either way — only the Excel path changes.
      if (format === 'excel' && !typeVal && !sizeVal) {
        const res = await fetchDeployedSummaryExportMonthCategories(monthLabel, typeVal, sizeVal);
        downloadBlobResponse(res, `Deployed-${monthLabel.replace(/\s+/g, '-')}-All-Categories.xlsx`);
        return;
      }

      const results = await Promise.all(
        GROUPS.map((grp) => fetchDeployedDetail(monthLabel, grp.key, typeVal, sizeVal))
      );
      const sections = GROUPS.map((grp, i) => ({ key: grp.key, label: grp.label, containers: results[i]?.containers || [] }));
      const stamp = `Deployed-${monthLabel.replace(' ', '-')}-All-Categories`;
      buildSectionedExport(`Deployed Summary — ${monthLabel} — All Categories`, stamp, sections, format);
    } catch (e) {
      setExportError(await blobErrorMessage(e));
    } finally {
      setMonthExporting('');
    }
  };

  /** Pick "Export to Excel" or "Export to PDF" for a category row label ->
   *  exports that ONE category for ALL months, transposed from the month
   *  export (one sheet/table per month instead of per category). */
  const exportCategoryAll = async (catKey, catLabel, format) => {
    if (!data || !data.months || !data.months.length) return;
    const months = data.months;
    setCategoryExporting(catKey);
    setExportError('');
    try {
      const results = await Promise.all(
        months.map((m) => fetchDeployedDetail(m, catKey, typeVal, sizeVal))
      );
      const sections = months.map((m, i) => ({ key: m, label: m, containers: results[i]?.containers || [] }));
      const stamp = `Deployed-${catKey}-All-Months`;
      buildSectionedExport(`Deployed Summary — ${catLabel} — All Months`, stamp, sections, format);
    } catch (e) {
      setExportError(apiErrorMessage(e));
    } finally {
      setCategoryExporting('');
    }
  };

  return (
    <>
      <PageHeader
        title="Deployed Summary"
        subtitle="Month-wise deployed container movement"
        actions={(
          <>
            <Button variant="secondary" size="sm" loading={exporting} onClick={exportToExcel} disabled={!data?.months?.length}>Export to Excel</Button>
            <Button variant="secondary" size="sm" onClick={reload}>Refresh</Button>
          </>
        )}
      />

      {exportError && <p className={styles.exportError}>{exportError}</p>}

      <Card>
        {loading ? (
          <SkeletonTable columns={6} rows={10} />
        ) : error ? (
          <ErrorState message={error} onRetry={reload} />
        ) : !data || !data.months || data.months.length === 0 ? (
          <EmptyState message="No deployed data found" />
        ) : (
          <DeployedSummaryBody
            data={data}
            typeVal={typeVal}
            sizeVal={sizeVal}
            sizeOptions={sizeOptions}
            selection={selection}
            onTypeChange={onTypeChange}
            onSizeChange={onSizeChange}
            onSelect={setSelection}
            monthExporting={monthExporting}
            onExportMonth={exportMonthAll}
            categoryExporting={categoryExporting}
            onExportCategory={exportCategoryAll}
          />
        )}
      </Card>

      {selection && (
        <DeployedDetailPanel selection={selection} onClose={() => setSelection(null)} />
      )}
    </>
  );
}

/* Two presentations of the SAME month-wise data (GET /dashboard/deployed-
   summary) — explicit request 2026-11-10 ("add the View 1 and View 2 view
   1 not change any add the view 2 repoet"), same View 1/View 2 pattern the
   Off-Lease Pipeline Dashboard already uses. View 1 is the existing
   Category x Month grid, untouched. View 2 is the older, per-month
   "Total no of containers in <month> / Add: New Client Added / Less:
   Container Returned Back / Total no of containers in <next month>" layout
   a screenshot of the legacy report showed — same opening/addition/
   deletion/closing numbers, just one stacked block per month instead of
   one wide table. Every number is still clickable into the same
   DeployedDetailPanel ("click the show all data"). */
const REPORT_VIEWS = [
  { key: 'table', label: 'View 1' },
  { key: 'report', label: 'View 2' }
];

function DeployedSummaryBody({ data, typeVal, sizeVal, sizeOptions, selection, onTypeChange, onSizeChange, onSelect, monthExporting, onExportMonth, categoryExporting, onExportCategory }) {
  const { months, rows, types } = data;
  const [kpiMonthIdx, setKpiMonthIdx] = useState(0);
  const [reportView, setReportView] = useState('table');
  const currentRow = rows[kpiMonthIdx] || rows[0]; // months[] is newest-first

  /* Final Billing Due — explicit request 2026-11-10 ("final billing is
     month ka hai tho woh bhi aajaye... add kar na"): the same off-leased-
     with-Final-Billing-Date-due containers the Excel export already red-
     highlights, surfaced here too as a 5th KPI card with the same
     click-through detail panel every other card already has (DeployedDetailPanel,
     via the 'finalBilling' category — see getDeployedDetailData's own doc
     comment). Fetched separately (not part of the summary payload) since
     it isn't one of the month-wise movement categories. */
  const { data: finalBillingData } = useAsync(
    () => fetchDeployedDetail(currentRow.month, 'finalBilling', typeVal, sizeVal),
    [currentRow.month, typeVal, sizeVal]
  );
  const finalBillingCount = finalBillingData?.containers?.length ?? '—';

  const typeOptions = types.map((t) => ({ value: t, label: t }));
  const sizeSelectOptions = sizeOptions.map((s) => ({ value: s, label: s }));
  const monthOptions = months.map((m, i) => ({ value: String(i), label: m }));
  const filterLabel = typeVal && sizeVal ? `${typeVal} — ${sizeVal}` : typeVal || (sizeVal ? `Size: ${sizeVal}` : 'All Containers');

  return (
    <>
      <div className={styles.kpiHead}>
        <label className={styles.filterField}>
          <span className={styles.filterLabel}>Month</span>
          <Select ariaLabel="Month" value={String(kpiMonthIdx)} onChange={(v) => setKpiMonthIdx(Number(v))} options={monthOptions} placeholder={months[0]} />
        </label>
      </div>
      <div className={styles.kpiRow}>
        <StatCard icon="package" tint="info" label="Currently Deployed" value={getVal(currentRow, 'closing', typeVal, sizeVal, types)} />
        <StatCard icon="chev-up" tint="success" label={`${currentRow.month} Addition`} value={getVal(currentRow, 'addition', typeVal, sizeVal, types)} />
        <StatCard icon="chev-down" tint="error" label={`${currentRow.month} Deletion`} value={getVal(currentRow, 'deletion', typeVal, sizeVal, types)} />
        <StatCard icon="refresh" tint="neutral" label={`${currentRow.month} Net`} value={getVal(currentRow, 'net', typeVal, sizeVal, types)} />
        <StatCard
          icon="clock" tint="warn" label="Final Billing Due" value={finalBillingCount}
          onClick={() => onSelect({ category: 'finalBilling', monthLabel: currentRow.month, typeVal, sizeVal })}
        />
      </div>

      <div className={styles.filters}>
        <label className={styles.filterField}>
          <span className={styles.filterLabel}>Type</span>
          <Select ariaLabel="Type" value={typeVal} onChange={onTypeChange} options={[{ value: '', label: 'All Types' }, ...typeOptions]} placeholder="All Types" />
        </label>
        <label className={styles.filterField}>
          <span className={styles.filterLabel}>Size</span>
          <Select ariaLabel="Size" value={sizeVal} onChange={onSizeChange} options={[{ value: '', label: 'All Sizes' }, ...sizeSelectOptions]} placeholder="All Sizes" />
        </label>
        <span className={styles.activeLabel}>{filterLabel}</span>
      </div>

      <div className={styles.sectionHeadRow}>
        <p className={styles.sectionTitle}>Month-wise Movement</p>
        <div className={styles.viewToggle}>
          {REPORT_VIEWS.map((v) => (
            <button
              key={v.key}
              type="button"
              className={`${styles.viewBtn} ${reportView === v.key ? styles.viewBtnActive : ''}`}
              onClick={() => setReportView(v.key)}
            >
              {v.label}
            </button>
          ))}
        </div>
      </div>

      <MovementTable
        groups={reportView === 'report' ? LEGACY_GROUPS : GROUPS}
        months={months}
        rows={rows}
        types={types}
        typeVal={typeVal}
        sizeVal={sizeVal}
        selection={selection}
        onSelect={onSelect}
        monthExporting={monthExporting}
        onExportMonth={onExportMonth}
        categoryExporting={categoryExporting}
        onExportCategory={onExportCategory}
      />
    </>
  );
}

/** Category-rows x month-columns table — View 1's own grid, shown unchanged
 *  there and reused for View 2 ("show view 2 same this format", explicit
 *  follow-up 2026-11-10): same months-as-columns, scrollable layout, just
 *  the 4 legacy-report categories (LEGACY_GROUPS) instead of the full 5. */
function MovementTable({ groups, months, rows, types, typeVal, sizeVal, selection, onSelect, monthExporting, onExportMonth, categoryExporting, onExportCategory }) {
  const cellTone = (key, val) => {
    if (key === 'addition' && val > 0) return styles.pos;
    if (key === 'deletion' && val > 0) return styles.neg;
    // Same red the final-billing rows carry in the detail table and Excel.
    if (key === 'finalBilling' && val > 0) return styles.neg;
    if (key === 'net' && val < 0) return styles.neg;
    if (val === 0) return styles.zero;
    return '';
  };
  return (
    <div className={styles.tableWrap}>
      <table className={styles.dsTable}>
        <thead>
          <tr>
            <th>Category</th>
            {months.map((m) => (
              <th key={m}>
                <div className={styles.monthHead}>
                  <span>{monthExporting === m ? 'Exporting…' : m}</span>
                  <span className={styles.menuScale}>
                    <ActionMenu
                      actions={[
                        { label: 'Export to Excel', onClick: () => onExportMonth(m, 'excel') },
                        { label: 'Export to PDF', onClick: () => onExportMonth(m, 'pdf') }
                      ]}
                    />
                  </span>
                </div>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {groups.map((grp) => (
            <tr key={grp.key}>
              <td className={styles.rowHead}>
                <div className={styles.rowHeadWrap}>
                  <span>{categoryExporting === grp.key ? 'Exporting…' : grp.label}</span>
                  <span className={styles.menuScale}>
                    <ActionMenu
                      actions={[
                        { label: 'Export to Excel', onClick: () => onExportCategory(grp.key, grp.label, 'excel') },
                        { label: 'Export to PDF', onClick: () => onExportCategory(grp.key, grp.label, 'pdf') }
                      ]}
                    />
                  </span>
                </div>
              </td>
              {months.map((m, mIdx) => {
                const val = getVal(rows[mIdx], grp.key, typeVal, sizeVal, types);
                const isSelected = selection && selection.monthIdx === mIdx && selection.category === grp.key;
                /* Month-over-month % — explicit request 2026-11-10 ("add
                   the %, yah month itne the tho agl mai itna bada and yah
                   bhot itne kam hua"): only on the two "stock total" rows
                   (Opening/Closing Deployed) — Addition/Deletion/Net are
                   flow counts that can be zero or swing in sign, where a %
                   of the previous value is often meaningless or undefined
                   (divide-by-zero), unlike a running total. months[] is
                   newest-first, so the "previous" month is the NEXT array
                   index. */
                const showPct = grp.key === 'opening' || grp.key === 'closing';
                const prevVal = showPct && mIdx + 1 < rows.length ? getVal(rows[mIdx + 1], grp.key, typeVal, sizeVal, types) : null;
                const pct = (prevVal != null && prevVal !== 0) ? ((val - prevVal) / prevVal) * 100 : null;
                return (
                  <td key={m} className={isSelected ? styles.highlight : ''}>
                    <button
                      type="button"
                      className={`${styles.cellBtn} ${cellTone(grp.key, val)}`}
                      onClick={() => onSelect({ monthIdx: mIdx, category: grp.key, monthLabel: months[mIdx], typeVal, sizeVal })}
                    >
                      <span>{val}</span>
                      {pct != null && (
                        <span className={`${styles.pctChange} ${pct > 0 ? styles.pctUp : pct < 0 ? styles.pctDown : styles.pctFlat}`}>
                          {pct > 0 ? '▲' : pct < 0 ? '▼' : '–'} {Math.abs(pct).toFixed(1)}%
                        </span>
                      )}
                    </button>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function DeployedDetailPanel({ selection, onClose }) {
  const { data, loading, error, reload } = useAsync(
    () => fetchDeployedDetail(selection.monthLabel, selection.category, selection.typeVal, selection.sizeVal),
    [selection.monthLabel, selection.category, selection.typeVal, selection.sizeVal]
  );
  const containers = data?.containers || [];
  const catLabel = selection.category === 'finalBilling'
    ? 'Final Billing Due'
    : selection.category.charAt(0).toUpperCase() + selection.category.slice(1);
  const filterLabel = selection.typeVal ? (selection.sizeVal ? `${selection.typeVal} — ${selection.sizeVal}` : selection.typeVal) : (selection.sizeVal ? `Size: ${selection.sizeVal}` : 'All Types');

  const rows = containers.map((c) => ({
    row: [c.container, c.orderNo, c.clientCode, c.clientName, c.size, c.type, c.billingType, c.billingCycle, c.poNo, c.poValidity, c.agreementUrl, c.poAttachment, c.billingAddress, c.dispatchAddress, c.location, c.deployedDate, c.validUpto, c.movement],
    _rowNum: c.container,
    /* Explicit follow-up 2026-11-10 ("only for example 2469156 PO No change
       tho wahi green hoga haa and excel pe bhi green hoga"): CELL-level, not
       row-level — getDeployedDetailData now diffs the live sheet against the
       last saved monthly snapshot (deployedSheetSnapshot.service.js) and
       returns changedFields, the exact lowercased column-header set that
       actually differs for this container, same source the server-built
       Excel export (fetchDeployedSummaryExport, Download Excel button above)
       already highlights with. Kept off `row` itself (not a visible column)
       and matched against DETAIL_HEADERS by index in renderRow below. */
    changedFields: new Set(c.changedFields || []),
    lastUpdated: c.lastUpdated,
    /* Off-leased, but its Final Billing Date falls in THIS month — these now
       appear inside Closing as well as in their own "Final Billing Due"
       card (explicit request 2026-12-09). Shown with a red row BACKGROUND,
       never red text, so every cell stays readable — the same ask as the
       Excel export's own red fill ("data shoe ho par background row red
       dikhe", 2026-10-27; repeated 2026-12-09 "red hona chhaoye pura data
       ... par data dikh na chhaiye hai"). */
    finalBillingDue: !!c.finalBillingDue,
    finalBillingDate: c.finalBillingDate || ''
  }));

  const finalBillingInList = containers.reduce((n, c) => n + (c.finalBillingDue ? 1 : 0), 0);
  /* On the "Final Billing (Off-Lease)" panel only: how many of these the
     Closing column was already counting by itself. The month-wise table's
     cell is an ADDEND, so it deliberately excludes these — without saying
     so, a cell reading 20 opening a list of 24 looks like a bug. */
  const alreadyInClosing = selection.category === 'finalBilling'
    ? containers.reduce((n, c) => n + (c.countedInClosingAlready ? 1 : 0), 0)
    : 0;

  const fileStamp = `${selection.monthLabel.replace(' ', '-')}-${selection.category}`;

  const exportDetailToExcel = () => {
    if (!containers.length) return;
    const aoa = [DETAIL_HEADERS, ...containers.map((c) => [c.container, c.orderNo, c.clientCode, c.clientName, c.size, c.type, c.billingType, c.billingCycle, c.poNo, c.poValidity, c.agreementUrl, c.poAttachment, c.billingAddress, c.dispatchAddress, c.location, c.deployedDate, c.validUpto, c.movement])];
    const sheet = XLSX.utils.aoa_to_sheet(aoa);
    sheet['!cols'] = [{ wch: 16 }, { wch: 12 }, { wch: 12 }, { wch: 26 }, { wch: 10 }, { wch: 10 }, { wch: 12 }, { wch: 14 }, { wch: 14 }, { wch: 22 }, { wch: 22 }, { wch: 16 }, { wch: 14 }, { wch: 14 }, { wch: 10 }];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, sheet, `${catLabel} ${selection.monthLabel}`.slice(0, 31));
    XLSX.writeFile(wb, `Deployed-${fileStamp}.xlsx`);
  };

  const exportDetailToPdf = () => {
    if (!containers.length) return;
    const doc = new jsPDF({ orientation: 'landscape' });
    doc.setFontSize(13);
    doc.text(`Deployed Summary — ${selection.monthLabel} — ${catLabel}`, 14, 15);
    doc.setFontSize(9);
    doc.text(`${filterLabel} · ${containers.length} container${containers.length === 1 ? '' : 's'}`, 14, 21);
    autoTable(doc, {
      startY: 26,
      head: [DETAIL_HEADERS],
      body: containers.map((c) => [c.container, c.orderNo, c.clientCode, c.clientName, c.size, c.type, c.billingType, c.billingCycle, c.poNo, c.poValidity, c.agreementUrl, c.poAttachment, c.billingAddress, c.dispatchAddress, c.location, c.deployedDate, c.validUpto, c.movement]),
      styles: { fontSize: 8 },
      headStyles: { fillColor: [5, 35, 121] }
    });
    doc.save(`Deployed-${fileStamp}.pdf`);
  };

  return (
    <Card
      title={`${selection.monthLabel} — ${catLabel}`}
      actions={(
        <>
          <Button variant="secondary" size="sm" onClick={exportDetailToExcel} disabled={!containers.length}>Export to Excel</Button>
          <Button variant="secondary" size="sm" onClick={exportDetailToPdf} disabled={!containers.length}>Export to PDF</Button>
          <Button variant="secondary" size="sm" onClick={onClose}>Close</Button>
        </>
      )}
    >
      <p className={styles.hint}>
        {filterLabel} · {containers.length} container{containers.length === 1 ? '' : 's'}
        {/* Closing now carries the off-leased rows whose Final Billing Date
            falls in this month (request 2026-12-09), so this list is larger
            than the month-wise table's own Closing KPI, which stays pure
            arithmetic (opening + net). Spelling the split out here is what
            keeps the two numbers from looking like a bug. */}
        {selection.category === 'closing' && finalBillingInList > 0 && (
          <> · <span className={styles.hintFinalBilling}>
            {finalBillingInList} off-leased, final billing due this month (red)
          </span> · {containers.length - finalBillingInList} deployed</>
        )}
        {alreadyInClosing > 0 && (
          <> · <span className={styles.hintFinalBilling}>
            {containers.length - alreadyInClosing} added to Closing
          </span> · {alreadyInClosing} already counted in Closing</>
        )}
      </p>
      {!loading && error ? (
        <ErrorState message={error} onRetry={reload} />
      ) : !loading && containers.length === 0 ? (
        <EmptyState message="No matching containers for this selection" />
      ) : (
        <DataGrid
          headers={DETAIL_HEADERS}
          rows={rows}
          loading={loading}
          rowKey={(r) => r._rowNum}
          rowClassName={(r) => (r.finalBillingDue ? styles.finalBillingRow : '')}
          renderRow={(values, r) => values.map((v, i) => {
            /* A final-billing row is already tinted red as a whole; don't
               also box individual cells yellow on top of it — two overlapping
               highlights read as neither. Same precedence the Excel export
               uses (defaultFillFor wins over the changed-cell fill). */
            const changed = !r.finalBillingDue && r.changedFields.has(DETAIL_HEADERS[i]?.toLowerCase());
            return (
              <td key={i} className={changed ? styles.recentCell : ''} title={changed ? `Changed — last updated ${r.lastUpdated}` : undefined}>
                {renderCellValue(v)}
              </td>
            );
          })}
        />
      )}
    </Card>
  );
}
