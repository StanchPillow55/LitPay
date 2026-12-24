// Usage metering. Every event is stored locally. It is also sent to Stripe when
// STRIPE_METERING=true and a customer is set.
const db = require('../db');

const EVENTS = { enrich: 'litpay_enrich_calls', tokens: 'litpay_tokens' };

async function record(stripe, eventName, value, sessionId, metadata = {}) {
  const row = await db.meterEvents.create(
    process.env.STRIPE_METER_ID || 'local', eventName, value, sessionId, metadata
  );
  if (process.env.STRIPE_METERING === 'true' && process.env.STRIPE_CUSTOMER_ID) {
    try {
      await stripe.billing.meterEvents.create({
        event_name: eventName,
        identifier: row.id, // Stripe drops repeats of the same identifier
        payload: { stripe_customer_id: process.env.STRIPE_CUSTOMER_ID, value: String(value) }
      });
    } catch (err) {
      // Usage is already stored locally, and must not fail the user's request
      console.error('Stripe meter event failed:', err.message);
    }
  }
  return row;
}

/** Compare committed Stripe spend with paid invoices for one month ("YYYY-MM"). */
async function reconcile(month) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error('Month must look like 2026-01');
  const range = [`${month}-01`];
  const { rows: [row] } = await db.query(
    `SELECT
       (SELECT COALESCE(SUM(amount_cents), 0) FROM spend_ledger
         WHERE provider = 'stripe' AND status = 'committed'
           AND created_at >= $1::date AND created_at < $1::date + interval '1 month') AS ledger,
       (SELECT COALESCE(SUM(amount_cents), 0) FROM invoices
         WHERE status = 'paid'
           AND created_at >= $1::date AND created_at < $1::date + interval '1 month') AS invoiced`,
    range
  );
  const ledgerCents = Number(row.ledger);
  const invoicedCents = Number(row.invoiced);
  const differenceCents = ledgerCents - invoicedCents;
  return { month, ledgerCents, invoicedCents, differenceCents, balanced: Math.abs(differenceCents) <= 1 };
}

module.exports = { EVENTS, record, reconcile };
