import { apiClient } from '../shared/auth/index.js';

/** Outbox status (admin-only) — what's still pending replay to live Google Sheets after a Mongo-first write. */
export const getSyncStatus = () => apiClient.get('/sync-status').then((r) => r.data);

/** Requeues one stuck (dead/skipped/failed) entry for another attempt — admin-only. */
export const retrySyncEntry = (id) => apiClient.post(`/sync-status/${id}/retry`).then((r) => r.data);
