const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const { migrate, clear } = require('./helper');
const db = require('../db');
const policy = require('../policy');

let sessionId;
const spend = (amount, over = {}) => policy.canSpend(amount, { sessionId, provider: 'x402', ...over });
const seedLedger = (amount, provider = 'stripe', session = null) =>
  db.query(`INSERT INTO spend_ledger (session_id, provider, amount_cents, status) VALUES ($1, $2, $3, 'committed')`,
    [session, provider, amount]);
const total = async (sql) => Number((await db.query(sql)).rows[0].n);

before(migrate);
beforeEach(async () => {
  await clear(db);
  sessionId = (await db.sessions.create('policy-test')).id;
});
after(() => db.pool.end());

for (const amount of [0, -5, 1.5, NaN, undefined, null, '100']) {
  test(`rejects the amount ${String(amount)} (${typeof amount})`, async () => {
    const r = await spend(amount);
    assert.equal(r.allow, false);
    assert.match(r.reason, /whole number of cents/);
  });
}

test('rejects a missing session', async () => {
  assert.match((await spend(1, { sessionId: null })).reason, /Session ID required/);
});

test('rejects an unknown provider', async () => {
  assert.match((await spend(1, { provider: 'paypal' })).reason, /Provider must be/);
});

test('denies when the check itself fails', async () => {
  const r = await spend(1, { sessionId: '00000000-0000-0000-0000-000000000000' }); // breaks the foreign key
  assert.deepEqual([r.allow, r.reason], [false, 'Internal policy check error']);
});

test('allows exactly the per-call maximum', async () => {
  assert.equal((await spend(500)).allow, true);
});

test('denies one cent over the per-call maximum', async () => {
  const r = await spend(501);
  assert.equal(r.allow, false);
  assert.match(r.reason, /Per-call maximum/);
});

test('denies over the session cap and leaves no reservation behind', async () => {
  await seedLedger(1400, 'stripe', sessionId);
  const r = await spend(101);
  assert.match(r.reason, /Session cap/);
  assert.equal(r.remainingBudgetCents, 100);
  assert.equal(await db.reservations.getTotalReserved(), 0);
});

test('allows spending the session cap exactly', async () => {
  await seedLedger(1400, 'stripe', sessionId);
  assert.deepEqual([(await spend(100)).allow, (await spend(1)).allow], [true, false]);
});

test('denies over the daily budget', async () => {
  await seedLedger(4950);
  const r = await spend(51, { provider: 'stripe' });
  assert.match(r.reason, /Daily budget/);
  assert.equal(r.remainingBudgetCents, 50);
});

test('denies x402 over its daily ceiling while Stripe can still spend', async () => {
  await seedLedger(2990, 'x402');
  assert.match((await spend(11)).reason, /x402 daily ceiling/);
  assert.equal((await spend(11, { provider: 'stripe' })).allow, true);
});

test('the four rules give four different reasons', async () => {
  const reasons = [(await spend(501)).reason];
  await seedLedger(1500, 'stripe', sessionId);
  reasons.push((await spend(1)).reason);
  await clear(db);
  sessionId = (await db.sessions.create('x')).id;
  await seedLedger(3000, 'x402');
  reasons.push((await spend(1)).reason);
  await seedLedger(2000);
  reasons.push((await spend(1)).reason);
  assert.equal(new Set(reasons).size, 4);
});

test("yesterday's spend does not count today", async () => {
  await db.query(`INSERT INTO spend_ledger (provider, amount_cents, status, created_at)
                  VALUES ('stripe', 5000, 'committed', now() - interval '25 hours')`);
  assert.equal((await spend(100)).allow, true);
});

test('failed ledger entries do not count', async () => {
  await db.ledger.create(sessionId, 'x402', 1500, 'failed');
  assert.equal((await spend(100)).allow, true);
});

test('remaining budget is the tightest limit', async () => {
  assert.equal((await spend(100)).remainingBudgetCents, 1400);
  await seedLedger(2850, 'x402');
  assert.equal((await spend(10)).remainingBudgetCents, 40);
});

test('an open reservation holds budget', async () => {
  for (let i = 0; i < 3; i++) assert.equal((await spend(500)).allow, true);
  assert.equal((await spend(1)).allow, false);
});

test('commit moves the reservation into the ledger and session total', async () => {
  const { reservationId } = await spend(120);
  await policy.commitReservation(reservationId, sessionId, { doi: 'd' });
  assert.equal(await db.ledger.getSessionTotal(sessionId), 120);
  assert.equal((await db.sessions.getById(sessionId)).total_cost_cents, 120);
  assert.equal(await db.reservations.getTotalReserved(), 0);
});

test('a reservation can be committed only once, even concurrently', async () => {
  const { reservationId } = await spend(100);
  const results = await Promise.allSettled(
    Array.from({ length: 5 }, () => policy.commitReservation(reservationId, sessionId)));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(await db.ledger.getSessionTotal(sessionId), 100);
});

test("another session cannot commit or release someone else's reservation", async () => {
  const other = (await db.sessions.create('other')).id;
  const { reservationId } = await spend(100);
  await assert.rejects(policy.commitReservation(reservationId, other));
  await policy.releaseReservation(reservationId, other);
  assert.equal(await db.reservations.getTotalReserved(sessionId), 100);
});

test('a failed commit rolls everything back', async () => {
  const { reservationId } = await spend(100);
  const circular = {}; circular.self = circular;
  await assert.rejects(policy.commitReservation(reservationId, sessionId, circular));
  assert.equal(await db.reservations.getTotalReserved(sessionId), 100);
  assert.equal(await db.ledger.getSessionTotal(sessionId), 0);
});

test('release frees the budget and logs a failed entry', async () => {
  const { reservationId } = await spend(500);
  await policy.releaseReservation(reservationId, sessionId, { error: 'declined' });
  assert.equal(await db.reservations.getTotalReserved(), 0);
  const [entry] = await db.ledger.listBySession(sessionId);
  assert.deepEqual([entry.status, entry.metadata.error], ['failed', 'declined']);
});

test('releasing twice, or after commit, does nothing', async () => {
  const { reservationId } = await spend(100);
  await policy.commitReservation(reservationId, sessionId);
  await policy.releaseReservation(reservationId, sessionId);
  await policy.releaseReservation(reservationId, sessionId);
  assert.equal((await db.ledger.listBySession(sessionId)).length, 1);
});

test('reservations expire 15 minutes (±1) after they are made', async () => {
  const { reservationId } = await spend(100);
  const minutes = await total(`SELECT EXTRACT(EPOCH FROM expires_at - created_at) / 60 AS n
                               FROM policy_reservations WHERE id = '${reservationId}'`);
  assert.ok(minutes >= 14 && minutes <= 16, `${minutes} minutes`);
});

test('16 minutes later the reservation holds nothing, cannot commit, and is removed', async () => {
  const { reservationId } = await spend(500);
  await db.query(`UPDATE policy_reservations SET expires_at = expires_at - interval '16 minutes'`);
  assert.equal(await db.reservations.getTotalReserved(), 0);
  await assert.rejects(policy.commitReservation(reservationId, sessionId), /expired/);
  assert.equal(await policy.cleanupExpiredReservations(), 1);
  assert.equal(await policy.cleanupExpiredReservations(), 0);
  assert.equal(await total('SELECT COUNT(*) AS n FROM policy_reservations'), 0);
});

test('money spent without a live reservation still counts', async () => {
  await policy.recordUnreservedSpend(sessionId, 'x402', 1500, { txHash: '0x1' });
  assert.match((await spend(1)).reason, /Session cap/);
});

test('10 concurrent 500¢ requests against a 1500¢ cap approve exactly 3', async () => {
  const results = await Promise.all(Array.from({ length: 10 }, () => spend(500)));
  assert.equal(results.filter((r) => r.allow).length, 3);
  assert.ok(results.filter((r) => !r.allow).every((r) => /Session cap/.test(r.reason)));
});

test('checks racing commits never overspend', async () => {
  const run = async () => {
    const r = await spend(100);
    if (r.allow) await policy.commitReservation(r.reservationId, sessionId);
  };
  await Promise.all(Array.from({ length: 40 }, run));
  assert.equal(await db.ledger.getSessionTotal(sessionId), 1500);
});

test('budget status reports every limit', async () => {
  await spend(100);
  await seedLedger(50, 'stripe', sessionId);
  const s = await policy.getBudgetStatus(sessionId);
  assert.deepEqual([s.daily.spent, s.session.spent, s.x402Daily.spent, s.perCallMax], [150, 150, 100, 500]);
});

test('database failures surface in status and are contained in cleanup', async (t) => {
  await assert.rejects(policy.getBudgetStatus('not-a-uuid'));
  t.mock.method(db.reservations, 'cleanupExpired', async () => { throw new Error('down'); });
  assert.equal(await policy.cleanupExpiredReservations(), 0);
});
