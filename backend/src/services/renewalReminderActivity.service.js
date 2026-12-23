/**
 * RENEWAL REMINDER — ACTIVITY LOG (Mongo only, no sheet writes)
 *
 * Request 2026-12-23: when someone clicks Renew / Off-Lease in the expiry
 * mail, keep a record of the timestamp, the status and the e-mail of the
 * person. One doc per container+row in `_renewal_reminder_actions` (the same
 * doc the digest's stop condition already reads), with an `events` trail:
 *   Opened (clicked Renew|Off-Lease in the mail)  ->  Renew requested | Off-Lease
 *
 * Best effort: logging must never fail the Renew / Off-Lease itself.
 */
import { getCollection } from './mongo.service.js';

export const ACTIONS_COLLECTION = '_renewal_reminder_actions';

/** The mail link was opened. `action` is the button clicked ('renew' | 'offlease' | ''). */
export async function recordReminderClick({ container, row, email, action }) {
  const clicked = action === 'renew' ? 'Renew' : action === 'offlease' ? 'Off-Lease' : '';
  const at = new Date();
  const status = clicked ? `Opened (${clicked} clicked)` : 'Opened';
  await getCollection(ACTIONS_COLLECTION).updateOne(
    { container: String(container), row },
    {
      $set: { container: String(container), row, openedAt: at, ssoAs: email || '', clickedAction: clicked, status, statusAt: at, statusBy: email || '' },
      $push: { events: { at, status, email: email || '' } }
    },
    { upsert: true }
  );
}

/** Renew was submitted or the container was moved to Off-Lease. Only touches a
 *  container that was opened from a mail link — never creates a record, so an
 *  in-app action stays out of the log. */
export async function recordReminderOutcome({ container, decision, email }) {
  try {
    const at = new Date();
    const status = decision === 'Renew' ? 'Renew requested' : 'Off-Lease';
    await getCollection(ACTIONS_COLLECTION).updateMany(
      { container: String(container) },
      { $set: { status, statusAt: at, statusBy: email || '' }, $push: { events: { at, status, email: email || '' } } }
    );
  } catch (e) {
    console.error('[RENEWAL-REMINDER-ACTIVITY]', e?.message || e);
  }
}
