const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { migrate, clear, listen, p95 } = require('./helper');
const express = require('express');
const db = require('../db');
const storage = require('../lib/storage');
const { toHtml, toPdf } = require('../lib/exporter');
const { SECTIONS, validateReport, extractDois } = require('../lib/synthesis');
const { forecastCost, backtest, toCsv } = require('../lib/analytics');
const metering = require('../lib/metering');
const { checkDois } = require('../scripts/check-dois');
const { calculateScore, estimateCost } = require('../discovery');
const { scan } = require('../scripts/check-secrets');

before(async () => { migrate(); await clear(db); });
after(() => db.pool.end());

test('storage creates both prefixes and refuses keys outside its folder', async () => {
  storage.init();
  assert.deepEqual(fs.readdirSync(storage.root()).sort(), ['outputs', 'uploads']);
  await assert.rejects(storage.put('../escape.txt', 'x'), /Invalid object key/);
});

test('storage round-trips, lists and removes a session', async () => {
  await storage.put('uploads/s1/a.md', 'hello');
  await storage.put('outputs/s1/report.md', 'report');
  await storage.put('uploads/s2/b.md', 'other');
  assert.equal((await storage.get('uploads/s1/a.md')).toString(), 'hello');
  assert.equal(await storage.removeSession('s1'), 2);
  assert.deepEqual((await storage.list()).map((o) => o.key), ['uploads/s2/b.md']);
  await storage.remove('uploads/s2/b.md');
  assert.deepEqual(await storage.list('uploads/none'), []);
});

test('storage writes at least 15 MB/s', async () => {
  const body = Buffer.alloc(20 * 1024 * 1024, 1);
  const start = performance.now();
  for (let i = 0; i < 5; i++) await storage.put(`uploads/speed/${i}`, body);
  const rate = 100 / ((performance.now() - start) / 1000);
  await storage.removeSession('speed');
  assert.ok(rate >= 15, `${rate.toFixed(0)} MB/s`);
});

test('retention selects objects 90 days old or more, and nothing newer', async () => {
  const day = 86400000;
  const now = Date.now();
  for (const age of [0, 89, 90, 91, 400]) {
    await storage.put(`uploads/r/${age}`, 'x');
    const at = new Date(now - age * day);
    fs.utimesSync(path.join(storage.root(), `uploads/r/${age}`), at, at);
  }
  const keys = (await storage.findExpired(90, now)).map((o) => o.key).sort();
  assert.deepEqual(keys, ['uploads/r/400', 'uploads/r/90', 'uploads/r/91']);
  await storage.removeSession('r');
});

test('HTML export escapes markup and only links http(s)', () => {
  const html = toHtml('# T\n\n<script>x</script> **b** *i* `c`\n\n- one\n- [a](https://x.org/1)\n\n1. first\n\n[bad](javascript:x)');
  assert.ok(!html.includes('<script>'));
  assert.ok(!html.includes('href="javascript'));
  assert.match(html, /<ul>\n<li>one<\/li>\n<li><a href="https:\/\/x\.org\/1">a<\/a><\/li>\n<\/ul>\n<ol>/);
  assert.match(html, /<strong>b<\/strong> <em>i<\/em> <code>c<\/code>/);
});

test('PDF export has a valid cross-reference table and paginates', () => {
  const pdf = toPdf(`# Title\n\n${'word '.repeat(4000)}\n\n- (item) é “q” 漢\n\n${'x'.repeat(300)}`).toString('latin1');
  const xref = Number(pdf.match(/startxref\n(\d+)/)[1]);
  assert.equal(pdf.slice(xref, xref + 4), 'xref');
  const offsets = [...pdf.slice(xref).matchAll(/^(\d{10}) 00000 n/gm)].map((m) => Number(m[1]));
  offsets.forEach((at, i) => assert.ok(pdf.startsWith(`${i + 1} 0 obj`, at)));
  for (const [, length, body] of pdf.matchAll(/<< \/Length (\d+) >>\nstream\n([\s\S]*?)\nendstream/g)) {
    assert.equal(body.length, Number(length));
  }
  assert.ok(Number(pdf.match(/\/Count (\d+)/)[1]) > 1);
});

test('report validation catches wrong structure and unpurchased DOIs', () => {
  const good = SECTIONS.map((s) => `## ${s}\n\ntext 10.1234/a.`).join('\n\n');
  assert.deepEqual(validateReport(good, ['10.1234/A']).unknownDois, []);
  assert.equal(validateReport(good).structureOk, true);
  assert.equal(validateReport(good.replace('## Gaps', '## Gap')).structureOk, false);
  assert.deepEqual(validateReport(good, []).unknownDois, ['10.1234/a']);
  assert.deepEqual(extractDois('see (10.1/x) and [t](https://doi.org/10.5555/abc.d).'), ['10.5555/abc.d']);
});

test('DOI check reports the share that resolves', async () => {
  const { server, url } = await listen(express().get(/.*/, (req, res) =>
    res.status(req.path.endsWith('missing') ? 404 : 200).end()));
  const result = await checkDois(['10.1234/ok', '10.1234/missing'], url);
  server.close();
  assert.equal(result.resolvedPercent, 50);
  assert.deepEqual(result.failed, ['10.1234/missing']);
});

test('forecast weighs recent costs more, and backtest measures its error', () => {
  assert.equal(forecastCost([]), 0);
  assert.ok(Math.abs(forecastCost([2, 2, 2]) - 10) < 1e-9);
  assert.ok(forecastCost([1, 1, 5]) > forecastCost([5, 1, 1]));
  assert.ok(backtest(Array(20).fill(3)) < 1e-9);
  assert.equal(backtest([1, 2]), null);
});

test('CSV quotes fields and defuses formulas', () => {
  const csv = toCsv([{ id: '=1+1', session_id: 'a,b', provider: 'x', amount_cents: 1, status: null, created_at: new Date(0), metadata: { a: '"' } }]);
  assert.match(csv.split('\n')[1], /^'=1\+1,"a,b",x,1,,1970-01-01T00:00:00\.000Z,"\{""a"":""\\""""\}"$/);
});

test('scoring follows the documented weights', () => {
  const now = new Date().getFullYear();
  assert.equal(calculateScore({ title: 'a b', abstract: 'a b', citations: 999, is_oa: true, year: now }, 'a b'), 1);
  assert.equal(calculateScore({ title: 'zzz', year: now }, 'a'), 0.15);
  assert.equal(estimateCost([{ is_oa: true }, { is_oa: false }], 3).estimatedCostCents, 3);
});

test('reconciliation balances matching months and reports a gap', async () => {
  const month = '2026-02';
  await db.query(`INSERT INTO spend_ledger (provider, amount_cents, status, created_at) VALUES
    ('stripe', 700, 'committed', '2026-02-01'), ('stripe', 300, 'committed', '2026-02-28 23:59:59'),
    ('stripe', 999, 'failed', '2026-02-10'), ('x402', 5, 'committed', '2026-02-10'),
    ('stripe', 50, 'committed', '2026-03-01')`);
  await db.query(`INSERT INTO invoices (stripe_invoice_id, customer_id, amount_cents, status, created_at)
                  VALUES ('in_1', 'c', 1000, 'paid', '2026-02-20')`);
  assert.deepEqual(await metering.reconcile(month),
    { month, ledgerCents: 1000, invoicedCents: 1000, differenceCents: 0, balanced: true });
  assert.equal((await metering.reconcile('2026-03')).balanced, false);
  await assert.rejects(metering.reconcile('March'), /look like/);
  await clear(db);
});

test('metering sends to Stripe only when enabled, and survives Stripe errors', async (t) => {
  const sent = [];
  const stripe = { billing: { meterEvents: { create: async (e) => { sent.push(e); throw new Error('down'); } } } };
  t.mock.method(console, 'error', () => {});
  await metering.record(stripe, metering.EVENTS.enrich, 1, null);
  assert.equal(sent.length, 0);
  Object.assign(process.env, { STRIPE_METERING: 'true', STRIPE_CUSTOMER_ID: 'c1' });
  const row = await metering.record(stripe, metering.EVENTS.enrich, 2, null);
  Object.assign(process.env, { STRIPE_METERING: 'false', STRIPE_CUSTOMER_ID: '' });
  assert.deepEqual(sent[0], { event_name: 'litpay_enrich_calls', identifier: row.id, payload: { stripe_customer_id: 'c1', value: '2' } });
});

test('secret scan finds planted keys and ignores placeholders', () => {
  const planted = ['sk', 'live', 'a1B2'.repeat(7)].join('_'); // assembled so this file stays clean
  assert.equal(scan(`KEY=${planted}`).length, 1);
  assert.equal(scan('KEY=<YOUR_STRIPE_SECRET_KEY>\nsk_live_...').length, 0);
  assert.ok(p95([1, 2, 3]) === 3);
});
