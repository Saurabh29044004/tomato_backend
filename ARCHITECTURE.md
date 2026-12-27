# Architecture & Design Trade-offs

## System Overview

```text
                    +-------------------------------------------+
                    |             Tomato Express API            |
                    |  (Auth/RBAC, Zod, Rate Limit, OpenAPI)    |
                    +-----+-------------+---------------+-------+
                          |             |               |
           Order CRUD /   |   Location  |  SSE Stream   |  Signed Webhook
           Status / Eval  |   Pings(5s) |  (/track)     |  (HMAC-SHA256)
                          v             v               ^
               +----------+----+  +-----+---------------+-----+
               |  PostgreSQL   |  |          Redis            |
               | (ACID + Locks)|  | - GEO (riders:geo)        |
               +-------+-------+  | - Heartbeat (EX 60)       |
                       ^          | - Pub/Sub (order:track)   |
                       |          | - BullMQ Queues           |
                       |          +-------------+-------------+
                       |                        |
                       |          +-------------+-------------+
                       +----------+  BullMQ Dispatch Worker   |
                      FOR UPDATE  | - dispatch-order          |
                      Offer CRUD  | - offer-timeout (30s)     |
                                  +---------------------------+
```

---

## Data Model

### PostgreSQL (Source of Truth for ACID State)
- **`users`**: `id`, `email`, `password_hash`, `name`, `role` (`customer | restaurant | rider | admin`).
- **`restaurants`**: `id` (FK `users`), `name`, `lat`, `lng`.
- **`riders`**: `id` (FK `users`), `capacity`, `active_orders` with `CHECK (active_orders <= capacity)`.
- **`orders`**: `id`, `customer_id`, `restaurant_id`, `rider_id`, `status`, `payment_status`, `items`, `total`, `surge_multiplier`, delivery coordinates, and lifecycle timestamps (`placed_at`, `accepted_at`, `ready_at`, `picked_up_at`, `delivered_at`, `cancelled_at`).
- **`dispatch_offers`**: `id`, `order_id`, `rider_id`, `status` (`PENDING | ACCEPTED | EXPIRED | REJECTED`), `expires_at`.
- **`idempotency_keys`**: composite PK `(key, user_id)` storing `status_code` and `response_body`.
- **`processed_webhooks`**: PK `event_id` for idempotent payment webhook ingestion.
- **`support_delay_logs`**: ops table recording AI-classified delay reasons per order.

### Redis (High-Frequency Ephemeral State & Messaging)
- **`riders:geo`** (Sorted Set / GEO): live rider coordinates (`GEOADD` / `GEOSEARCH`).
- **`rider:heartbeat:<id>`** (String with `EX 60`): automatically expires if a rider is silent for 60s, marking them offline without a cron sweeper.
- **`rider:meta:<id>`** (Hash): latest `lat`, `lng`, `updated_at` for O(1) snapshot reads.
- **`order:track:<id>`** (Pub/Sub channel): pushes live location + ETA updates to connected SSE clients.
- **`tomato-dispatch`** (BullMQ queue): decouples order readiness from dispatch computation and 30s offer timeouts.

---

## Key Engineering Decisions & Walkthrough Q&A

### 1. How do we prevent double assignment and capacity overflow under concurrency?
Offer acceptance (`POST /api/riders/:id/offers/:offerId/accept`) executes inside a PostgreSQL transaction using **deterministic row-level locking (`SELECT ... FOR UPDATE`)** in strict order: `orders` -> `riders` -> `dispatch_offers`.
- Acquiring locks in the same global order across transactions eliminates deadlocks.
- Inside the lock, we verify `order.rider_id IS NULL`, `rider.active_orders < rider.capacity`, and `offer.status === 'PENDING' && offer.expires_at > NOW()`.
- As a defense-in-depth guardrail, the `riders` table also enforces `CHECK (active_orders <= capacity)` at the database level.

### 2. What happens when a rider accepts after the 30-second timeout?
Even if the delayed BullMQ `offer-timeout` job is slightly delayed under load, the `acceptOffer` transaction explicitly evaluates `(expires_at <= NOW())` against the database clock. If expired, it flips the offer to `EXPIRED` and returns `409 Conflict (OFFER_EXPIRED)`. Meanwhile, when the timeout job runs, it skips any offer that is no longer `PENDING` and re-enqueues `dispatch-order` to offer the order to the next nearest online rider.

### 3. How do high-frequency location writes scale?
Every 5-second ping (`POST /api/riders/:id/location`) performs **zero PostgreSQL writes**. Instead, a single Redis pipeline updates `GEOADD`, refreshes the 60s `EX` heartbeat key, and updates `rider:meta:<id>`. A single Redis instance comfortably handles 50,000+ pipelined location writes per second—orders of magnitude beyond 50,000 daily orders.

### 4. Why SSE instead of WebSockets for live tracking?
Order tracking is strictly server-to-client push. Server-Sent Events (SSE) work over standard HTTP/1.1 & HTTP/2, auto-reconnect natively in browsers, pass through corporate proxies/load balancers cleanly, and pair naturally with Redis Pub/Sub for horizontal fan-out.

### 5. Why modular monolith + embedded worker?
Running the BullMQ worker inside the same deployable (`RUN_EMBEDDED_WORKER=true`) simplifies deployment and keeps latency low while maintaining clean module boundaries. In production scale-out, toggling `RUN_EMBEDDED_WORKER=false` and running `src/worker.ts` as a separate container scales API and dispatch workers independently with zero code changes.
