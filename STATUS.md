# LitPay status

Checked 2026-12-24. LitPay is a working prototype. It is not ready for production.

| Works, tested locally | Not verified, or not built |
|---|---|
| Budget rules, reservations and the ledger, on a real Postgres | Any payment on a blockchain |
| Upload, search, buy, report and export, with stubbed outside services | Reports written by the live Claude API |
| Stripe webhooks, with locally signed test events | Events from a real Stripe account |
| Frontend pages, live progress and the cost page | Hosting, sign-in, backups, S3 storage |

By default payments are simulated and the app says so. `METRICS.md` lists every target with its evidence.

## Before anyone else can use it

1. Add sign-in. Except for `/api/admin/*`, every route is open to anyone who can reach the server. Budgets are shared by all users.
2. Test `X402_PAYMENT_MODE=cdp` on Base Sepolia with a funded test wallet and a seller that checks payments on chain. The mock seller accepts any well-formed hash.
3. Run one session with a real Anthropic key and check the report with `node scripts/check-dois.js report.md`.
4. Replay real test-mode events with `stripe listen` and `stripe trigger`.
