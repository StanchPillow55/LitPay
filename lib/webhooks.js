const db = require('../db');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Apply a verified Stripe event exactly once. Claiming the event id and its
 * effects share one transaction, so a duplicate changes nothing and a failure
 * leaves the event unclaimed for Stripe's retry.
 * @returns {Promise<'processed'|'duplicate'>}
 */
async function processEvent(event) {
  return db.transaction(async (client, repos) => {
    const claimed = await repos.webhookEvents.markProcessed(event.id, event.type, {});
    if (!claimed) return 'duplicate';

    const object = event.data.object;
    if (event.type === 'invoice.paid') {
      await repos.invoices.upsert(
        object.id, object.customer || 'unknown', object.amount_paid, 'paid', { stripeData: object }
      );
    } else if (event.type === 'charge.succeeded') {
      const sessionId = object.metadata?.sessionId;
      // A charge for an unknown session can never succeed on retry, so acknowledge it
      if (UUID.test(sessionId || '') && await repos.sessions.getById(sessionId)) {
        await client.query('SELECT 1 FROM policy_lock WHERE id = 1 FOR UPDATE');
        await repos.ledger.create(sessionId, 'stripe', object.amount, 'committed',
          { chargeId: object.id, stripeData: object });
        await repos.sessions.updateCost(sessionId, object.amount);
        await repos.meterEvents.create(process.env.STRIPE_METER_ID || 'local', 'litpay_charge_cents',
          object.amount, sessionId, { stripeEventId: event.id });
      }
    }
    // payment_link.created and unhandled types are only recorded in webhook_events
    return 'processed';
  });
}

module.exports = { processEvent, UUID };
