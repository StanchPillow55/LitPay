# LitPay metrics

Checked 2026-12-24 on a laptop, with Node 22 and Postgres 17.

The list has **58 core targets and 8 stretch targets**. Earlier versions said 56, which was a miscount.

| Result | Core | Stretch |
|---|---|---|
| Pass | 31 | 4 |
| Pass against stand-ins | 21 | 0 |
| Not verified | 6 | 4 |

- **Pass**: a test or command here shows it with the real code and a real Postgres.
- **Stand-in**: the real code passes, but the outside service (Claude, Stripe, the discovery APIs or the x402 seller) is a local imitation, and payments are simulated.
- **Not verified**: needs a live service, money or time that was not used. The reason is given.

Run the evidence with `npm run test:coverage`. It needs `TEST_POSTGRES_URL`; see the README.

## 1. Backend

| Target | Result | Evidence |
|---|---|---|
| **1.1** All 7 tables created | Pass | `npm run migrate`, `npm run test:schema` |
| Migration in 15 s or less | Pass | 0.2 s on an empty database |
| No schema drift on rerun | Pass | `npm run test:schema`: 101 objects, 0 differences |
| Seed 1 session and 5 papers in 5 s or less | Pass | `npm run seed`: 0.1 s |
| **1.2** At least 20 policy tests, all passing | Pass | 25 tests in `test/policy.test.js` |
| Reservations expire at 15 ± 1 min | Pass | `test/policy.test.js` |
| 10 concurrent 500¢ requests never pass the 1500¢ cap | Pass | exactly 3 approved |
| 4 rules give 4 different reasons | Pass | `test/policy.test.js` |
| **1.3** 6 endpoints | Pass | all six, plus those added since |
| Responses match their contract | Pass | `test/api.test.js` |
| p95: search 1200 ms, enrich 800 ms, synthesize 15 s | Stand-in | 16 ms, 11 ms and 15 ms. This is LitPay's own time; real services add theirs |
| **1.4** Signatures verified, no false accepts | Pass | signed locally with the Stripe SDK |
| The same event 5 times makes 1 ledger row | Pass | 10 events, 5 times each, at once |
| 3 event types handled | Pass | `test/api.test.js` |
| p95 webhook time 400 ms or less | Pass | 7 ms |
| **1.5** 402, pay, 200 round trip | Stand-in | simulated payment, mock seller |
| On-chain confirmation on Base Sepolia | Not verified | needs a funded test wallet. The code is there (`X402_PAYMENT_MODE=cdp`) and has never been run |
| Reservation committed on success, released on failure | Stand-in | `test/api.test.js` |
| Price over 500¢, or over budget, is refused | Stand-in | `test/api.test.js` |

## 2. Frontend

| Target | Result | Evidence |
|---|---|---|
| **2.1** 3 pages | Pass | `npm run build`, and used in a browser |
| PDF and Markdown up to 20 MB | Pass | exactly 20 MB is accepted, one byte more is refused |
| Live progress at 1 Hz or more, under 1% dropped in 10 min | Pass | `npm run test:soak`: 20 connections held for 10 min, none dropped, longest gap 0.6 s |
| **2.2** First results within 8 s | Stand-in | needs live Claude, Crossref, OpenAlex and Unpaywall for a real figure |
| Every paid item shows its hash and cost | Stand-in | simulated hashes, labelled "Simulated payment" |
| HTML, Markdown and PDF export in 2 s or less each | Pass | `test/api.test.js` |

## 3. Claude

| Target | Result | Evidence |
|---|---|---|
| Report of 1,200 to 2,000 tokens | Not verified | asked for in the prompt; no live run |
| All 7 sections in every report | Stand-in | five come from a JSON schema; References and Decision Log are built from the ledger |
| At least 90% of DOIs resolve | Not verified | `scripts/check-dois.js` measures it; no live report to check |
| Same headers in 3 runs | Stand-in | headers are fixed in code. The original target also asked for temperature 0.3, which current Claude models reject |

## 4. File storage

Files go in a local folder. S3 and MinIO are not supported: that needs a package this project does not use.

| Target | Result | Evidence |
|---|---|---|
| `uploads/{sessionId}/` and `outputs/{sessionId}/` | Pass | `test/lib.test.js` |
| 15 MB/s local, 3 MB/s over a network | Not verified | local writes pass in `test/lib.test.js`. There is no network storage to measure |
| Retention finds files 90 or more days old | Pass | `test/lib.test.js`, `npm run retention` |

## 5. Testing

| Target | Result | Evidence |
|---|---|---|
| **5.1** Policy and helpers: 85% of lines, 90% of branches | Pass | `npm run test:coverage` fails below that. Last run: 99% and 91% |
| No reservation left after 16 min | Pass | clock moved in the database |
| **5.2** 10 x402 purchases, nothing left reserved on error | Stand-in | 12 purchases |
| 10 webhooks replayed, no duplicate rows | Stand-in | locally signed events, not Stripe's |
| CDP signatures verified by the facilitator | Not verified | LitPay sends a transfer and passes on its hash. No facilitator is used |
| **5.3** Full session in 2 min or less | Stand-in | `test/api.test.js` |
| Purchase n+1 denied with the right reason, in the UI and API | Stand-in | API tested; the UI was checked by hand |
| Declined payment released within 5 s | Stand-in | `test/api.test.js` |
| **5.4** 10 requests a second for 60 s, 95% success, p95 900 ms | Stand-in | `npm run test:load`: 600 of 600, p95 25 ms |
| 10% of webhooks dropped, all recovered in 2 min | Stand-in | simulated retries |

## 6. Deliverables

| Target | Result | Evidence |
|---|---|---|
| `npm start` runs, health checks return 200 | Pass | `test/api.test.js` |
| `.env.example` complete, no secrets | Pass | `npm run validate:env` |
| `npm run migrate` runs without errors | Pass | |
| Seed: 1 session, 5 papers, 1 artifact in 5 s or less | Pass | makes 2 artifacts |
| Architecture diagram in the README | Pass | |
| Specs pack linked in the README | Pass | `npm run pack:specs` makes the zip; it is not committed |
| 7-minute demo, timed within 30 s | Not verified | the script is in `DEMO.md`; nobody has timed it |

## 7. Stripe metering

| Target | Result | Evidence |
|---|---|---|
| At least 1 meter event per session | Stand-in | stored locally. Sent to Stripe only if `STRIPE_METERING=true`, which was tested with a stub |
| Webhook to `meter_events` in 1 s or less, p95 | Stand-in | 7 ms; the row is written in the webhook's own transaction |
| Monthly ledger and invoices agree to $0.01 | Stand-in | `npm run reconcile`, tested on made-up rows |

## 8. x402 seller (mock)

| Target | Result | Evidence |
|---|---|---|
| 402, then 200 with valid JSON | Stand-in | `test/api.test.js` |
| Underpayment refused | Stand-in | checks the amount the buyer states, not the chain |
| Up for the whole test window | Stand-in | the 60 s load test had no failures |

## 9. Security

| Target | Result | Evidence |
|---|---|---|
| No secrets committed, hook blocks them | Pass | `npm run check:secrets`. Run `npm run hooks:install` to turn the hook on |
| Unsigned webhooks refused | Pass | `test/api.test.js` |
| Delete removes all of a session's files in 30 s | Pass | the ledger is kept, without the user id |

## 10. Stretch

| Target | Result | Evidence |
|---|---|---|
| Cost charts in 1 s from a cached view | Pass | API answer timed in `test/api.test.js` |
| Cost data at most 60 s old | Pass | refreshed every 30 s |
| Forecast error (MAPE) 20% or less | Not verified | `/api/admin/forecast` reports it, but there are no real purchases to forecast |
| p95 end to end 20 s or less | Not verified | needs live services |
| 99.9% of webhooks handled within 2 min | Not verified | needs production traffic |
| Ledger drift under $0.01 a day for 7 days | Not verified | needs 7 days of use |
| Audit export of all spending in 60 s or less | Pass | tested on a small ledger |
| Right to delete within 24 h | Pass | deletion is immediate |
