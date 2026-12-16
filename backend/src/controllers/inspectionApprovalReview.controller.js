import * as offLeaseService from '../services/offlease.service.js';

/** GET /api/inspection-approval-review — no-login read for the signed
 *  review link (explicit request 2026-12-04, same posture as
 *  refundReview.routes.js's own getForReview). Token carries its own
 *  rowNum/containerNo; verified inside the service. */
export async function getForReview(req, res) {
  const { rowNum, containerNo, token } = req.query;
  res.json({ entry: await offLeaseService.getInspectionApprovalEntryForReview(Number(rowNum), containerNo, token) });
}

/** POST /api/inspection-approval-review/decide — no-login decision for the
 *  signed review link. The token IS the authorization
 *  (decideInspectionApprovalViaLink skips checkActionPermission).
 *
 *  req.user is passed only to RECORD who approved, never to authorize:
 *  optionalAuth (app.js) resolves it when the reviewer happens to be
 *  signed in, and the Stage 4A "approved by" column gets their real
 *  address instead of a fixed label. No session is required and none is
 *  requested — see _inspectionApprovalActor in offlease.service.js. */
export async function decideViaLink(req, res) {
  const { rowNum, containerNo, token, status, remarks, items } = req.body;
  res.json({
    result: await offLeaseService.decideInspectionApprovalViaLink(
      Number(rowNum), containerNo, status, remarks, items, token, req.user?.email
    )
  });
}
