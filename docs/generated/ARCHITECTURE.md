# 🏗️ Architecture - LitPay

---

## High-Level Overview

```mermaid
flowchart TB
    subgraph Frontend["Frontend (Next.js 14)"]
        UI[Web UI<br/>Port 3002]
    end
    
    subgraph Backend["Backend (Express.js)"]
        API[API Server<br/>Port 3000]
        Policy[Policy Engine]
        Discovery[Discovery Module]
        X402[x402 Buyer]
    end
    
    subgraph External["External Services"]
        Stripe[Stripe<br/>Billing/Webhooks]
        CDP[CDP/x402<br/>Micropayments]
        Crossref[Crossref API]
        OpenAlex[OpenAlex API]
        Unpaywall[Unpaywall API]
    end
    
    subgraph Data["Data Layer"]
        PG[(PostgreSQL)]
    end
    
    UI -->|HTTP| API
    API --> Policy
    API --> Discovery
    API --> X402
    Policy --> PG
    X402 --> CDP
    Discovery --> Crossref
    Discovery --> OpenAlex
    Discovery --> Unpaywall
    Stripe -->|Webhooks| API
```

---

## 🧩 Major Components

### 1. Express API Server (`server.js`)

**Responsibilities:**
- HTTP routing (REST API)
- Stripe webhook handling with signature verification
- File upload via multer
- CORS configuration for frontend

**Key Routes:**
| Endpoint | Method | Handler |
|----------|--------|---------|
| `/api/session` | POST | Create research session |
| `/api/session/:id` | GET | Get session details |
| `/api/session/:id/search` | POST | Discovery search |
| `/api/session/:id/enrich` | POST | Purchase content via x402 |
| `/api/session/:id/synthesize` | POST | Generate report |
| `/api/policy/can-spend` | POST | Budget check |
| `/webhooks/stripe` | POST | Stripe event handler |

The README has the full list. Files are stored by `lib/storage.js`, reports are written by `lib/synthesis.js` and exported by `lib/exporter.js`, and costs come from `lib/analytics.js`.

### 2. Policy Engine (`policy.js`)

**Purpose:** Enforce budget limits with concurrency safety

**Algorithm:**
1. Acquire row-level lock (`SELECT ... FOR UPDATE` on `policy_lock`)
2. Check per-call maximum (fast path)
3. Create reservation in `policy_reservations`
4. Check daily budget (committed + reserved)
5. Check session cap
6. Check x402 daily ceiling (if provider=x402)
7. Return `allow: true` with `reservationId`

**Concurrency Safety:**
- Uses one locked row in `policy_lock` to serialize concurrent budget checks
- Reservation-before-check pattern prevents race conditions
- 
### 3. Database Layer (`db.js`)

**Connection Pool:**
- Max connections: 20
- Idle timeout: 30s
- Slow query warning: >1000ms

**Modules:**
- `sessions` — CRUD for research sessions
- `reservations` — TTL-based budget pre-reservations
- `ledger` — Immutable spend audit trail
- `artifacts` — File uploads and reports
- `webhookEvents` — Idempotent webhook processing
- `invoices` — Stripe billing records

### 4. x402 Buyer (`x402-buyer.js`)


**Flow:**
1. Receive 402 Payment Required from seller
2. Read the price, address and network from the response body
3. Check budget via policy engine
4. Pay: simulated by default, or USDC through CDP
5. Retry original request with the transaction hash in `X-PAYMENT`
6. Commit the reservation to the ledger. If the money was sent but the content failed, it still counts

### 5. Discovery Module (`discovery.js`)


**Sources:**
- Crossref (primary bibliographic data)
- OpenAlex (citation graphs, impact metrics)
- Unpaywall (open access status)

**Utility Scoring Algorithm:**
- Relevance: 45%
- Citation count: 25%
- Open access bonus: 15%
- Recency: 15%

---

## 💾 Data Model

### Core Tables

```
sessions
├── id (UUID, PK)
├── user_id (VARCHAR)
├── status (active, completed, failed)
├── total_cost_cents (INT)
├── created_at, updated_at

policy_reservations
├── id (UUID, PK)
├── session_id (FK → sessions)
├── amount_cents (INT)
├── provider (ENUM: x402, stripe)
├── expires_at (TIMESTAMPTZ)  -- TTL: 15 min
├── committed (BOOLEAN)

spend_ledger
├── id (UUID, PK)
├── session_id (FK → sessions)
├── provider (ENUM)
├── amount_cents (INT)
├── status (ENUM: pending, committed, failed)
├── metadata (JSONB)  -- tx hashes, DOIs
├── created_at

artifacts
├── id (UUID, PK)
├── session_id (FK → sessions)
├── type (ENUM: upload, report, receipt)
├── s3_key (VARCHAR)
├── metadata (JSONB)
```

**Retention:** uploads and reports 90 days (`npm run retention`). The ledger is never deleted by the app, but nothing archives it
**Evidence:** `README.md:190-197`

---

## 🔄 Key Flows

### Research Workflow
```
1. Upload (PDF/MD) → Create Session
2. Search → Crossref + OpenAlex + Unpaywall → Utility Scoring
3. Enrich → Policy Check → x402 Payment → Content Retrieval
4. Synthesize → Claude API → Report Generation
```

### Budget Enforcement Flow
```
canSpend(amount, {sessionId, provider})
    │
    ├─▶ Lock policy_lock row (FOR UPDATE)
    ├─▶ Fast path: per-call max check
    ├─▶ Create reservation (visible immediately)
    ├─▶ Query daily total (committed + reserved)
    ├─▶ Query session total
    ├─▶ Query x402 ceiling (if applicable)
    │
    ├─ REJECT → Delete reservation, return reason
    └─ ALLOW → Return reservationId, remaining budget
```

---

## ⚙️ Operational Concerns

### Logging
- Console emoji prefixes: ✅ success, ❌ error, ⚠️ warning, ℹ️ info
- Slow query logging: >1000ms
- Lock contention logging: >100ms wait

### Error Handling
- Stripe webhook: 400 on signature failure, 500 on processing error
- Policy engine: Structured `{allow, reason}` responses
- Database: Connection pool recovery

### Rate Limits (External APIs)
- Crossref: Polite pool (mailto header required)
- OpenAlex: 100k/day for registered users
- Unpaywall: 100k/day

---

## 📈 Scaling Considerations

### Current Bottlenecks
1. **Policy lock contention** — Single row lock serializes all budget checks
   - Mitigation: short transactions
   - 
2. **PostgreSQL connection pool** — 20 max connections
   - Mitigation: Short-lived transactions

### Future Improvements (Inferred)
- Sharded policy locks per user/session
- Read replicas for ledger queries
- Redis cache for budget summaries
