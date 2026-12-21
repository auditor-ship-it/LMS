import 'dotenv/config';

const CENTRAL = String(process.env.DATA_SOURCE || '').toLowerCase() === 'central';
// DATA_SOURCE=central never talks to Google, so it needs the central DB instead of Google credentials.
const REQUIRED = CENTRAL
  ? ['CENTRAL_DATABASE_URL', 'MONGODB_URI', 'MONGO_DB_NAME']
  : [
    'GOOGLE_PROJECT_ID',
    'GOOGLE_CLIENT_EMAIL',
    'GOOGLE_PRIVATE_KEY',
    'GOOGLE_SHEET_ID',
    'MONGODB_URI',
    'MONGO_DB_NAME'
  ];

const missing = REQUIRED.filter((key) => !process.env[key] || String(process.env[key]).trim() === '');
if (missing.length) {
  console.error(`[env] Missing required environment variables: ${missing.join(', ')}`);
  console.error('[env] Check backend/.env — see README.md for setup.');
  process.exit(1);
}

// Apps Script / dotenv often stores the private key with literal \n escapes.
const normalizedPrivateKey = String(process.env.GOOGLE_PRIVATE_KEY || '').includes('\\n')
  ? process.env.GOOGLE_PRIVATE_KEY.replace(/\\n/g, '\n')
  : process.env.GOOGLE_PRIVATE_KEY;

export const env = {
  port: Number(process.env.PORT) || 4000,
  host: process.env.HOST || '0.0.0.0',
  nodeEnv: process.env.NODE_ENV || 'development',

  googleProjectId: process.env.GOOGLE_PROJECT_ID,
  googleClientEmail: process.env.GOOGLE_CLIENT_EMAIL,
  googlePrivateKeyId: process.env.GOOGLE_PRIVATE_KEY_ID,
  googleClientId: process.env.GOOGLE_CLIENT_ID,
  googleClientX509CertUrl: process.env.GOOGLE_CLIENT_X509_CERT_URL,
  googlePrivateKey: normalizedPrivateKey,
  googleSheetId: process.env.GOOGLE_SHEET_ID,
  appsScriptId: process.env.APPS_SCRIPT_ID,

  // New — not in the original Apps Script env. Optional: features that need
  // them fail gracefully with a clear error rather than crashing at boot.
  googleDriveFolderId: process.env.GOOGLE_DRIVE_FOLDER_ID || '',
  enableCron: String(process.env.ENABLE_CRON || '').toLowerCase() === 'true',

  /* Accounts & Collection app — Tally outstanding shown on Off-Lease Stage 1.
     Server-side only: these credentials must never reach the browser. */
  /* Default moved off accounts-collection.vercel.app 2026-11-17 — that
     deployment is disabled and answers 402 on every route, including
     /api/auth/login, which surfaced as "Accounts API login failed (402):
     no token" on Off-Lease Stage 1. */
  accountsApiUrl: process.env.ACCOUNTS_API_URL || 'https://collections.crystalgrp.xyz',
  /* Replaced the Employee-ID/password service account 2026-11-17: that login
     no longer exists on the new host, and /api/v1 (the supported read API) is
     API-key-only. See accountsApi.service.js's header. */
  accountsApiKey: process.env.ACCOUNTS_API_KEY || '',

  /* SMTP. MAIL_PASS must be a Gmail APP PASSWORD (2-Step Verification on, then
     Security > App passwords) — an account password is rejected by Google. */
  mailHost: process.env.MAIL_HOST || '',
  mailPort: process.env.MAIL_PORT || '587',
  mailUser: process.env.MAIL_USER || '',
  mailPass: process.env.MAIL_PASS || '',
  mailFrom: process.env.MAIL_FROM || '',

  /* -- Sales CRM (READ-ONLY) ---------------------------------------------
     A SEPARATE Atlas cluster owned by the Sales CRM app. Its
     `existing_leads` collection is the source of truth for which
     salesperson a company is assigned to (admins reassign leads there, and
     only there). Lease Expiry mirrors that onto its "Sale Person" column --
     see services/salesCrmLeads.service.js. This app never writes to it.

     Optional on purpose: leave SALES_CRM_MONGODB_URI unset and Lease Expiry
     keeps showing the Deployed sheet's own "Sale Person" cell, exactly as it
     did before this integration existed. */
  salesCrmUri: process.env.SALES_CRM_MONGODB_URI || '',
  salesCrmDbName: process.env.SALES_CRM_DB_NAME || 'sales_crm',
  salesCrmLeadsCollection: process.env.SALES_CRM_LEADS_COLLECTION || 'existing_leads',
  /* How long the company -> salesperson map is held in memory: a background
     re-read every 30 minutes, in effect. A reassignment made in the CRM
     appears on Lease Expiry within this window on its own; the "Sync Sale
     Person" button on that page (POST /api/expiry/sale-person/refresh) drops
     the cache and re-reads immediately for anyone who cannot wait. */
  salesCrmCacheSecs: Number(process.env.SALES_CRM_CACHE_SECONDS) || 1800,

  /* -- Sales CRM renewal handoff ------------------------------------------
     "Renew via Sales CRM" (Lease Expiry) mints a signed link to the Sales
     CRM's own renewal-entry form (the "Success" form with Grade/Rev
     Share/LM/Client/Product/Addendum fields) so a salesperson doesn't have
     to log in twice or retype the company/container. See
     services/renewalHandoff.service.js.

     BOTH sides of this are optional-until-configured, same convention as
     salesCrmUri above:
       - salesCrmRenewalFormUrl: the target form's URL. Unknown as of writing
         this — the button is wired and will mint a real token the moment
         this is set, no code change needed.
       - salesCrmHandoffSecret: HS256 signing key for the token (a standard
         JWT — see utils/jwtLite.js). Signing it here is only half the
         contract: the Sales CRM side needs matching verification code added
         by whoever owns that app, sharing this same secret out of band
         (never commit it to either repo). Until that exists, the link still
         opens the form (once the URL above is set) but doesn't actually log
         the salesperson in — the token rides along unused.
     Minting refuses (503) with a clear message while either is unset,
     rather than silently handing out an unsigned or unusable link. */
  salesCrmRenewalFormUrl: process.env.SALES_CRM_RENEWAL_FORM_URL || '',
  salesCrmHandoffSecret: process.env.SALES_CRM_HANDOFF_SECRET || '',
  salesCrmHandoffTtlSecs: Number(process.env.SALES_CRM_HANDOFF_TTL_SECONDS) || 600,

  /* Refunds' no-login review links (explicit request 2026-10-01) — the HOD/
     CEO/Accounts "Review Link" columns written into the Offlease Bills
     sheet/emailed at each stage. Same signed-token mechanism as the Sales
     CRM handoff above (utils/jwtLite.js), own dedicated secret — a leaked
     Sales CRM secret must not also unlock these links, and vice versa.
     Optional on purpose, same "degrades gracefully" convention as
     salesCrmHandoffSecret: unset, the email link falls back to the old
     session-required /refunds-approval page instead of minting an unusable
     token. */
  refundReviewSecret: process.env.REFUND_REVIEW_SECRET || '',
  // Filled from Mongo at startup (runtimeSecrets.js) — see utils/linkSigning.js.
  sharedLinkSecret: '',

  /* Off-Lease Stage 4A (Inspection Approval) approver - confirmed
     2026-12-16. Recorded as "approved by" when a decision comes in
     through the no-login review link and nobody is signed in, which is
     the normal case: that link is opened straight from the Off-Lease
     Tracking sheet, so the token is the only thing identifying the
     reviewer (see _inspectionApprovalActor in offlease.service.js).
     Before this the column held the literal string
     "Akash (via review link)" - a label sitting in a column every later
     reader treats as an address.

     Defaulted in code rather than left to the environment on purpose:
     this has exactly one correct value, the deploy that needs it is the
     one that ships this line, and a missed Render variable would quietly
     put approvals back to an unattributed marker. The env var still wins
     if it is set, for when the approver changes. */
  offleaseInspectionApproverEmail: process.env.OFFLEASE_INSPECTION_APPROVER_EMAIL || 'aa@crystalgroup.in',

  /* Renewal reminder's no-login Renew/Off-Lease action links (explicit
     request 2026-10-30) — same signed-token mechanism as the two above
     (utils/jwtLite.js), own dedicated secret — same "a leaked secret must
     not also unlock an unrelated flow's links" reasoning as refundReviewSecret
     vs salesCrmHandoffSecret. Optional on purpose, same "degrades
     gracefully" convention: unset, the digest email falls back to the
     Phase 1 shared /lease-expiry link instead of minting an unusable
     token — see renewalReminderLink.service.js's mintRenewalReminderLink. */
  renewalReminderLinkSecret: process.env.RENEWAL_REMINDER_LINK_SECRET || '',

  /* Stage 4A (Inspection Approval, Akash)'s no-login review link — explicit
     request 2026-12-04 ("link kiya tho bina login password ke dirct woh
     open hoye and approval and edit kar skte hai"), same signed-token
     mechanism and same "own dedicated secret" reasoning as refundReviewSecret
     above. Defaults to refundReviewSecret when its own dedicated env var
     isn't set — unlike the other three, this one degrades to an ALREADY
     working secret (confirmed configured — the refund review feature is
     live) rather than to "feature disabled", so the link works immediately
     without a new deploy step; set INSPECTION_APPROVAL_LINK_SECRET later to
     give it its own, as every other link flow here already has. */
  inspectionApprovalLinkSecret: process.env.INSPECTION_APPROVAL_LINK_SECRET || process.env.REFUND_REVIEW_SECRET || '',

  /* "Never rewrite a review link in the shared live Sheet from this server."
     Set OL_REVIEW_LINK_READONLY=true in a DEVELOPER's backend/.env.
     BUG FOUND AND FIXED 2026-12-08 (explicit report, with the production
     403 on screen: "mai alag deployed kiya tho yah chalta hai, and mai kuch
     change localhost mai karne jata hu tho yah error aate hai").
     Localhost and production sign these tokens with DIFFERENT secrets but
     write their links into the SAME live Off-Lease Tracking sheet. The
     stale-link self-heal then turns a one-off mismatch into a tug-of-war:
     a dev opening a link re-mints it with the dev secret and overwrites the
     sheet cell, which breaks that row for Akash on production; production's
     own self-heal overwrites it back, which breaks it for the dev. Whoever
     looked last wins, and the row flips between working and 403.
     Default FALSE, so production behaviour is exactly unchanged whether or
     not it sets NODE_ENV — the dev machine opts itself out, rather than the
     guard trying to guess which server it is running on and risking a
     silent loss of the self-heal in production. The real fix is still to
     give localhost the SAME INSPECTION_APPROVAL_LINK_SECRET as production;
     this only stops a mismatch from damaging shared data. */
  reviewLinkWritesDisabled: String(process.env.OL_REVIEW_LINK_READONLY || '').toLowerCase() === 'true',

  mongoUri: process.env.MONGODB_URI,
  mongoDbName: process.env.MONGO_DB_NAME,
  enableSheetsSync: String(process.env.ENABLE_SHEETS_SYNC || '').toLowerCase() === 'true',

  /* Daily WhatsApp Report (Sale Person — Contract Expiry Summary) scheduler —
     same "default OFF, explicit opt-in" gating convention as enableCron/
     enableSheetsSync above. Defaults OFF so nothing auto-sends over WhatsApp
     until the user explicitly enables it; the admin UI (QR link, manual
     Preview/Send now) works regardless of this flag. */
  enableWhatsappReport: String(process.env.ENABLE_WHATSAPP_REPORT || '').toLowerCase() === 'true',

  // Kill switch for the public read-only API (/api/public/v1) — flip to
  // 'false' in the env file to take it offline instantly (no code change,
  // no redeploy) if a key leaks or the endpoint needs to come down in a
  // hurry. Defaults to enabled since the feature is meant to be live.
  enablePublicApi: String(process.env.ENABLE_PUBLIC_API ?? 'true').toLowerCase() !== 'false',
  outboxPollMs: Number(process.env.OUTBOX_POLL_MS) || 7000
};

if (!env.salesCrmUri) {
  console.warn('[env] SALES_CRM_MONGODB_URI not set — Lease Expiry will show the Deployed sheet\'s own "Sale Person" values instead of the live Sales CRM assignment. See README.md.');
}

if (!env.salesCrmRenewalFormUrl || !env.salesCrmHandoffSecret) {
  console.warn('[env] SALES_CRM_RENEWAL_FORM_URL and/or SALES_CRM_HANDOFF_SECRET not set — "Renew via Sales CRM" will show an error until both are configured. See README.md.');
}

if (!env.refundReviewSecret) {
  console.warn('[env] REFUND_REVIEW_SECRET not set — Refunds approval emails/sheet links will fall back to the session-required review page instead of a no-login link. Set REFUND_REVIEW_SECRET (any long random string) to enable it.');
}

if (!env.renewalReminderLinkSecret) {
  console.warn('[env] RENEWAL_REMINDER_LINK_SECRET not set — the renewal reminder digest will fall back to the shared /lease-expiry link instead of per-container no-login action links. Set RENEWAL_REMINDER_LINK_SECRET (any long random string) to enable it.');
}

if (!env.googleDriveFolderId) {
  console.warn('[env] GOOGLE_DRIVE_FOLDER_ID not set — file uploads (verify docs, payment proofs, agreements) will fail until you share a Drive folder with the service account and set this var. See README.md.');
}
