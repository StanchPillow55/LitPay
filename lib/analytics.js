// Cost dashboard, forecast and audit export.
const db = require('../db');

const REFRESH_SECONDS = 30;
let refreshedAt = null;

async function refreshDashboard() {
  const at = new Date();
  await db.query('REFRESH MATERIALIZED VIEW CONCURRENTLY mv_session_provider_costs');
  refreshedAt = at;
}

async function dashboard() {
  if (!refreshedAt) await refreshDashboard();
  const [byProvider, bySession] = await Promise.all([
    db.query(`SELECT provider, SUM(spend_count)::int AS "spendCount", SUM(total_cents)::int AS "totalCents"
              FROM mv_session_provider_costs GROUP BY provider ORDER BY provider`),
    db.query(`SELECT session_id AS "sessionId", SUM(spend_count)::int AS "spendCount",
                     SUM(total_cents)::int AS "totalCents"
              FROM mv_session_provider_costs GROUP BY session_id
              ORDER BY SUM(total_cents) DESC, session_id LIMIT 20`)
  ]);
  return { refreshedAt, byProvider: byProvider.rows, bySession: bySession.rows };
}

/** Expected cost of the next `horizon` enrichments: recent purchases weigh more. */
function forecastCost(costs, horizon = 5, alpha = 0.3) {
  if (!costs.length) return 0;
  let weighted = 0;
  let weights = 0;
  for (const cost of costs) { // oldest first; each step fades what came before
    weighted = (1 - alpha) * weighted + cost;
    weights = (1 - alpha) * weights + 1;
  }
  return (weighted / weights) * horizon;
}

/** Mean absolute percentage error of that forecast, replayed over past costs. */
function backtest(costs, horizon = 5, warmup = 5) {
  const errors = [];
  for (let i = warmup; i + horizon <= costs.length; i++) {
    const actual = costs.slice(i, i + horizon).reduce((a, b) => a + b, 0);
    if (actual > 0) errors.push(Math.abs(forecastCost(costs.slice(0, i), horizon) - actual) / actual);
  }
  return errors.length ? (100 * errors.reduce((a, b) => a + b, 0)) / errors.length : null;
}

async function forecast() {
  const { rows } = await db.query(
    `SELECT amount_cents FROM (
       SELECT amount_cents, created_at FROM spend_ledger
       WHERE provider = 'x402' AND status = 'committed' ORDER BY created_at DESC LIMIT 200
     ) recent ORDER BY created_at`
  );
  const costs = rows.map((r) => r.amount_cents);
  return { horizon: 5, sampleSize: costs.length, forecastCents: forecastCost(costs), mapePercent: backtest(costs) };
}

const auditRows = async () => (await db.query(
  `SELECT id, session_id, provider, amount_cents, status, created_at, metadata
   FROM spend_ledger ORDER BY created_at, id`
)).rows;

function toCsv(rows) {
  const columns = ['id', 'session_id', 'provider', 'amount_cents', 'status', 'created_at', 'metadata'];
  const cell = (value) => {
    let s = value instanceof Date ? value.toISOString()
      : value !== null && typeof value === 'object' ? JSON.stringify(value) : String(value ?? '');
    if (/^[=+\-@\t]/.test(s)) s = `'${s}`; // stop spreadsheets running it as a formula
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [columns.join(','), ...rows.map((r) => columns.map((c) => cell(r[c])).join(','))].join('\n') + '\n';
}

module.exports = {
  REFRESH_SECONDS, refreshDashboard, dashboard, forecastCost, backtest, forecast, auditRows, toCsv
};
