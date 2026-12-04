/**
 * Roles & Access schema — PERMISSION_KEYS/SIDEBAR_KEYS, the append-only
 * positional column definitions for the live "Team Accounts"/"Sidebar
 * Access" Google Sheets (services/roles.service.js). This is now the ONLY
 * content in this file.
 *
 * REMOVED 2026-09-16: ACTION_PERMISSIONS, ALL_ACCESS_EMAILS,
 * ROLES_ADMIN_EMAILS, API_SUPER_ADMIN_EMAILS — the hardcoded baseline every
 * dynamic permission check used to OR against, so the grid could only ever
 * ADD access on top of code nobody could see or edit, never fully govern
 * it. Every email any of those four ever granted was migrated into the live
 * sheet first (scripts/migrate-legacy-permissions.mjs, run 2026-09-16 —
 * see that script if you need the exact historical grants it read) so
 * removing them here changed no one's actual access. Roles & Access is now
 * the single, sole source every permission check consults
 * (services/permissions.service.js's userHasAction,
 * services/roles.service.js's isRolesAdmin, and
 * controllers/apiKeys.controller.js's assertApiSuperAdmin — the latter two
 * via the new `rolesAdmin`/`apiAdmin` keys below, also grid-editable now,
 * also migrated, also with no hardcoded fallback).
 */

export const PERMISSION_KEYS = [
  { key: 'verify', label: 'Verify Lease' },
  { key: 'approve', label: 'Approve Lease' },
  { key: 'expiry', label: 'Lease Expiry' },
  { key: 'renew', label: 'Renew (Renewed action)' },
  { key: 'document', label: 'Renew > Documents' },
  /* LABELS ONLY, updated 2026-08-18 to match the live workflow order in
   * frontend/src/constants/stages.js (WORKFLOW = [1,6,7,3,5,8]) and the
   * actual OffLeasePage tab strip — this grid's labels had drifted to the
   * pre-reorder numbering (still calling internal 6 "Stage 6" when the tabs
   * have called it "Stage 2" since 2026-08-12), so an admin ticking "Stage 6:
   * Transport" here had no way to know it actually governs the tab labelled
   * "Stage 2 (Kshirod Khatua)".
   *
   * The KEY and the array POSITION are untouched — both are read positionally
   * against the live "Team Accounts" sheet column-for-column (see the
   * append-only note below), so reordering this array or renaming a key would
   * silently corrupt every existing grant. Only the label string changes;
   * `offlease6` is still the third-from-last entry, still governs the same
   * sheet column, and now simply SAYS "Stage 2" because that is what Stage 2
   * has meant since the reorder. */
  { key: 'offleaseapproval', label: 'Off-Lease Stage 1A: Approval' },
  { key: 'offlease1', label: 'Off-Lease Stage 1: Intimation (Christopher)' },
  // Retired 2026-08-10 — no live tab corresponds to this. Deliberately NOT
  // labelled "Stage 2", which now means Transportation (offlease6, below).
  { key: 'offlease2', label: 'Off-Lease (Retired) Lifting / Arrival' },
  { key: 'offlease3', label: 'Off-Lease Stage 5: Inspection Checklist (Sitaram)' },
  // Retired 2026-08-10 — no live tab corresponds to this. Deliberately NOT
  // labelled "Stage 5", which now means Inspection Checklist (offlease3, above).
  { key: 'offlease4', label: 'Off-Lease (Retired) Quotation / Order' },
  { key: 'offlease5', label: 'Off-Lease Stage 6: Final Billing (Shivani)' },
  { key: 'offlease6', label: 'Off-Lease Stage 2: Transportation (Kshirod Khatua)' },
  { key: 'offlease7', label: 'Off-Lease Stage 4: Gate In (Pritam)' },
  // RENAMED 2026-10-03 (explicit request): "FMS Closed" -> "Payment Status".
  { key: 'offlease8', label: 'Off-Lease Stage 7: Payment Status (Sales)' },
  { key: 'billing', label: 'Billing' },
  { key: 'receivables', label: 'Receivables' },
  /* APPENDED, never inserted — exactly like SIDEBAR_KEYS below. This array is
     read POSITIONALLY against the live "Team Accounts" sheet
     (roles.service.js: perms[p.key] = row[3 + k]), so putting offlease9 next
     to offlease8 would shift Billing and Receivables one column right and
     hand every user the wrong permission. A new key must land at the END,
     reading false for everyone until Roles & Access explicitly grants it —
     no hardcoded baseline exists to fall back on any more (removed
     2026-09-16; see this file's header comment). */
  { key: 'offlease9', label: 'Off-Lease Stage 9: Movement Entry' },
  // Appended (not inserted) — same positional rule as offlease9 above.
  { key: 'offleasedashboard', label: 'Off-Lease Dashboard' },
  { key: 'offleaselookup', label: 'Off-Lease Container Lookup' },
  /* Appended (not inserted) — same positional rule as offlease9 above.
   * Replace the old hardcoded ROLES_ADMIN_EMAILS/API_SUPER_ADMIN_EMAILS
   * arrays: "who can administer Roles & Access" / "who can manage API keys"
   * is now itself a Roles & Access permission, editable in this same grid,
   * not a separate list living in code. See roles.service.js's
   * isRolesAdmin/assertRolesAdmin and apiKeys.controller.js's
   * assertApiSuperAdmin — both now just check this key dynamically, with NO
   * hardcoded fallback (explicit choice, 2026-09-16: a lockout is recovered
   * by editing the live sheet directly, same as any other permission
   * mistake, not by a code-level escape hatch). */
  { key: 'rolesAdmin', label: 'Roles & Access Admin' },
  { key: 'apiAdmin', label: 'API Access Admin' },
  /* Appended (not inserted) — same positional rule as offlease9 above.
   * Renew & Document's approval workflow, explicit request 2026-09-29: a
   * submitted renewal needs Pushpa Shetty's approval before it's applied
   * (see expiry.service.js's decideRenewalApproval). Defaults to false for
   * everyone — no hardcoded fallback, same "no baseline" rule as
   * rolesAdmin/apiAdmin above — so this key must be explicitly granted to
   * pushpa.shetty@crystalgroup.in (and anyone else meant to approve) via
   * Roles & Access after this ships, or nobody can approve anything yet. */
  { key: 'renewApproval', label: 'Renew & Document: Approval (Pushpa)' },
  /* Appended (not inserted) — same positional rule as offlease9 above.
   * New "Refunds" (Off-Lease Bills) submission form, explicit request
   * 2026-09-30 — writes to the live "Offlease Bills " tab (gid 1778430415),
   * a brand new, previously-empty tab. Defaults to false for everyone; must
   * be explicitly granted via Roles & Access before anyone can view or
   * submit entries. */
  { key: 'refunds', label: 'Refunds (Off-Lease Bills)' },
  /* Appended (not inserted) — same positional rule as offlease9 above.
   * Refunds' own sequential HOD -> CEO -> Accounts approval workflow,
   * explicit request 2026-09-30 (see refunds.service.js's decideRefundApproval).
   * Each defaults to false for everyone — must be explicitly granted to
   * whoever holds that role via Roles & Access, same "no baseline" rule as
   * renewApproval above. */
  { key: 'refundsApprovalHod', label: 'Refunds: Approval (HOD)' },
  { key: 'refundsApprovalCeo', label: 'Refunds: Approval (CEO)' },
  { key: 'refundsApprovalAccounts', label: 'Refunds: Approval (Accounts)' },
  /* Appended (not inserted) — same positional rule as offlease9 above.
   * SD Refunds, explicit request 2026-10-01 ("add the stage 6 SD refunds") —
   * internal stage 11, inserted into OL_ACTIVE_STAGE_NUMS before 8 so it
   * displays as the new "Stage 6" (FMS Closed/offlease8 shifts to display 7).
   * No form is ever submitted directly against this stage (see
   * offlease.service.js's OL_STAGE_INFO[11] doc comment) — this permission
   * only gates viewing/opening Stage 6's tab, same as every other offleaseN. */
  { key: 'offlease11', label: 'Off-Lease Stage 6: SD Refunds' },
  /* Appended (not inserted) — same positional rule as offlease9 above.
   * Daily WhatsApp Report (Sale Person — Contract Expiry Summary), new
   * feature: a header button on Reports that lets an admin link a WhatsApp
   * number by QR and send/preview the daily overdue-contract summary.
   * Defaults to false for everyone — no hardcoded fallback, same "no
   * baseline" rule as rolesAdmin/apiAdmin above — so this key must be
   * explicitly granted via Roles & Access after this ships, or the button
   * stays hidden for everyone including whoever requested the feature. */
  { key: 'whatsappReportAdmin', label: 'Daily WhatsApp Report Admin' },
  /* Appended (not inserted) — same positional rule as offlease9 above.
   * Stage 8 (Payment Done), explicit request 2026-11-19 ("add the one stage
   * add stage 8 paymnet done"), confirmed via AskUserQuestion — internal
   * stage 12 (NOT 9, which is already a different, unrelated feature — see
   * offlease9's own entry above), appended to OL_ACTIVE_STAGE_NUMS after 8
   * so it displays as the new "Stage 8". Accounts/Finance's own confirmation
   * that the bank transfer actually cleared, after Stage 7 (Payment Status)
   * is fully complete. Defaults to false for everyone — no hardcoded
   * fallback, same "no baseline" rule as every other key here — must be
   * explicitly granted to whoever holds that role via Roles & Access. */
  { key: 'offlease12', label: 'Off-Lease Stage 8: Payment Done (Accounts/Finance)' },
  /* Stage 4A — Inspection Approval, explicit request 2026-12-02 ("stage 4
   * ke baad stage 4A inspection approval stage add"). Akash reviews Stage
   * 4's own Inspection/Machine Check checklist, edits his own amount per
   * item (and can add new ones), then Approves (moves on, not a hard gate
   * on Stage 5) or Rejects (reopens Stage 4 for correction) — see
   * getOffLeaseInspectionApprovalData/saveOffLeaseInspectionApprovalAction
   * in offlease.service.js. Defaults to false for everyone — must be
   * explicitly granted via Roles & Access, same "no baseline" rule as
   * every other key here. Appended at the end — PERMISSION_KEYS is
   * append-only/positional against the live Team Accounts sheet, see this
   * array's own header comment. */
  { key: 'offleaseinspectionapproval', label: 'Off-Lease Stage 4A: Inspection Approval (Akash)' },
  { key: 'offleasefinalconfirmation', label: 'Off-Lease Stage 4.5: Final Confirmation (client)' }
  /* offlease10 (Off-Lease Stage 3: LR & Return Transportation) — added
     2026-09-18, REMOVED 2026-09-22 (explicit request: Stage 3 itself was
     removed from the pipeline entirely, LR & Return Transportation + its
     Invoice fields gone). It was the very last entry, so deleting it
     outright is safe — nothing after it to shift. The live Team Accounts
     sheet keeps its now-orphaned column, same as any other retired field;
     harmless, never read again. */
];

export const SIDEBAR_KEYS = [
  { key: 'dashboard', label: 'Dashboard' },
  { key: 'myTask', label: 'My Task' },
  { key: 'verify', label: 'Verify Lease' },
  { key: 'approve', label: 'Approve Lease' },
  { key: 'expiry', label: 'Lease Expiry' },
  { key: 'billing', label: 'Billing Sales' },
  { key: 'pendingBilling', label: 'Pending Billing' },
  { key: 'receivables', label: 'Receivables' },
  { key: 'statement', label: 'Monthly Statement' },
  { key: 'outstanding', label: 'Outstanding View' },
  { key: 'deployedSummary', label: 'Deployed Summary' },
  { key: 'report', label: 'Report' },
  { key: 'billingApproval', label: 'Billing Approval' },
  { key: 'disputeApproval', label: 'Dispute Approval' },
  { key: 'approvalSummary', label: 'Approval Summary' },
  // Appended (not inserted) — new columns land at the END of the live
  // "Sidebar Access" sheet so no existing column shifts position. Added for
  // Lease Management's own Renew & Document / Off-Lease pages, which had no
  // dedicated sidebar toggle before (see nav.js's requireBoth wiring).
  { key: 'renewDocument', label: 'Renew & Document' },
  { key: 'offLease', label: 'Off-Lease' },
  /* BUG FOUND AND FIXED 2026-09-10: 'returnDashboard'/'agreementForm' were
     dropped from THIS array on 2026-08-18 when their pages were deleted, but
     the live "Sidebar Access" sheet was never trimmed to match — it still
     physically has both columns (confirmed live: 20 header columns wide,
     this array only accounted for 17). Since this array is read POSITIONALLY
     (row[1 + index]), removing them shifted every later entry's position
     off by 2 relative to the live sheet — appending offLeaseEfficiency
     straight after 'offLease' silently landed it on the leftover
     'returnDashboard' column instead of a new one, and read every existing
     user's old (mostly false) Return Dashboard value as their
     offLeaseEfficiency visibility, hiding the new nav item for everyone.
     Restored as inert placeholders to keep this array's positions aligned
     with the live sheet — neither key appears in RELEVANT_SIDEBAR_KEYS
     (roles.service.js) or as a sidebarKey in nav.js, so they hold their
     slot open without being editable or read anywhere. Do not remove a
     slot from this array again without also shrinking the live sheet. */
  { key: '_retiredReturnDashboard', label: 'Return Dashboard' },
  { key: '_retiredAgreementForm', label: 'Agreement Form' },
  // Genuinely the next free column — appended 2026-09-10. Off-Lease
  // Efficiency had no dedicated sidebar toggle before (nav.js left it
  // unkeyed/always-visible for exactly this reason: no matching column
  // existed here yet). See roles.service.js's _ensureSidebarHeaderWidth for
  // how the live sheet picks up this new column without hiding it from
  // existing users.
  { key: 'offLeaseEfficiency', label: 'Off-Lease Efficiency' },
  // Appended 2026-09-16, same reasoning/mechanism as offLeaseEfficiency
  // directly above — Reports had no sidebar column at all (nav.js left it
  // unkeyed/always-visible), backfilled true for every existing row by
  // _ensureSidebarHeaderWidth so nobody loses it the moment this ships.
  { key: 'reports', label: 'Reports' },
  /* Appended 2026-09-30, explicit request — "Roles & Access"/"API Access"
   * previously had no sidebarKey at all (nav.js gated them purely on the
   * rolesAdmin/apiAdmin PERMISSION keys instead — see nav.js's own comment).
   * This adds a SEPARATE, independent visibility toggle on top of that: both
   * this column AND the matching permission must allow it for the menu item
   * to show (Sidebar.jsx ANDs sidebarKey + permKey together). Same
   * backfilled-to-true-for-existing-rows mechanism as offLeaseEfficiency/
   * reports above, so nobody currently able to see these items loses them
   * the moment this ships. */
  { key: 'rolesAccess', label: 'Roles & Access' },
  { key: 'apiAccess', label: 'API Access' },
  /* Appended 2026-10-01, explicit request — Refunds/Refunds Approval/Renew
   * Approval Pending previously had no sidebarKey at all (nav.js left them
   * unkeyed/always-visible, same "no column exists yet" reasoning as Reports
   * originally had). Same backfilled-to-true-for-existing-rows mechanism as
   * every other entry above, so nobody loses access the moment this ships. */
  { key: 'refunds', label: 'Refunds' },
  { key: 'refundsApproval', label: 'Refunds Approval' },
  { key: 'approvalPending', label: 'Renew Approval Pending' },
  // Appended 2026-10-16, explicit request — PO & Agreement Tracker is a new
  // standalone page (no prior sidebarKey could exist). Same backfilled-to-
  // true-for-existing-rows mechanism as every other entry above, via
  // roles.service.js's _ensureSidebarHeaderWidth.
  { key: 'poAgreementTracker', label: 'PO & Agreement Tracker' },
  // Appended 2026-10-17, explicit request — Sync Status is a new standalone
  // admin page (no prior sidebarKey could exist). Same backfilled-to-
  // true-for-existing-rows mechanism as every other entry above, via
  // roles.service.js's _ensureSidebarHeaderWidth.
  { key: 'syncStatus', label: 'Sync Status' },
  // Appended 2026-10-28, explicit request — SOP/Video are new standalone
  // reference pages (no prior sidebarKey could exist). Same backfilled-to-
  // true-for-existing-rows mechanism as every other entry above, via
  // roles.service.js's _ensureSidebarHeaderWidth.
  { key: 'offLeaseSop', label: 'Off-Lease SOP' },
  // Superseded same day — SOP and Video were consolidated into one sidebar
  // item with SOP/Video as tabs on one page (nav.js), so this key no longer
  // has a matching sidebarKey anywhere. Left in place, inert, rather than
  // removed — same "do not remove a slot, it would shift every later
  // entry's position" rule as _retiredReturnDashboard/_retiredAgreementForm
  // above.
  { key: 'offLeaseSopVideo', label: 'Off-Lease SOP Video' },
  // Appended 2026-12-03, explicit request — the new Renewal Submission Log
  // page (expiry.service.js's getPendingRenewalSubmissionLog/
  // decideRenewalSubmissionLog) is a new standalone page alongside Renew
  // Approval Pending, no prior sidebarKey could exist. Same backfilled-to-
  // true-for-existing-rows mechanism as every other entry above, via
  // roles.service.js's _ensureSidebarHeaderWidth.
  { key: 'renewalSubmissionLog', label: 'Renewal Submission Log' }
];
