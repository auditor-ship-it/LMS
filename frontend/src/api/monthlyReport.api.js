import { apiClient } from '../shared/auth/index.js';

/** All four Monthly Report tabs for one month ("YYYY-MM"; blank = current month). */
export const getMonthlyReport = (month) =>
  apiClient.get('/monthly-report', { params: month ? { month } : {} }).then((r) => r.data);

/** Containers behind one Deployed Summary figure (rate is never included). */
export const getMonthlyDeployedDetail = (month, category) =>
  apiClient.get('/monthly-report/deployed-detail', { params: { month, category } }).then((r) => r.data);
