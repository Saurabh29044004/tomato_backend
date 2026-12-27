# Tomato — High-Throughput Food Delivery Backend

Backend service for **Tomato**, engineered for high-concurrency city-wide food delivery (~50,000 orders/day): strict order state machine, idempotent order creation, Redis GEO rider tracking with 60s offline detection, queue-driven async dispatch with zero double assignments, SSE live tracking with updating ETA, HMAC-SHA256 payment webhooks, and grounded AI support.

---

## Quick Start (VS Code / Local)

### Prerequisites
- Node.js 20+
- Docker Desktop (for PostgreSQL 16 + Redis 7)

### 1. Start PostgreSQL & Redis
```bash
docker compose up -d
```

### 2. Configure Environment
```bash
cp .env.example .env
```
*(The default `.env.example` works out of the box with `docker-compose.yml` and sets `WEBHOOK_SECRET=whsec_aiopen_r2_test` and `ENABLE_EVAL_HOOKS=true`.)*

### 3. Install Dependencies & Run
```bash
npm install
npm run dev
```

- **API Base URL:** `http://localhost:3000`
- **Swagger / OpenAPI Docs:** `http://localhost:3000/docs`
- **Health Check:** `http://localhost:3000/health`

### 4. Run Integration Tests & Load Simulator
With the server running in Terminal 1, open Terminal 2:
```bash
# Run concurrency, idempotency, state machine & webhook tests
npm test

# Run 200 orders + 100 moving riders simulator
npm run simulate
```

---

## Test Logins / Seeding Actors

You can either register accounts via `POST /api/auth/register` or seed instant test actors with JWTs using the evaluation hook:

```bash
curl -X POST http://localhost:3000/api/eval/actors \
  -H "Content-Type: application/json" \
  -d '{
    "riders": 3,
    "restaurants": 1,
    "customers": 1,
    "near": { "lat": 12.9716, "lng": 77.5946 },
    "rider_capacity": 2
  }'
```
This returns ready-to-use `{ id, token }` objects for every created rider, restaurant, and customer.

---

## Feature Status

| Requirement | Status | Implementation Highlights |
| :--- | :--- | :--- |
| **M1** Auth, RBAC, Validation, Docs | Done | JWT (`customer`, `restaurant`, `rider`, `admin`), Zod validation, unified `{ error: { code, message } }` format, OpenAPI at `/docs` |
| **M2** Order State Machine & Idempotency | Done | Strict `PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED` + cancellation rules; `Idempotency-Key` with PostgreSQL advisory lock |
| **M3** Rider Location Store | Done | Redis `GEOADD` + 60s TTL heartbeat key (`rider:heartbeat:<id>`); zero DB writes per GPS ping |
| **M4** Async Dispatch & Concurrency Safety | Done | BullMQ worker (`dispatch-order` + 30s `offer-timeout`), deterministic PostgreSQL `SELECT ... FOR UPDATE` locks |
| **M5** Live Tracking & ETA | Done | `GET /api/orders/:id/track` SSE stream backed by Redis Pub/Sub + Haversine ETA |
| **M6** Signed Payment Webhooks | Done | Raw-body HMAC-SHA256 (`timingSafeEqual`), 5-min replay window, `processed_webhooks` idempotency, blocks unpaid `ACCEPTED` |
| **M7** Grounded AI Support | Done | `POST /api/support/ask` with Gemini function calling (`get_order_details`, `classify_and_log_delay`) + grounded fallback |
| **G1** Concurrency Integration Tests | Done | `tests/dispatch-race.test.ts` (10 parallel accept race, duplicate idempotency, forged/replayed webhooks) |
| **G2** Load Simulator | Done | `scripts/simulator.ts` (200 orders + 100 moving riders) |
| **Bonus** Batching, Surge & Rate Limiting | Done | Route-compatible multi-order batching, live demand/supply surge multiplier, Redis rate limiter |

---

## Live Tracking (SSE) Usage

Subscribe to real-time updates for an order:
```bash
curl -N -H "Authorization: Bearer <CUSTOMER_JWT>" \
  http://localhost:3000/api/orders/<ORDER_ID>/track
```
*(Browser `EventSource` clients can also pass `?token=<CUSTOMER_JWT>`.)*

Each `event: tracking` payload looks like:
```json
{
  "order_id": "...",
  "status": "PICKED_UP",
  "rider_id": "...",
  "rider_location": { "lat": 12.9721, "lng": 77.5952 },
  "eta_minutes": 9,
  "updated_at": "2026-12-27T05:30:00.000Z"
}
```

---

## Deployment (Render / Railway)

A `render.yaml` Blueprint and `Dockerfile` are included. Set these environment variables in production:
- `DATABASE_URL` (PostgreSQL)
- `REDIS_URL` (Redis)
- `JWT_SECRET` (random 32+ char string)
- `WEBHOOK_SECRET=whsec_aiopen_r2_test`
- `ENABLE_EVAL_HOOKS=true`
- `RUN_EMBEDDED_WORKER=true`
- `GEMINI_API_KEY` (optional, enables live Gemini tool-calling)

---

## AI Usage Log

- Used an AI coding assistant to scaffold boilerplate Express routes, OpenAPI schema definitions, and Vitest test harnesses.
- All concurrency invariants (deterministic PostgreSQL `FOR UPDATE` lock ordering, advisory locks for idempotency, raw-body HMAC verification, Redis GEO + heartbeat pipeline, and BullMQ timeout re-dispatch) were reviewed, verified, and tested end-to-end.
