/**
 * RENEW / OFF-LEASE DECISION NOTICE
 *
 * Request 2026-12-22: when a container whose Agreement/PO is expiring is
 * moved to Renew or to Off-Lease, tell the client, the container's sale
 * person, Pushpa and CRM.
 *
 * TEST MODE: every notice goes to the auditor only, with the people it will
 * go to listed in the mail. Set EXPIRY_NOTICE_TESTING to false to send to the
 * real recipients.
 *
 * No rates or amounts are included (same rule as the Off-Lease notification).
 */
import { sendMail } from './email.service.js';
import { getSalePersonResolver } from './salesCrmLeads.service.js';
import { emailForSalePerson } from './salePersonAccess.service.js';
import { recordReminderOutcome } from './renewalReminderActivity.service.js';

export const EXPIRY_NOTICE_TESTING = true;
export const EXPIRY_NOTICE_TEST_RECIPIENT = 'auditor@crystalgroup.in';
const PUSHPA = 'pushpa.shetty@crystalgroup.in';
const CRM = 'crm@crystalgroup.in';

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const isUrl = (s) => /^https?:\/\//i.test(String(s || ''));

/** Every e-mail address in a free-text cell ("a@x.com; b@y.com"). */
export function parseEmails(text) {
  const found = String(text ?? '').match(/[^\s,;:<>()"']+@[^\s,;:<>()"']+\.[A-Za-z]{2,}/g) || [];
  const seen = new Set();
  return found.filter((e) => !seen.has(e.toLowerCase()) && seen.add(e.toLowerCase()));
}

/** Who the notice is for, and who actually receives it. */
export function noticeRecipients({ clientEmails = [], salePersonEmail = '' }) {
  const intended = [...new Set([...clientEmails, salePersonEmail, PUSHPA, CRM].filter(Boolean))];
  return { intended, actual: EXPIRY_NOTICE_TESTING ? [EXPIRY_NOTICE_TEST_RECIPIENT] : intended };
}

export function buildExpiryNotice({ decision, container, clientName, salePersonName, fields = [], intended, actedBy }) {
  const headline = decision === 'Renew'
    ? `${container} has been moved to Renew. The renewal is with Pushpa Shetty for approval.`
    : `${container} has been moved to Off-Lease.`;
  const rows = [
    ['Decision', decision],
    ['Container No', container],
    ['Client', clientName],
    ['Sale Person', salePersonName],
    ...fields,
    ['Done by', actedBy]
  ].filter(([, v]) => String(v ?? '').trim() !== '');

  const testBanner = EXPIRY_NOTICE_TESTING ? `TEST MODE — in production this goes to: ${intended.join(', ') || 'nobody (no addresses found)'}` : '';
  const subject = `${decision === 'Renew' ? 'Renewal' : 'Off-Lease'} – ${container}${clientName ? ` – ${clientName}` : ''}`;
  const body = `${testBanner ? `${testBanner}\n\n` : ''}${headline}\n\n${rows.map(([l, v]) => `${l}: ${v}`).join('\n')}\n`;
  const cell = 'padding:8px 12px;border:1px solid #ddd;font-size:13px;';
  const html = `
    ${testBanner ? `<p style="font-family:Arial,sans-serif;background:#fff7e0;border:1px solid #f0d58a;padding:8px 12px;font-size:12.5px;">${esc(testBanner)}</p>` : ''}
    <p style="font-family:Arial,sans-serif;">${esc(headline)}</p>
    <table style="border-collapse:collapse;font-family:Arial,sans-serif;">
      ${rows.map(([l, v]) => `<tr><td style="${cell}background:#f4f4f4;font-weight:bold;white-space:nowrap;">${esc(l)}</td><td style="${cell}">${isUrl(v) ? `<a href="${esc(v)}">Open</a>` : esc(v)}</td></tr>`).join('')}
    </table>`;
  return { subject, body, html };
}

/**
 * Sends the notice. Never throws — a mail problem must never fail the Renew
 * or Off-Lease that already succeeded.
 *   decision: 'Renew' | 'Off-Lease'
 *   clientEmailsText: the Deployed sheet's "Emails" cell (and/or one typed address)
 */
export async function sendExpiryDecisionNotice({ decision, container, clientName, clientEmailsText = '', salePersonName = '', fields = [], actedBy = '' }) {
  await recordReminderOutcome({ container, decision, email: actedBy });
  try {
    let salePerson = salePersonName;
    if (!salePerson && clientName) {
      try { salePerson = (await getSalePersonResolver())(clientName) || ''; } catch (e) { /* best effort */ }
    }
    const salePersonEmail = salePerson ? emailForSalePerson(salePerson) || '' : '';
    const { intended, actual } = noticeRecipients({ clientEmails: parseEmails(clientEmailsText), salePersonEmail });
    const mail = buildExpiryNotice({ decision, container, clientName, salePersonName: salePerson, fields, intended, actedBy });
    const sent = await sendMail({ to: actual.join(', '), ...mail });
    if (!sent?.ok || sent?.stub) console.error(`[EXPIRY-NOTICE] ${decision} notice for ${container} was not sent:`, sent?.error || 'mail not configured');
    else console.log(`[EXPIRY-NOTICE] ${decision} notice for ${container} sent to ${actual.join(', ')}`);
  } catch (e) {
    console.error('[EXPIRY-NOTICE]', e?.message || e);
  }
}
