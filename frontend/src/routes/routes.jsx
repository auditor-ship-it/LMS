import { lazy } from 'react';
import { ROUTES } from '../constants/routes.js';

const MyTaskPage = lazy(() => import('../pages/myTask/MyTaskPage.jsx').then((m) => ({ default: m.MyTaskPage })));
const VerifyLeasePage = lazy(() => import('../pages/verifyLease/VerifyLeasePage.jsx').then((m) => ({ default: m.VerifyLeasePage })));
const ApproveLeasePage = lazy(() => import('../pages/approveLease/ApproveLeasePage.jsx').then((m) => ({ default: m.ApproveLeasePage })));
const LeaseExpiryPage = lazy(() => import('../pages/leaseExpiry/LeaseExpiryPage.jsx').then((m) => ({ default: m.LeaseExpiryPage })));
const RenewDocumentPage = lazy(() => import('../pages/renewDocument/RenewDocumentPage.jsx').then((m) => ({ default: m.RenewDocumentPage })));
const ApprovalPendingPage = lazy(() => import('../pages/renewDocument/ApprovalPendingPage.jsx').then((m) => ({ default: m.ApprovalPendingPage })));
const RenewalSubmissionLogPage = lazy(() => import('../pages/renewDocument/RenewalSubmissionLogPage.jsx').then((m) => ({ default: m.RenewalSubmissionLogPage })));
const NewLeasePage = lazy(() => import('../pages/leaseExpiry/NewLeasePage.jsx').then((m) => ({ default: m.NewLeasePage })));
const OffLeasePage = lazy(() => import('../pages/offLease/OffLeasePage.jsx').then((m) => ({ default: m.OffLeasePage })));
const ContainerDetailPage = lazy(() => import('../pages/offLease/ContainerDetailPage.jsx').then((m) => ({ default: m.ContainerDetailPage })));
const OffLeaseEfficiencyPage = lazy(() => import('../pages/offLease/OffLeaseEfficiencyPage.jsx').then((m) => ({ default: m.OffLeaseEfficiencyPage })));
const OffLeaseTatPage = lazy(() => import('../pages/offLease/OffLeaseTatPage.jsx').then((m) => ({ default: m.OffLeaseTatPage })));
const DeployedSummaryPage = lazy(() => import('../pages/deployedSummary/DeployedSummaryPage.jsx').then((m) => ({ default: m.DeployedSummaryPage })));
const MonthlyReportPage = lazy(() => import('../pages/monthlyReport/MonthlyReportPage.jsx').then((m) => ({ default: m.MonthlyReportPage })));
const PoAgreementTrackerPage = lazy(() => import('../pages/poAgreementTracker/PoAgreementTrackerPage.jsx').then((m) => ({ default: m.PoAgreementTrackerPage })));
const OffLeaseSopPage = lazy(() => import('../pages/sop/DriveEmbedPage.jsx').then((m) => ({ default: m.OffLeaseSopPage })));
const RolesAccessPage = lazy(() => import('../pages/rolesAccess/RolesAccessPage.jsx').then((m) => ({ default: m.RolesAccessPage })));
const ApiAccessPage = lazy(() => import('../pages/apiAccess/ApiAccessPage.jsx').then((m) => ({ default: m.ApiAccessPage })));
const SyncStatusPage = lazy(() => import('../pages/syncStatus/SyncStatusPage.jsx').then((m) => ({ default: m.SyncStatusPage })));
const ReportsPage = lazy(() => import('../pages/reports/ReportsPage.jsx').then((m) => ({ default: m.ReportsPage })));
const RefundsPage = lazy(() => import('../pages/refunds/RefundsPage.jsx').then((m) => ({ default: m.RefundsPage })));
const RefundsApprovalPage = lazy(() => import('../pages/refunds/RefundsApprovalPage.jsx').then((m) => ({ default: m.RefundsApprovalPage })));

const Stage1Page = lazy(() => import('../pages/stages/Stage1Page.jsx').then((m) => ({ default: m.Stage1Page })));
const Stage2Page = lazy(() => import('../pages/stages/Stage2Page.jsx').then((m) => ({ default: m.Stage2Page })));
const Stage3Page = lazy(() => import('../pages/stages/Stage3Page.jsx').then((m) => ({ default: m.Stage3Page })));
const Stage4Page = lazy(() => import('../pages/stages/Stage4Page.jsx').then((m) => ({ default: m.Stage4Page })));
const Stage5Page = lazy(() => import('../pages/stages/Stage5Page.jsx').then((m) => ({ default: m.Stage5Page })));
const Stage6Page = lazy(() => import('../pages/stages/Stage6Page.jsx').then((m) => ({ default: m.Stage6Page })));
const Stage7Page = lazy(() => import('../pages/stages/Stage7Page.jsx').then((m) => ({ default: m.Stage7Page })));
const Stage8Page = lazy(() => import('../pages/stages/Stage8Page.jsx').then((m) => ({ default: m.Stage8Page })));
// Stage 9 is the movement-entry module, not a pipeline stage — it has its own
// page rather than a StagePageBase wrapper.
const Stage9Page = lazy(() => import('../pages/stages/Stage9Page.jsx').then((m) => ({ default: m.Stage9Page })));

/** Route config consumed by App.jsx — one entry per sidebar leaf, all lazy-loaded. */
export const APP_ROUTES = [
  { path: ROUTES.MY_TASK, element: MyTaskPage },
  { path: ROUTES.VERIFY_LEASE, element: VerifyLeasePage },
  { path: ROUTES.APPROVE_LEASE, element: ApproveLeasePage },
  { path: ROUTES.LEASE_EXPIRY, element: LeaseExpiryPage },
  { path: ROUTES.RENEW_DOCUMENT, element: RenewDocumentPage },
  { path: ROUTES.APPROVAL_PENDING, element: ApprovalPendingPage },
  { path: ROUTES.RENEWAL_SUBMISSION_LOG, element: RenewalSubmissionLogPage },
  { path: ROUTES.NEW_LEASE, element: NewLeasePage },
  { path: ROUTES.OFF_LEASE, element: OffLeasePage },
  { path: ROUTES.OFF_LEASE_RECORD, element: ContainerDetailPage },
  { path: ROUTES.OFF_LEASE_EFFICIENCY, element: OffLeaseEfficiencyPage },
  { path: ROUTES.OFF_LEASE_TAT, element: OffLeaseTatPage },
  { path: ROUTES.DEPLOYED_SUMMARY, element: DeployedSummaryPage },
  { path: ROUTES.MONTHLY_REPORT, element: MonthlyReportPage },
  { path: ROUTES.PO_AGREEMENT_TRACKER, element: PoAgreementTrackerPage },
  { path: ROUTES.OFF_LEASE_SOP, element: OffLeaseSopPage },
  { path: ROUTES.ROLES_ACCESS, element: RolesAccessPage },
  { path: ROUTES.API_ACCESS, element: ApiAccessPage },
  { path: ROUTES.SYNC_STATUS, element: SyncStatusPage },
  { path: ROUTES.REPORTS, element: ReportsPage },
  { path: ROUTES.REFUNDS, element: RefundsPage },
  { path: ROUTES.REFUNDS_APPROVAL, element: RefundsApprovalPage },
  { path: ROUTES.stage(1), element: Stage1Page },
  { path: ROUTES.stage(2), element: Stage2Page },
  { path: ROUTES.stage(3), element: Stage3Page },
  { path: ROUTES.stage(4), element: Stage4Page },
  { path: ROUTES.stage(5), element: Stage5Page },
  { path: ROUTES.stage(6), element: Stage6Page },
  { path: ROUTES.stage(7), element: Stage7Page },
  { path: ROUTES.stage(8), element: Stage8Page },
  { path: ROUTES.stage(9), element: Stage9Page }
];
