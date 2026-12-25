# Demo: 7 minutes

Nobody has timed this script yet. Payments are simulated, so say so.

## Before you start

Follow "Run it" in the README, with a real `ANTHROPIC_API_KEY`. Check that `curl localhost:3000/health` and `curl localhost:3001/health` both answer, and that http://localhost:3002 opens. Set `ADMIN_TOKEN` in `.env` for the last step.

## Steps

| Time | Do | Say |
|---|---|---|
| 0:00 | Show the home page and today's remaining budget | An agent that buys research needs a hard spending limit. |
| 1:00 | Drop in `test-research.md` and press Start | It reads a PDF or Markdown file and works out the question. |
| 2:00 | Press Start Discovery | It searches Crossref and OpenAlex, and checks Unpaywall for free copies. Score = 45% relevance, 25% citations, 15% open access, 15% recency. |
| 3:00 | Watch the live log | The seller answers 402 with a price. LitPay checks four limits, pays, and asks again. This payment is simulated. |
| 4:30 | Watch the report being written | Claude writes five sections. LitPay adds the references and the reason for each purchase from its own ledger. |
| 5:30 | Open the report, point at the receipts, export a PDF | Every paid item shows its cost and hash. |
| 6:30 | Open Costs and enter the admin token | Spending by provider and session. |

## Show the limit working

Restart the API with `POLICY_SESSION_CAP_CENTS=2 npm start` and run a new session. The first two purchases go through. The third is refused with "Session cap of 2¢ exceeded".

## If something fails

- **No papers found:** type a broader query and press Start Discovery again.
- **Purchases fail:** check that `npm run seller` is running. The reservation is released.
- **The report fails:** press "Try the report again". The papers are not bought twice.
