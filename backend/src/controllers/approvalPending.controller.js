import * as refundsService from '../services/refunds.service.js';
import * as offLeaseService from '../services/offlease.service.js';
import { AppError } from '../utils/AppError.js';

/**
 * "Approval Pending" public-API domain (request 2026-12-25) — the same two
 * queues the Off-Lease "Approval Pending" tab shows:
 *   ceoRefunds  — SD Refund bills waiting on the CEO (Stage 6C)
 *   inspection  — Stage 4A Inspection Approval (Akash)
 * Read needs the `approvalpending` scope; the bulk approve needs
 * `approvalpending:write` and runs as the key's "acts as" LMS user, so that
 * person's own permissions (refundsApprovalCeo / offleaseinspectionapproval)
 * still decide what is allowed — exactly like the in-app buttons.
 */

/** GET — both queues. `req.user` is null for a read-only key (see reuse() in public.routes.js). */
export async function list(req, res) {
  const [refunds, inspection] = await Promise.all([
    refundsService.getRefundEntries(req.user?.email ?? null),
    offLeaseService.getOffLeaseInspectionApprovalData(req.user)
  ]);
  const ceoRefunds = refunds.filter((r) => r.currentStage === 'ceo');
  const inspectionRows = inspection?.data || [];
  res.json({
    counts: { ceoRefunds: ceoRefunds.length, inspection: inspectionRows.length, total: ceoRefunds.length + inspectionRows.length },
    ceoRefunds,
    inspection: inspectionRows
  });
}

/**
 * POST — approve OR reject many at once. Body:
 *   { decision?: 'approve' | 'reject' (default 'approve'), remarks,
 *     items: [{ type: 'ceo', rowNum }, { type: 'inspection', container, rowNum }] }
 * Items are decided one after another; one failing never stops the rest.
 * Inspection items are decided AS STORED (Stage 4's own estimates).
 * remarks are REQUIRED when rejecting (and when approving refunds).
 * Reject means: refund -> status 'Rejected' (final, bill closed);
 *               inspection -> 'Sent Back' (Stage 4 reopens for correction —
 *               that is what saveOffLeaseInspectionApprovalActionFast does
 *               with 'Rejected', same as the in-app Reject button).
 * Response: { decision, ok, skipped, failed, results: [{ type, rowNum, container?, outcome, message? }] }
 *   outcome: 'approved' | 'rejected' | 'skipped' | 'failed'.
 */
export async function bulkApprove(req, res) {
  const { remarks = '', items } = req.body || {};
  if (!Array.isArray(items) || !items.length) throw new AppError('items must be a non-empty array.', 400);
  if (items.length > 200) throw new AppError('At most 200 items per request.', 400);
  const rawDecision = String(req.body?.decision ?? 'approve').trim().toLowerCase();
  if (!['approve', 'approved', 'reject', 'rejected'].includes(rawDecision)) throw new AppError('decision must be "approve" or "reject".', 400);
  const reject = rawDecision.startsWith('reject');
  const email = req.user.email;
  const wantsCeo = items.some((i) => i?.type === 'ceo');
  if (reject && !String(remarks).trim()) throw new AppError('remarks are required when rejecting.', 400);
  if (wantsCeo && !String(remarks).trim()) throw new AppError('remarks are required when approving refunds.', 400);

  let inspectionRows = null;
  const out = { decision: reject ? 'reject' : 'approve', ok: 0, skipped: 0, failed: 0, results: [] };
  for (const it of items) {
    const base = { type: it?.type, rowNum: it?.rowNum, ...(it?.container ? { container: it.container } : {}) };
    try {
      let result;
      if (it?.type === 'ceo') {
        result = await refundsService.decideRefundApprovalFast(Number(it.rowNum), 'ceo', reject ? 'rejected' : 'approved', remarks, email);
      } else if (it?.type === 'inspection') {
        if (!inspectionRows) inspectionRows = (await offLeaseService.getOffLeaseInspectionApprovalData(req.user))?.data || [];
        const row = inspectionRows.find((r) => r._rowNum === Number(it.rowNum) && (!it.container || String(r.container) === String(it.container)));
        if (!row) { out.skipped += 1; out.results.push({ ...base, outcome: 'skipped', message: 'Not in the pending queue (already decided?)' }); continue; }
        result = await offLeaseService.saveOffLeaseInspectionApprovalActionFast(row.container, reject ? 'Rejected' : 'Approved', email, remarks, row.items, row._rowNum);
      } else {
        throw new AppError('type must be "ceo" or "inspection".', 400);
      }
      if (result === 'INVALID_STATE' || result === 'ALREADY_PROCESSED') { out.skipped += 1; out.results.push({ ...base, outcome: 'skipped', message: 'Already decided or not this stage\'s turn' }); }
      else { out.ok += 1; out.results.push({ ...base, outcome: reject ? 'rejected' : 'approved' }); }
    } catch (e) {
      out.failed += 1;
      out.results.push({ ...base, outcome: 'failed', message: e?.message || String(e) });
    }
  }
  res.json(out);
}
