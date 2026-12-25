# Testing

`npm test` runs three files against a real Postgres (`TEST_POSTGRES_URL`, which is wiped). `test/helper.js` starts local stand-ins for Claude, Stripe, Crossref, OpenAlex and Unpaywall, plus the mock seller.

| File | Covers |
|---|---|
| `test/policy.test.js` | The four limits, expiry, commit, release, and concurrent requests |
| `test/api.test.js` | Every route, the full session, webhooks, purchases, latency, deletion and admin routes |
| `test/lib.test.js` | Storage, exports, scoring, forecast, reconciliation and the secret scan |
| `test/load.js` | `npm run test:load` and `npm run test:soak`; not part of `npm test` |

Not covered: live Claude, real Stripe events, any blockchain payment, and automated browser tests.

These tests replaced `test-policy.js`, `test-concurrency.js`, `test-x402.js`, `test-api.sh` and `test-e2e.sh`. Those printed their results without checking them: on a fresh database every purchase was denied, and they still reported success.
