const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { startStack, clear, listen, p95, migrate } = require('./helper');
const express = require('express');
const stripe = require('stripe')('dummy');
const { schemaDrift } = require('../scripts/test-schema');
const { SECTIONS } = require('../lib/synthesis');
const buyer = require('../x402-buyer');

let s;
before(async () => { s = await startStack(); });
beforeEach(async () => { await clear(s.db); s.claude.requests = []; s.claude.reply = null; });
after(() => s.close());

const count = async (table) => Number((await s.db.query(`SELECT COUNT(*) AS n FROM ${table}`)).rows[0].n);
const admin = { authorization: 'Bearer admin-for-tests' };

function webhook(event, secret = process.env.STRIPE_WEBHOOK_SECRET) {
  const payload = JSON.stringify(event);
  return fetch(`${s.url}/webhooks/stripe`, {
    method: 'POST', body: payload,
    headers: { 'content-type': 'application/json', 'stripe-signature': stripe.webhooks.generateTestHeaderString({ payload, secret }) }
  });
}
const charge = (id, sessionId, amount = 100) =>
  ({ id, object: 'event', type: 'charge.succeeded', data: { object: { id: `ch_${id}`, amount, metadata: { sessionId } } } });

async function upload(id, name, content) {
  const form = new FormData();
  form.append('file', new Blob([content]), name); // file first: the session id must still be found
  if (id) form.append('sessionId', id);
  const res = await fetch(`${s.url}/api/upload`, { method: 'POST', body: form });
  return { status: res.status, json: await res.json() };
}

// --- schema and basics

test('migrating again leaves no schema drift, and drift is detected', async () => {
  migrate();
  const { checked, differences } = await schemaDrift(process.env.POSTGRES_URL);
  assert.deepEqual(differences, []);
  assert.ok(checked > 50);
  await s.db.query('ALTER TABLE sessions ADD COLUMN stray int');
  const drifted = await schemaDrift(process.env.POSTGRES_URL);
  await s.db.query('ALTER TABLE sessions DROP COLUMN stray');
  assert.deepEqual(drifted.differences, ['unexpected: column sessions.stray']);
});

test('health checks answer 200', async () => {
  assert.equal((await s.call('GET', '/')).status, 200);
  assert.equal((await s.call('GET', '/health')).json.database, 'connected');
});

test('sessions: create, read, and 404 for unknown or malformed ids', async () => {
  const id = await s.newSession();
  const { json } = await s.call('GET', `/api/session/${id}`);
  assert.deepEqual([json.id, json.status, json.totalCostCents, json.budget.session.remaining], [id, 'active', 0, 1500]);
  assert.equal((await s.call('GET', '/api/session/nope')).status, 404);
  assert.equal((await s.call('GET', '/api/session/00000000-0000-0000-0000-000000000000')).status, 404);
});

test('policy routes validate input and report the budget', async () => {
  const id = await s.newSession();
  const check = (body) => s.call('POST', '/api/policy/can-spend', body);
  assert.equal((await check({ amountCents: 100 })).status, 400);
  assert.equal((await check({ amountCents: 100, sessionId: 'x', provider: 'x402' })).status, 404);
  assert.equal((await check({ amountCents: 100, sessionId: id, provider: 'x402' })).json.allow, true);
  assert.equal((await s.call('GET', '/api/policy/budget')).json.dailySpentCents, 100);
});

// --- the full workflow

test('full session: upload, search, enrich, synthesize, export, within 2 minutes', async () => {
  const started = performance.now();
  const id = await s.newSession();

  const up = await upload(id, 'topic.md', '# Transformers');
  assert.equal(up.json.extractedQuery, 'transformer attention');
  assert.match(up.json.s3Key, new RegExp(`^uploads/${id}/`));

  const search = await s.call('POST', `/api/session/${id}/search`, { query: up.json.extractedQuery });
  assert.deepEqual(search.json.articles.map((a) => a.doi).sort(), ['10.1234/test', '10.5678/demo']); // off-topic paper filtered
  const firstResults = performance.now() - started;
  assert.ok(firstResults < 8000);

  const enrich = await s.call('POST', `/api/session/${id}/enrich`, { dois: ['10.1234/test', '10.5678/demo'] });
  assert.deepEqual([enrich.json.successCount, enrich.json.totalCost], [2, 2]);

  // "Why we paid": every paid item carries a hash and a cost
  const ledger = (await s.call('GET', `/api/session/${id}/ledger`)).json;
  assert.equal(ledger.length, 2);
  for (const e of ledger) {
    assert.match(e.metadata.txHash, /^0x[0-9a-f]{64}$/);
    assert.deepEqual([e.amountCents, e.metadata.simulated], [1, true]);
  }

  const report = (await s.call('POST', `/api/session/${id}/synthesize`, {})).json;
  assert.deepEqual([...report.markdown.matchAll(/^## (.+)$/gm)].map((m) => m[1]), SECTIONS);
  assert.deepEqual([report.metadata.structureOk, report.metadata.unknownDois], [true, []]);
  assert.match(report.markdown, /Bought 10\.1234\/test for \$0\.01.*simulated/);

  // The model was given the purchased content, on a current model, with no retired parameters
  const request = s.claude.requests.at(-1);
  assert.equal(request.model, 'claude-haiku-5-5');
  assert.ok(!('temperature' in request));
  assert.match(request.messages[0].content, /AI models require large datasets/);

  for (const [format, type] of [['md', 'text/markdown'], ['html', 'text/html'], ['pdf', 'application/pdf']]) {
    const t = performance.now();
    const res = await s.call('GET', `/api/session/${id}/export?format=${format}`);
    assert.ok(performance.now() - t < 2000);
    assert.equal(res.status, 200);
    assert.ok(res.headers.get('content-type').startsWith(type));
  }
  assert.ok(fs.existsSync(path.join(process.env.OBJECT_STORE_DIR, `outputs/${id}/report.pdf`)));

  assert.equal((await s.call('GET', `/api/session/${id}`)).json.status, 'completed');
  const events = (await s.db.meterEvents.listBySession(id)).map((e) => e.event_name).sort();
  assert.deepEqual(events, ['litpay_enrich_calls', 'litpay_enrich_calls', 'litpay_tokens']);
  assert.ok(performance.now() - started < 120000);
});

test('three runs give the same section headers', async () => {
  const id = await s.newSession();
  const headers = new Set();
  for (let i = 0; i < 3; i++) {
    const { json } = await s.call('POST', `/api/session/${id}/synthesize`, {});
    headers.add([...json.markdown.matchAll(/^#+ .+$/gm)].join('|'));
  }
  assert.equal(headers.size, 1);
});

test('synthesis fails cleanly when Claude is cut off or refuses', async (t) => {
  t.mock.method(console, 'error', () => {});
  const id = await s.newSession();
  for (const stop_reason of ['max_tokens', 'refusal']) {
    s.claude.reply = { stop_reason };
    const res = await s.call('POST', `/api/session/${id}/synthesize`, {});
    assert.deepEqual([res.status, res.json.message], [500, `Claude stopped early: ${stop_reason}`]);
  }
  assert.equal((await s.call('GET', `/api/session/${id}/export?format=md`)).status, 404);
  assert.equal((await s.call('GET', `/api/session/${id}/export?format=exe`)).status, 400);
});

test('uploads: PDFs go to Claude as documents; bad files and sessions are refused', async (t) => {
  t.mock.method(console, 'error', () => {});
  const id = await s.newSession();
  assert.equal((await upload(id, 'a.pdf', '%PDF-1.4')).status, 200);
  assert.equal(s.claude.requests[0].messages[0].content[0].source.media_type, 'application/pdf');
  assert.equal((await upload(id, 'a.exe', 'x')).status, 400);
  assert.equal((await upload(null, 'a.md', 'x')).status, 400);
  assert.equal((await upload(id, 'big.md', Buffer.alloc(20 * 1024 * 1024 + 1))).status, 413);
  assert.equal((await upload(id, 'max.md', Buffer.alloc(20 * 1024 * 1024, 'a'))).status, 200);
  s.claude.reply = { stop_reason: 'refusal' };
  const failed = await upload(id, 'b.md', 'x');
  assert.equal(failed.json.extractedQuery, null);
  assert.ok(failed.json.extractionError);
});

test('events stream snapshots at 1 Hz or better, plus workflow progress', async () => {
  const id = await s.newSession();
  const res = await fetch(`${s.url}/api/session/${id}/events`);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const decoder = new TextDecoder();
  let text = '';
  const reading = (async () => { for await (const chunk of res.body) text += decoder.decode(chunk, { stream: true }); })().catch(() => {});
  await s.call('POST', `/api/session/${id}/enrich`, { dois: ['10.1234/test'] });
  await new Promise((r) => setTimeout(r, 2100));
  const snapshots = text.match(/^event: session$/gm).length;
  assert.ok(snapshots >= 4, `${snapshots} snapshots in 2 s`);
  assert.match(text, /event: progress\ndata: .*Enriched 10\.1234\/test/);
  await res.body.cancel().catch(() => {});
  void reading;
});

// --- x402

test('12 purchases succeed, each with its own hash', async () => {
  const id = await s.newSession();
  const { json } = await s.call('POST', `/api/session/${id}/enrich`, { dois: Array.from({ length: 12 }, (_, i) => `10.1234/p${i}`) });
  assert.equal(json.successCount, 12);
  assert.equal(new Set(json.results.map((r) => r.txHash)).size, 12);
  assert.equal(await s.db.reservations.getTotalReserved(), 0);
});

test('a declined payment releases its reservation within 5 seconds', async () => {
  const id = await s.newSession();
  const t = performance.now();
  const r = await buyer.executePaymentFlow(process.env.X402_SELLER_URL, id, { doi: '10.1234/test' },
    { pay: async () => { throw new Error('declined'); } });
  assert.deepEqual([r.success, r.cost, r.error], [false, 0, 'declined']);
  assert.equal(await count('policy_reservations'), 0);
  assert.ok(performance.now() - t < 5000);
});

test('budget exhaustion: the first n purchases go through and n+1 is denied with the reason', async () => {
  const id = await s.newSession();
  await s.db.ledger.create(id, 'stripe', 1497, 'committed');
  const { json } = await s.call('POST', `/api/session/${id}/enrich`, { dois: ['10.1/a', '10.1/b', '10.1/c', '10.1/d'] });
  assert.deepEqual(json.results.map((r) => r.success), [true, true, true, false]);
  assert.match(json.results[3].error, /Session cap of 1500¢ exceeded/);
});

test('money spent counts when the seller fails after payment, or the reservation expires', async () => {
  const seller = express().get('/', (req, res) => req.headers['x-payment']
    ? res.status(req.query.fail ? 500 : 200).json({ error: 'boom' })
    : res.status(402).json({ price: 0.05, payTo: '0xabc' }));
  const { server, url } = await listen(seller);
  const id = await s.newSession();
  const lost = await buyer.executePaymentFlow(url, id, { doi: 'x', fail: 1 });
  assert.deepEqual([lost.success, lost.cost], [false, 5]);

  const pay = async () => {
    await s.db.query(`UPDATE policy_reservations SET expires_at = now() - interval '1 second' WHERE NOT committed`);
    return '0xlate';
  };
  assert.equal((await buyer.executePaymentFlow(url, id, { doi: 'y' }, { pay })).success, true);
  assert.equal(await s.db.ledger.getSessionTotal(id), 10);
  server.close();
});

test('prices are checked: too high, malformed, or free', async () => {
  let reply = { price: 5.01, payTo: '0xabc' };
  let status = 402;
  const { server, url } = await listen(express().get('/', (req, res) => res.status(status).json(reply)));
  const id = await s.newSession();
  const buy = () => buyer.executePaymentFlow(url, id);
  assert.match((await buy()).error, /Per-call maximum/);
  for (reply of [{ price: 'x', payTo: 'a' }, { price: 1 }, { price: -1, payTo: 'a' }]) {
    assert.match((await buy()).error, /Invalid 402/);
  }
  status = 200;
  assert.deepEqual([(await buy()).success, (await buy()).cost], [true, 0]);
  server.close();
  assert.equal((await buy()).success, false); // unreachable
  assert.equal(await count('spend_ledger'), 0);
});

test('the mock seller refuses underpayment, reuse and malformed proof', async () => {
  const get = (headers, q = '?doi=10.1234/test') => fetch(process.env.X402_SELLER_URL + q, { headers });
  assert.equal((await get({}, '')).status, 400);
  assert.equal((await get({ 'x-payment': '0xaaaaaaaaaa', 'x-payment-amount': '0.009' })).status, 402);
  assert.equal((await get({ 'x-payment': 'nope' })).status, 400);
  const ok = await get({ 'x-payment': '0xaaaaaaaaaa', 'x-payment-amount': '0.01' });
  assert.equal(ok.status, 200);
  assert.equal(JSON.parse(Buffer.from(ok.headers.get('x-payment-response'), 'base64')).amountCents, 1);
  assert.equal((await get({ 'x-payment': '0xaaaaaaaaaa' })).status, 409);
});

test('the CDP payer refuses mainnet unless explicitly allowed', async () => {
  process.env.CDP_NETWORK = 'base-mainnet';
  await assert.rejects(buyer.payers.cdp({ price: 0.01, payTo: '0x' }), /Refusing to pay on base-mainnet/);
  process.env.CDP_NETWORK = 'base-sepolia';
});

// --- Stripe

test('webhooks with a bad signature are refused', async (t) => {
  t.mock.method(console, 'error', () => {});
  const id = await s.newSession();
  assert.equal((await webhook(charge('evt_x', id), 'wrong')).status, 400);
  assert.equal(await count('spend_ledger'), 0);
});

test('ten events sent five times each, concurrently, write ten ledger rows', async () => {
  const id = await s.newSession();
  const all = Array.from({ length: 50 }, (_, i) => webhook(charge(`evt_${i % 10}`, id)));
  const replies = await Promise.all((await Promise.all(all)).map((r) => r.json()));
  assert.equal(replies.filter((r) => r.status === 'duplicate').length, 40);
  assert.equal(await count('spend_ledger'), 10);
  assert.equal(await count('meter_events'), 10);
  assert.equal((await s.db.sessions.getById(id)).total_cost_cents, 1000);
});

test('invoice, payment link, unknown types and orphan charges are acknowledged', async () => {
  const invoice = { id: 'evt_i', type: 'invoice.paid', data: { object: { id: 'in_9', customer: null, amount_paid: 250 } } };
  assert.equal((await webhook(invoice)).status, 200);
  assert.equal((await s.db.invoices.getByStripeId('in_9')).amount_cents, 250);
  assert.equal((await webhook({ id: 'evt_p', type: 'payment_link.created', data: { object: { id: 'pl' } } })).status, 200);
  assert.equal((await webhook({ id: 'evt_u', type: 'other', data: { object: {} } })).status, 200);
  assert.equal((await webhook(charge('evt_o', 'not-a-session'))).status, 200);
  assert.equal(await count('spend_ledger'), 0);
});

test('a failure leaves the event unclaimed, so the retry works', async (t) => {
  t.mock.method(console, 'error', () => {});
  const id = await s.newSession();
  assert.equal((await webhook(charge('evt_f', id, 1e12))).status, 500); // overflows the column
  assert.equal(await count('webhook_events'), 0);
  assert.equal((await webhook(charge('evt_f', id, 100))).status, 200);
});

test('chaos: with 10% of deliveries dropped, retries bring in every event', async () => {
  const id = await s.newSession();
  let queue = Array.from({ length: 50 }, (_, i) => charge(`evt_c${i}`, id, 1));
  let sent = 0;
  let rounds = 0;
  while (queue.length) {
    const retry = [];
    for (const event of queue) {
      if (++sent % 10 === 0) retry.push(event); // dropped before it reached us
      else if ((await webhook(event)).status !== 200) retry.push(event);
    }
    queue = retry;
    rounds++;
  }
  assert.ok(rounds > 1);
  assert.equal(await s.db.ledger.getSessionTotal(id), 50);
});

// --- latency, delete, admin

test('p95 latency, warm, with stubbed upstreams', async (t) => {
  const measure = async (name, limit, n, fn) => {
    await fn(0);
    const samples = [];
    for (let i = 1; i <= n; i++) {
      const at = performance.now();
      assert.ok((await fn(i)).status < 300);
      samples.push(performance.now() - at);
    }
    t.diagnostic(`${name}: p95 ${p95(samples).toFixed(1)} ms (limit ${limit})`);
    assert.ok(p95(samples) <= limit);
  };
  const id = await s.newSession();
  await measure('search', 1200, 30, () => s.call('POST', `/api/session/${id}/search`, { query: 'transformer attention' }));
  await measure('enrich', 800, 30, (i) => s.call('POST', `/api/session/${id}/enrich`, { dois: [`10.1234/l${i}`] }));
  await measure('synthesize', 15000, 10, () => s.call('POST', `/api/session/${id}/synthesize`, {}));
  await measure('webhook', 400, 50, (i) => webhook(charge(`evt_l${i}`, id, 1)));
});

test('delete removes files, artifacts and the user id, and keeps the ledger', async () => {
  const id = await s.newSession();
  await upload(id, 'a.md', 'x');
  await s.call('POST', `/api/session/${id}/enrich`, { dois: ['10.1234/test'] });
  const t = performance.now();
  const { json } = await s.call('DELETE', `/api/session/${id}`);
  assert.ok(performance.now() - t < 30000);
  assert.deepEqual([json.filesDeleted, json.artifactsDeleted], [1, 2]);
  assert.deepEqual((await s.call('GET', `/api/session/${id}/artifacts`)).json.artifacts, []);
  assert.equal(fs.existsSync(path.join(process.env.OBJECT_STORE_DIR, `uploads/${id}`)), false);
  assert.equal((await s.db.sessions.getById(id)).user_id, null);
  assert.equal((await s.db.ledger.listBySession(id)).length, 1);
});

test('admin routes need the token, and do not exist without one', async () => {
  for (const url of ['/api/admin/costs', '/api/admin/forecast', '/api/admin/audit']) {
    assert.equal((await s.call('GET', url)).status, 401);
    assert.equal((await s.call('GET', url, null, { authorization: 'Bearer wrong' })).status, 401);
    const token = process.env.ADMIN_TOKEN;
    process.env.ADMIN_TOKEN = '';
    assert.equal((await s.call('GET', url, null, { authorization: 'Bearer ' })).status, 404);
    process.env.ADMIN_TOKEN = token;
  }
});

test('dashboard, forecast and audit export cover all spend', async () => {
  const id = await s.newSession();
  for (let i = 0; i < 12; i++) await s.db.ledger.create(id, 'x402', 2, 'committed');
  await s.db.ledger.create(id, 'x402', 2, 'failed');
  await require('../lib/analytics').refreshDashboard();
  const t = performance.now();
  const costs = (await s.call('GET', '/api/admin/costs', null, admin)).json;
  assert.ok(performance.now() - t < 1000);
  assert.deepEqual(costs.byProvider, [{ provider: 'x402', spendCount: 12, totalCents: 24 }]);
  assert.equal(costs.bySession[0].sessionId, id);
  assert.equal((await s.call('GET', '/api/admin/forecast', null, admin)).json.forecastCents.toFixed(6), '10.000000');
  assert.equal((await s.call('GET', '/api/admin/audit', null, admin)).json.count, 13);
  assert.equal((await s.call('GET', '/api/admin/audit?format=csv', null, admin)).text.trim().split('\n').length, 14);
});
