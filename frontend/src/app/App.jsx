import { Routes, Route, Navigate } from 'react-router-dom';
import { RequireAuth } from '../components/layout/RequireAuth.jsx';
import { AppShell } from '../components/layout/AppShell.jsx';
import { ErrorBoundary } from '../components/layout/ErrorBoundary.jsx';
import { LoginPage } from '../pages/auth/LoginPage.jsx';
import { SsoSalesOsPage } from '../pages/sso/SsoSalesOsPage.jsx';
import { SsoLeaseExpiryPage } from '../pages/sso/SsoLeaseExpiryPage.jsx';
import { SsoRenewDocumentPage } from '../pages/sso/SsoRenewDocumentPage.jsx';
import { SsoApprovalPendingPage } from '../pages/sso/SsoApprovalPendingPage.jsx';
import { RefundReviewPage } from '../pages/refundReview/RefundReviewPage.jsx';
import { InspectionApprovalReviewPage } from '../pages/inspectionApprovalReview/InspectionApprovalReviewPage.jsx';
import { FinalConfirmationInvoicePage } from '../pages/finalConfirmationInvoice/FinalConfirmationInvoicePage.jsx';
import { RenewalReminderLinkPage } from '../pages/renewalReminderLink/RenewalReminderLinkPage.jsx';
import { IconSprite } from '../components/ui/IconSprite.jsx';
import { ROUTES } from '../constants/routes.js';

/**
 * Sub-paths under "/" aren't rendered via nested <Route element>s — AppShell's
 * KeepAlivePages picks the page to show from the URL itself and keeps every
 * visited one mounted. The "*" route below just tells react-router that any
 * sub-path is valid so it doesn't fall through the top-level <Routes>.
 */
export default function App() {
  return (
    <ErrorBoundary>
      <IconSprite />
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        {/* Sales OS deep-link SSO landing — deliberately OUTSIDE RequireAuth:
            there is no session until this page's own first call creates one
            by employeeCode alone (no password screen). See
            pages/sso/SsoSalesOsPage.jsx. */}
        <Route path="/sso/sales-os" element={<SsoSalesOsPage />} />
        {/* Sales OS's "Lease" section embed — the real Lease Expiry page
            (data, Renew/Off-Lease/Remarks actions, same backend), SSO'd the
            same way, no lead/company context needed. See
            pages/sso/SsoLeaseExpiryPage.jsx. */}
        <Route path="/sso/lease-expiry" element={<SsoLeaseExpiryPage />} />
        {/* Same idea — Renew & Document (Update Agreement/Save/Send Back)
            and Approval Pending (Approve/Reject), each the real page. */}
        <Route path="/sso/renew-document" element={<SsoRenewDocumentPage />} />
        <Route path="/sso/approval-pending" element={<SsoApprovalPendingPage />} />
        {/* No-login Refund review (explicit request 2026-10-01) — reached only
            via the signed ?rowNum=&stage=&token= link written into the
            Offlease Bills sheet / emailed at each stage. No session exists or
            is created here; the token itself authorizes the one row/stage it
            names. See pages/refundReview/RefundReviewPage.jsx. */}
        <Route path="/refund-review" element={<RefundReviewPage />} />
        {/* No-login Stage 4A (Inspection Approval) review — explicit request
            2026-12-04. Reached only via the signed ?rowNum=&containerNo=&token=
            link minted from the real InspectionApprovalQueue page's own "Copy
            Review Link" button. See
            pages/inspectionApprovalReview/InspectionApprovalReviewPage.jsx. */}
        <Route path="/inspection-approval-review" element={<InspectionApprovalReviewPage />} />
        {/* No-login Stage 4.5 Accounts invoice page (PI / Tax upload) — explicit
            request 2026-12-19. Reached only via the signed link in the "please
            raise PI / Tax Invoice" mail. See pages/finalConfirmationInvoice/. */}
        <Route path="/final-confirmation-invoice" element={<FinalConfirmationInvoicePage />} />
        {/* No-login renewal reminder action (explicit request 2026-10-30) —
            reached only via the signed ?token= link minted into the renewal
            reminder digest email. Unlike /refund-review, this one SSOs the
            clicker in as the container's resolved KAM and renders the REAL
            Lease Expiry page (an explicitly confirmed trade-off — see
            renewalReminderLink.service.js's ssoIntoLeaseExpiry). See
            pages/renewalReminderLink/RenewalReminderLinkPage.jsx. */}
        <Route path="/renewal-reminder-review" element={<RenewalReminderLinkPage />} />
        <Route
          path="/"
          element={(
            <RequireAuth>
              <AppShell />
            </RequireAuth>
          )}
        >
          <Route index element={<Navigate to={ROUTES.MY_TASK} replace />} />
          <Route path="*" element={null} />
        </Route>
      </Routes>
    </ErrorBoundary>
  );
}
