// Shared setup. Tests need a throwaway Postgres in TEST_POSTGRES_URL; every table
// is emptied. Claude, Stripe, the discovery APIs and the x402 seller are local.
if (!process.env.TEST_POSTGRES_URL) {
  throw new Error('Set TEST_POSTGRES_URL to an empty throwaway database (its tables are cleared)');
}
const fs = require('fs');
const os = require('os');
const path = require('path');

// Set everything before the app loads .env, so no real credential is ever used
Object.assign(process.env, {
  POSTGRES_URL: process.env.TEST_POSTGRES_URL,
  STRIPE_SECRET_KEY: 'dummy',
  STRIPE_WEBHOOK_SECRET: 'dummy-webhook-signing-value',
  STRIPE_METERING: 'false',
  ANTHROPIC_API_KEY: 'dummy',
  ANTHROPIC_MODEL: '',
  X402_PAYMENT_MODE: 'mock',
  CDP_API_KEY_ID: '', CDP_API_KEY_SECRET: '',
  CDP_NETWORK: 'base-sepolia', X402_ALLOW_MAINNET: '',
  ADMIN_TOKEN: 'admin-for-tests',
  OBJECT_STORE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'litpay-test-')),
  POLICY_DAILY_BUDGET_CENTS: '5000', POLICY_SESSION_CAP_CENTS: '1500',
  POLICY_PER_CALL_MAX_CENTS: '500', POLICY_PROVIDER_X402_DAILY_CEILING_CENTS: '3000',
  RESERVATION_TTL_MINUTES: '15'
});

const http = require('http');
const { execFileSync } = require('child_process');
const express = require('express');

const listen = (app) => new Promise((resolve) => {
  const server = http.createServer(app).listen(0, '127.0.0.1', () =>
    resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
});

const migrate = () => execFileSync(process.execPath, [path.join(__dirname, '../migrate.js')], { env: process.env });

const TABLES = 'sessions, policy_reservations, spend_ledger, artifacts, invoices, meter_events, webhook_events';
const clear = (db) => db.query(`TRUNCATE ${TABLES} CASCADE`);

/** Stand-in for api.anthropic.com. `state.requests` records what the app sent. */
function claudeStub() {
  const app = express().use(express.json({ limit: '40mb' }));
  const state = { requests: [], reply: null };
  const report = {
    background: 'Why it matters.', methods: 'Crossref and OpenAlex.',
    findings: '# Not a real heading\nAttention helps (10.1234/test).', gaps: 'Few trials.', next_steps: 'Replicate.'
  };
  app.post('/v1/messages', (req, res) => {
    state.requests.push(req.body);
    const text = req.body.output_config ? JSON.stringify(report) : 'transformer attention';
    res.json({
      id: 'msg_1', type: 'message', role: 'assistant', model: req.body.model, stop_reason: 'end_turn',
      content: [{ type: 'thinking', thinking: '', signature: 'x' }, { type: 'text', text }],
      usage: { input_tokens: 100, output_tokens: 50 },
      ...(state.reply || {})
    });
  });
  return { app, state };
}

/** Stand-in for Crossref, OpenAlex and Unpaywall. */
function discoveryStub() {
  const app = express();
  const year = new Date().getFullYear();
  app.get('/crossref', (req, res) => res.json({ message: { items: [
    { DOI: '10.1234/test', title: ['Transformer attention'], 'is-referenced-by-count': 900, published: { 'date-parts': [[year]] }, author: [{ family: 'Smith' }] },
    { DOI: '10.5678/demo', title: ['Transformer attention again'], 'is-referenced-by-count': 900, published: { 'date-parts': [[year]] } }
  ] } }));
  app.get('/openalex', (req, res) => res.json({ results: [
    { doi: 'https://doi.org/10.1234/test', title: 'Transformer attention', publication_year: year, cited_by_count: 900, open_access: { is_oa: true, oa_url: 'https://example.org/a.pdf' } },
    { doi: 'https://doi.org/10.9999/off-topic', title: 'Soil chemistry', publication_year: 1980, cited_by_count: 0 }
  ] }));
  app.get(/^\/unpaywall\/(.*)/, (req, res) => res.status(404).end());
  return app;
}

/** Start the app with every outside service replaced. */
async function startStack() {
  migrate();
  const claude = claudeStub();
  const { app: sellerApp } = require('../x402-seller-mock');
  const [claudeSrv, discoverySrv, sellerSrv] = await Promise.all([
    listen(claude.app), listen(discoveryStub()), listen(sellerApp)
  ]);
  Object.assign(process.env, {
    ANTHROPIC_BASE_URL: claudeSrv.url,
    CROSSREF_API_URL: `${discoverySrv.url}/crossref`,
    OPENALEX_API_URL: `${discoverySrv.url}/openalex`,
    UNPAYWALL_API_URL: `${discoverySrv.url}/unpaywall`,
    X402_SELLER_URL: `${sellerSrv.url}/enrich/claims`
  });
  const db = require('../db');
  await clear(db);
  require('../lib/storage').init();
  const { app } = require('../server');
  const api = await listen(app);

  const call = async (method, url, body, headers = {}) => {
    const res = await fetch(api.url + url, {
      method,
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body && JSON.stringify(body)
    });
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, headers: res.headers, text, json };
  };
  const newSession = async () => (await call('POST', '/api/session', { userId: 'u1' })).json.id;
  const close = async () => {
    for (const { server } of [api, claudeSrv, discoverySrv, sellerSrv]) {
      server.closeAllConnections();
      server.close();
    }
    await db.pool.end();
    fs.rmSync(process.env.OBJECT_STORE_DIR, { recursive: true, force: true });
  };
  return { url: api.url, call, newSession, close, db, claude: claude.state };
}

const p95 = (samples) => [...samples].sort((a, b) => a - b)[Math.ceil(samples.length * 0.95) - 1];

module.exports = { startStack, migrate, clear, listen, p95 };
