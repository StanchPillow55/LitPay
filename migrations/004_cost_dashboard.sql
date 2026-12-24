-- Cached totals behind the cost dashboard. Refreshed by the server.
CREATE MATERIALIZED VIEW IF NOT EXISTS mv_session_provider_costs AS
SELECT session_id, provider, COUNT(*)::int AS spend_count,
       SUM(amount_cents)::bigint AS total_cents, MAX(created_at) AS last_spend_at
FROM spend_ledger
WHERE status = 'committed'
GROUP BY session_id, provider;

-- REFRESH ... CONCURRENTLY needs a unique index
CREATE UNIQUE INDEX IF NOT EXISTS idx_mv_costs_session_provider
  ON mv_session_provider_costs(session_id, provider);
