#!/usr/bin/env node
// Compare the ledger with paid Stripe invoices:  npm run reconcile -- 2026-01
require('dotenv').config();
const db = require('../db');
const { reconcile } = require('../lib/metering');

reconcile(process.argv[2] || new Date().toISOString().slice(0, 7))
  .then((r) => { console.log(JSON.stringify(r, null, 2)); process.exitCode = r.balanced ? 0 : 1; })
  .catch((err) => { console.error(err.message); process.exitCode = 1; })
  .finally(() => db.pool.end());
