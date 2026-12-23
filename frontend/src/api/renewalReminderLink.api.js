import { apiClient } from '../shared/auth/index.js';

/** POST /api/renewal-reminder-link/sso — no-login entry point for the
 *  signed reminder link. Returns a real session token (same shape as the
 *  Sales OS SSO endpoints) plus which container to land on. */
export const startRenewalReminderSso = ({ token, action }) =>
  apiClient.post('/renewal-reminder-link/sso', { token, action }).then((r) => r.data);
