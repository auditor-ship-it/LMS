import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { PageHeader, Card, SearchBar, FilterBar, Pagination, StatCard, ErrorState, EmptyState } from '../../components/ui/index.js';
import { useAsync } from '../../hooks/useAsync.js';
import { usePagination } from '../../hooks/usePagination.js';
import { useDebouncedValue } from '../../hooks/useDebouncedValue.js';
import { fetchMyTasks } from '../../services/myTask.service.js';
import { ROUTES } from '../../constants/routes.js';
import styles from './MyTaskPage.module.css';

/**
 * Field names below come straight off the real backend's getMyTasks()
 * (backend/src/services/tasks.service.js) — one GET /tasks/mine call
 * returns pending-work counts across the whole app; this page just renders
 * them as stat tiles, it does not own/compute any of the counting logic.
 *
 * `owner` mirrors CARD_OWNER in the original app's frontend/src/pages/myTask/
 * MyTaskPage.jsx (same names already used for the Off-Lease stage tabs, see
 * constants/stages.js) — cards with no dedicated owner there show none here
 * either. `path` makes each card clickable, same as the original.
 */
const GROUPS = {
  PENDING: 'Pending Actions',
  EXPIRY: 'Lease Expiry & Renewal',
  OFFLEASE: 'Off-Lease Stage Pipeline'
};

const CARD_DEFS = [
  { key: 'pendingVerify', label: 'Pending Verify', owner: 'Yastika', path: ROUTES.VERIFY_LEASE, group: GROUPS.PENDING, tint: 'warn', icon: 'clock' },
  // Removed from My Task 2026-09-29 (explicit request) — the underlying
  // Approve Lease page/route/backend counting are untouched, still reachable
  // directly; only this scorecard tile is gone.
  { key: 'expiring7', label: 'Expiring in 7 Days', path: ROUTES.LEASE_EXPIRY, group: GROUPS.EXPIRY, tint: 'warn', icon: 'alert' },
  { key: 'expired', label: 'Already Expired', path: ROUTES.LEASE_EXPIRY, group: GROUPS.EXPIRY, tint: 'error', icon: 'alert' },
  { key: 'renewPending', label: 'Renew Pending', path: ROUTES.RENEW_DOCUMENT, group: GROUPS.EXPIRY, tint: 'info', icon: 'edit' },
  /* Labels updated 2026-08-18 to match constants/stages.js's live WORKFLOW
   * order. RENUMBERED 2026-09-18 (explicit request), then RENUMBERED BACK
   * 2026-09-22 (explicit request): the real internal stage 10 ("LR & Return
   * Transportation", owner Shivani) added 2026-09-18 between Transportation
   * and Gate In as "Stage 3" was removed from the workflow entirely 4 days
   * later — its card (olStage10) is gone, not relabelled, and every stage
   * after it in the sequence shifts back down by one. Order is now
   * 1 Intimation, 1A Approval, 2 Transportation, 3 Gate In, 4 Inspection,
   * 5 Final Billing, 6 KAM. Card ORDER fixed 2026-08-25 to match, and the two
   * retired stages (olStage2 "Lifting/Arrival", olStage4 "Quotation/Order" —
   * no active queue, no owner, permanently "All clear") dropped entirely
   * rather than shown as dead cards. Keys (olStage1..8) are untouched on the
   * ones that remain — they still index getMyTasks()'s response 1:1 by
   * internal stage number. */
  { key: 'olStage1', label: 'Off-Lease Stage 1: Intimation', owner: 'Christopher', path: ROUTES.OFF_LEASE, group: GROUPS.OFFLEASE, tint: 'info', icon: 'package' },
  { key: 'olStage1Hold', label: 'Off-Lease Stage 1: Hold', owner: 'Christopher', path: ROUTES.OFF_LEASE, group: GROUPS.OFFLEASE, tint: 'warn', icon: 'lock' },
  /* The approval gate sits BETWEEN Stage 1 and Stage 2 — same reasoning as
   * the Off-Lease tab strip ("Stage 1A (Approval)") and the Dashboard KPI
   * row ("Stage 1A · Approval"). Used to live in the Pending Actions group
   * under a plain "Off-Lease Pending Approval" label, the only Off-Lease
   * card not grouped or numbered with the rest of the pipeline — moved and
   * renamed 2026-08-25 to match. */
  { key: 'offleaseApproval', label: 'Off-Lease Stage 1A: Pending Approval', owner: 'Pushpa', path: ROUTES.OFF_LEASE, group: GROUPS.OFFLEASE, tint: 'warn', icon: 'clock' },
  { key: 'olStage6', label: 'Off-Lease Stage 2: Transportation', owner: 'Kshirod Khatua', path: ROUTES.OFF_LEASE, group: GROUPS.OFFLEASE, tint: 'info', icon: 'package' },
  { key: 'olStage7', label: 'Off-Lease Stage 3: Gate In', owner: 'Nikhil', path: ROUTES.OFF_LEASE, group: GROUPS.OFFLEASE, tint: 'info', icon: 'package' },
  { key: 'olStage3', label: 'Off-Lease Stage 4: Inspection Checklist', owner: 'Sitaram', path: ROUTES.OFF_LEASE, group: GROUPS.OFFLEASE, tint: 'info', icon: 'package' },
  { key: 'olInspectionApproval', label: 'Off-Lease Stage 4A: Inspection Approval', owner: 'Akash Sir', path: ROUTES.OFF_LEASE, group: GROUPS.OFFLEASE, tint: 'warn', icon: 'clock' },
  { key: 'olFinalConfirmation', label: 'Off-Lease Stage 4.5: Final Confirmation', owner: 'Christopher', path: ROUTES.OFF_LEASE, group: GROUPS.OFFLEASE, tint: 'warn', icon: 'check-circle' },
  { key: 'billingSendBackPending', label: 'Off-Lease Stage 1.1: Billing Send Back', owner: 'Christopher', path: ROUTES.OFF_LEASE, group: GROUPS.OFFLEASE, tint: 'warn', icon: 'refresh' },
  { key: 'olStage5', label: 'Off-Lease Stage 5: Final Billing', owner: 'Shivani', path: ROUTES.OFF_LEASE, group: GROUPS.OFFLEASE, tint: 'info', icon: 'package' },
  // ADDED 2026-10-05 (explicit request) — matches the Off-Lease dashboard
  // scorecards (PipelineDashboard.jsx): Stage 6 (SD Refunds, internal 11)
  // plus its own approval gates, same owners as the dashboard cards'
  // footnotes. REWORKED 2026-10-07: HOD (6A) -> Accounts (6B) -> CEO (6C),
  // CEO conditional on the SD Amount to be Refunded — see
  // refunds.service.js's _isCeoRequired.
  { key: 'olStage11', label: 'Off-Lease Stage 6: SD Refunds', owner: 'Christopher', path: ROUTES.OFF_LEASE, group: GROUPS.OFFLEASE, tint: 'info', icon: 'package' },
  { key: 'sdRefundsHod', label: 'Off-Lease Stage 6A: HOD Approval', owner: 'Pushpalata', path: ROUTES.OFF_LEASE, group: GROUPS.OFFLEASE, tint: 'warn', icon: 'clock' },
  { key: 'sdRefundsAccounts', label: 'Off-Lease Stage 6B: Accounts Approval', path: ROUTES.OFF_LEASE, group: GROUPS.OFFLEASE, tint: 'warn', icon: 'clock' },
  { key: 'sdRefundsCeo', label: 'Off-Lease Stage 6C: CEO Approval', owner: 'Akash Sir', path: ROUTES.OFF_LEASE, group: GROUPS.OFFLEASE, tint: 'warn', icon: 'clock' },
  // RENAMED 2026-09-29 (explicit request): 'KAM' -> 'FMS Closed', matching
  // stages.js — and stages.js's own owner field for this stage was renamed
  // 'Sales' -> 'FMS Closed' the same request, so `owner` is dropped here
  // entirely rather than rendering the redundant-looking "FMS Closed (FMS Closed)".
  // RELABELED 2026-10-05 "FMS Closed" -> "Payment Status", matching the
  // Off-Lease dashboard's own Stage 7 card.
  { key: 'olStage8', label: 'Off-Lease Stage 7: Payment Status', path: ROUTES.OFF_LEASE, group: GROUPS.OFFLEASE, tint: 'info', icon: 'package' },
  { key: 'olStage12', label: 'Off-Lease Stage 8: Payment Done', path: ROUTES.OFF_LEASE, group: GROUPS.OFFLEASE, tint: 'info', icon: 'package' }
];

const CATEGORY_OPTIONS = Object.values(GROUPS).map((g) => ({ value: g, label: g }));

function formatValue(def, raw) {
  const n = Number(raw) || 0;
  if (def.isCurrency) {
    return new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(n);
  }
  return n.toLocaleString('en-IN');
}

export function MyTaskPage() {
  const { data, loading, error, reload } = useAsync(fetchMyTasks, []);
  const navigate = useNavigate();

  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('');
  const debouncedSearch = useDebouncedValue(search, 200);

  /* data.visibleKeys (backend/src/services/tasks.service.js's getMyTasks) is
     null for most users — show every card, unchanged. For a Sale-Person-scoped
     login (Gauri/Kedar/Sagar/Sapna today) it's the small set of cards that are
     actually theirs, so "Pending Verify (Yastika)" and every Off-Lease stage
     card — someone else's desk, not their lease work — don't show up here. */
  const tiles = useMemo(() => {
    const defs = data?.visibleKeys ? CARD_DEFS.filter((d) => data.visibleKeys.includes(d.key)) : CARD_DEFS;
    return defs.map((def) => ({ ...def, value: data ? data[def.key] : 0 }));
  }, [data]);

  const filtered = useMemo(() => {
    const t = debouncedSearch.trim().toLowerCase();
    return tiles.filter((tile) => {
      if (category && tile.group !== category) return false;
      if (t && !tile.label.toLowerCase().includes(t)) return false;
      return true;
    });
  }, [tiles, debouncedSearch, category]);

  const { page, totalPages, pageRows, setPage, nextPage, prevPage } = usePagination(filtered, 12);

  return (
    <>
      <PageHeader title="My Task" subtitle="Pending work counts across Lease Management, in one place" />

      <div className={styles.controls}>
        <SearchBar value={search} onChange={setSearch} placeholder="Search tasks…" />
        <FilterBar
          filters={[{
            key: 'group',
            label: 'Category',
            options: CATEGORY_OPTIONS,
            value: category,
            onChange: setCategory
          }]}
        />
      </div>

      <Card>
        {error ? (
          <ErrorState message={error} onRetry={reload} />
        ) : !loading && !filtered.length ? (
          <EmptyState message="No tasks match your search" />
        ) : (
          <>
            {/* Real cards render immediately, each showing a shimmer in place
                of its count until the real numbers land — no full-page
                spinner blocking the whole grid while one fetch is in flight. */}
            <div className={styles.grid}>
              {pageRows.map((tile) => (
                <StatCard
                  key={tile.key}
                  icon={tile.icon}
                  tint={tile.tint}
                  label={tile.owner ? `${tile.label} (${tile.owner})` : tile.label}
                  value={formatValue(tile, tile.value)}
                  loading={loading}
                  footnote={loading ? undefined : (tile.value > 0 ? 'Click to open →' : 'All clear')}
                  onClick={tile.path ? () => navigate(tile.path) : undefined}
                />
              ))}
            </div>
            {!loading && (
              <div className={styles.paginationWrap}>
                <Pagination page={page} totalPages={totalPages} onPrev={prevPage} onNext={nextPage} onPage={setPage} />
              </div>
            )}
          </>
        )}
      </Card>
    </>
  );
}
