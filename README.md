# LitPay

A research assistant with a spending limit. Give it a topic, and it finds papers, buys access to them over HTTP 402 (x402), and writes a cited report. Every purchase passes a budget check first and is recorded in a ledger.

**This is a working prototype, not a production service.** Payments are simulated by default, and nothing has been paid on a blockchain yet. [METRICS.md](METRICS.md) lists each target and its evidence: of 58, 31 pass, 21 pass against local stand-ins for outside services, and 6 are not verified.

![System design](specs/litpay_system_design_nolocus.png)

The picture is the original design. [specs/README.md](specs/README.md) lists where the code differs.

## Run it

You need Node 22 or newer, PostgreSQL 14 or newer, and an [Anthropic API key](https://platform.claude.com/) to read uploads and write reports.

```bash
npm ci
cp .env.example .env     # set POSTGRES_URL and ANTHROPIC_API_KEY at least
npm run migrate
npm run seed             # optional demo data
npm run hooks:install    # optional: scan for secrets before each commit
```

Then, in three terminals:

```bash
npm run seller                                  # mock paper seller, port 3001
npm start                                       # API, port 3000
cd frontend && npm ci && npm run dev            # website, port 3002
```

Open http://localhost:3002, drop in `test-research.md`, and press Start.

The mock seller has made-up content for `10.1234/test` and `10.5678/demo`. For any other DOI it returns a placeholder marked `mock: true`, so a report made with it is only a demonstration.

## Test it

The tests need an empty Postgres database that they can wipe. They use no credentials and call no outside service.

```bash
createdb litpay_test
export TEST_POSTGRES_URL=postgresql://localhost/litpay_test

npm test                 # 73 tests
npm run test:coverage    # the same, with coverage limits
npm run test:schema      # compares POSTGRES_URL with the SQL files
npm run test:load        # 10 purchases a second for 60 s
npm run test:soak        # live progress held open for 10 min

cd frontend && npm run lint && npm run typecheck && npm run build
```

## How spending is controlled

Before each purchase the policy engine (`policy.js`) reserves the amount, under a database lock, so requests running at the same time cannot overspend.

| Limit | Default | Setting |
|---|---|---|
| One purchase | $5 | `POLICY_PER_CALL_MAX_CENTS` |
| One session | $15 | `POLICY_SESSION_CAP_CENTS` |
| x402 per day | $30 | `POLICY_PROVIDER_X402_DAILY_CEILING_CENTS` |
| Everything per day | $50 | `POLICY_DAILY_BUDGET_CENTS` |

A reservation is released if the payment fails, and expires after 15 minutes. If money was sent but the paper never arrived, the money still counts.

### Payment modes

- `X402_PAYMENT_MODE=mock` (default): no money moves. Receipts are labelled as simulated.
- `X402_PAYMENT_MODE=cdp`: sends USDC from a Coinbase CDP wallet. **This has never been run.** Networks other than a testnet are refused unless `X402_ALLOW_MAINNET=true`.

## API

| Route | Purpose |
|---|---|
| `POST /api/session` | Start a session |
| `GET /api/session/:id` | Status and cost |
| `DELETE /api/session/:id` | Delete its files and user id. The ledger is kept |
| `POST /api/upload` | PDF or Markdown, up to 20 MB (`file`, `sessionId`) |
| `POST /api/session/:id/search` | Find papers: `{query, maxResults, minScore}` |
| `POST /api/session/:id/enrich` | Buy papers: `{dois: [...]}` |
| `POST /api/session/:id/synthesize` | Write the report |
| `GET /api/session/:id/events` | Live progress (server-sent events) |
| `GET /api/session/:id/export?format=md` | Report as `md`, `html` or `pdf` |
| `GET /api/session/:id/ledger`, `/artifacts` | Spending, files |
| `GET /api/policy/budget`, `POST /api/policy/can-spend` | Budget left, budget check |
| `POST /webhooks/stripe` | Stripe events |
| `GET /api/admin/costs`, `/forecast`, `/audit` | Need `Authorization: Bearer $ADMIN_TOKEN` |

`npm run retention` lists files 90 or more days old, and deletes them with `-- --apply`. `npm run reconcile -- 2026-01` compares the ledger with Stripe invoices for a month.

## Limits

- **No sign-in.** Except for the admin routes, anyone who can reach the server can use it, and all users share one daily budget. Do not put it on the internet.
- The mock seller checks the form of a payment proof, not the blockchain.
- LitPay's x402 exchange is a simple version (pay, then send the transaction hash). It has not been tested with other x402 sellers.
- Reports have only been tested with a stand-in for Claude. The default model is `claude-haiku-5-5`; set `ANTHROPIC_MODEL` to change it.
- Files are stored on local disk (`OBJECT_STORE_DIR`). S3 is not supported.
- The ledger is meant to be kept for 7 years, but nothing archives or backs it up.

## More

- [DEMO.md](DEMO.md): a 7-minute walkthrough
- [STATUS.md](STATUS.md): what is left before others can use it
- [docs/generated](docs/generated): architecture, decisions, payment protocol, runbook
- [specs](specs): the original design. `npm run pack:specs` makes `specs_nolocus_pack.zip`

## License

[MIT](LICENSE)
