import * as offLeaseService from '../services/offlease.service.js';

/** GET /api/final-confirmation-invoice — no-login read for the signed Accounts
 *  invoice link (explicit request 2026-12-19). The token is the credential. */
export async function getForLink(req, res) {
  const { rowNum, containerNo, token } = req.query;
  res.json({ entry: await offLeaseService.getFinalConfirmationInvoiceForLink(Number(rowNum), containerNo, token) });
}

/** POST /api/final-confirmation-invoice/note — Accounts adds a Remark or a Query;
 *  CRM is mailed. */
export async function addNoteViaLink(req, res) {
  const { rowNum, containerNo, token, kind, text } = req.body;
  res.json(await offLeaseService.addFinalConfirmationAccountsNoteViaLink(Number(rowNum), containerNo, token, { kind, text }));
}

/** POST /api/final-confirmation-invoice/save — Accounts uploads the PI / Tax
 *  invoice and/or records Payment Received for one ticked row. */
export async function saveViaLink(req, res) {
  const { rowNum, containerNo, token, rowKey, base64Data, mimeType, fileName, paymentReceived } = req.body;
  res.json(await offLeaseService.saveFinalConfirmationInvoiceViaLink(Number(rowNum), containerNo, token, rowKey, { base64Data, mimeType, fileName, paymentReceived }));
}
