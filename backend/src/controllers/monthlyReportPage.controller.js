import { getMonthlyReport, getDeployedMonthDetail } from '../services/monthlyReportPage.service.js';

/** GET /monthly-report?month=YYYY-MM — all four tabs' data for one month. */
export async function getReport(req, res) {
  res.json(await getMonthlyReport(req.user, String(req.query.month || '')));
}

/** GET /monthly-report/deployed-detail?month=YYYY-MM&category=opening|addition|deletion|net|finalBilling|closing */
export async function getDeployedDetail(req, res) {
  res.json(await getDeployedMonthDetail(String(req.query.month || ''), String(req.query.category || '')));
}
