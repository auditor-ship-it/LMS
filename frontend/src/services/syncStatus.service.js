import { getSyncStatus, retrySyncEntry } from '../api/syncStatus.api.js';

export async function fetchSyncStatus() {
  return getSyncStatus();
}

export async function retrySyncStatusEntry(id) {
  return retrySyncEntry(id);
}
