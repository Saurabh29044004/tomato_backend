import { query, withTransaction } from '../../config/db';
import { env } from '../../config/env';
import { redis, REDIS_KEYS } from '../../config/redis';
import { Errors } from '../../utils/errors';
import { haversineKm } from '../../utils/geo';
import { publishOrderTracking } from '../tracking/tracking.service';
import { enqueueOfferTimeout, enqueueOrderDispatch } from './dispatch.queue';

const BATCH_ROUTE_MAX_DETOUR_KM = 3.5;

/**
 * Computes current city-wide surge multiplier based on unassigned READY orders vs online riders.
 * Bonus feature: Surge-aware assignment & pricing visibility.
 */
export async function computeSurgeMultiplier(): Promise<number> {
  const readyRes = await query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM orders WHERE status = 'READY' AND rider_id IS NULL`
  );
  const unassignedCount = Number(readyRes.rows[0]?.count || 0);
  const totalTrackedRiders = await redis.zcard(REDIS_KEYS.ridersGeo);

  if (totalTrackedRiders === 0) return 1.0;
  const ratio = unassignedCount / Math.max(1, totalTrackedRiders);
  if (ratio > 1.5) return 1.5;
  if (ratio > 0.8) return 1.25;
  return 1.0;
}

/**
 * Finds the nearest eligible online rider for an order and creates a 30s PENDING offer.
 * Runs exclusively inside the async BullMQ worker (never inside an HTTP request).
 */
export async function dispatchOrderToNearestRider(orderId: string, attempt = 1): Promise<void> {
  // Fetch order + restaurant coordinates
  const orderRes = await query<{
    id: string;
    status: string;
    rider_id: string | null;
    restaurant_lat: number;
    restaurant_lng: number;
    delivery_lat: number;
    delivery_lng: number;
  }>(
    `SELECT o.id, o.status, o.rider_id, o.delivery_lat, o.delivery_lng,
            r.lat AS restaurant_lat, r.lng AS restaurant_lng
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.id = $1`,
    [orderId]
  );

  const order = orderRes.rows[0];
  if (!order || order.status !== 'READY' || order.rider_id !== null) {
    return;
  }

  // Skip if there is already a live PENDING offer for this order
  const activeOffer = await query<{ id: string }>(
    `SELECT id FROM dispatch_offers
     WHERE order_id = $1 AND status = 'PENDING' AND expires_at > NOW()
     LIMIT 1`,
    [orderId]
  );
  if (activeOffer.rows.length > 0) {
    return;
  }

  // Query Redis GEO for nearest riders within search radius (expand radius slightly on retries)
  const radiusKm = env.dispatchSearchRadiusKm + Math.min(attempt - 1, 3) * 5;
  const nearby = (await redis.geosearch(
    REDIS_KEYS.ridersGeo,
    'FROMLONLAT',
    order.restaurant_lng,
    order.restaurant_lat,
    'BYRADIUS',
    radiusKm,
    'km',
    'ASC',
    'WITHDIST',
    'COUNT',
    50
  )) as [string, string][];

  if (!nearby || nearby.length === 0) {
    if (attempt < 6) {
      await enqueueOrderDispatch(orderId, 5000, attempt + 1);
    }
    return;
  }

  const candidateIds = nearby.map(([riderId]) => riderId);

  // Batch check 60s heartbeats in Redis (filter out offline riders)
  const hbPipeline = redis.pipeline();
  for (const riderId of candidateIds) {
    hbPipeline.exists(REDIS_KEYS.riderHeartbeat(riderId));
  }
  const hbResults = await hbPipeline.exec();
  const onlineRiderIds = candidateIds.filter((_, idx) => hbResults?.[idx]?.[1] === 1);

  if (onlineRiderIds.length === 0) {
    if (attempt < 6) {
      await enqueueOrderDispatch(orderId, 5000, attempt + 1);
    }
    return;
  }

  // Filter out riders who already timed out/rejected this order, or are at capacity, or already have a pending offer for this order
  const eligibleRes = await query<{
    id: string;
    capacity: number;
    active_orders: number;
  }>(
    `SELECT r.id, r.capacity, r.active_orders
     FROM riders r
     WHERE r.id = ANY($1::uuid[])
       AND r.active_orders < r.capacity
       AND NOT EXISTS (
         SELECT 1 FROM dispatch_offers o
         WHERE o.order_id = $2
           AND o.rider_id = r.id
           AND o.status IN ('PENDING', 'EXPIRED', 'REJECTED')
       )`,
    [onlineRiderIds, orderId]
  );

  const eligibleMap = new Map(eligibleRes.rows.map((r) => [r.id, r]));

  // Bonus: route-aware batching preference — if a rider already has 1 active order,
  // check if the new order's pickup/drop is close to their existing order's route.
  let chosenRiderId: string | null = null;
  for (const [riderId] of nearby) {
    const rider = eligibleMap.get(riderId);
    if (!rider) continue;

    if (rider.active_orders === 0) {
      chosenRiderId = riderId;
      break;
    }

    // Rider has active order(s) and spare capacity: verify route compatibility for batching
    const activeRes = await query<{
      delivery_lat: number;
      delivery_lng: number;
      restaurant_lat: number;
      restaurant_lng: number;
    }>(
      `SELECT o.delivery_lat, o.delivery_lng, r.lat AS restaurant_lat, r.lng AS restaurant_lng
       FROM orders o
       JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.rider_id = $1 AND o.status IN ('READY', 'PICKED_UP')
       LIMIT 1`,
      [riderId]
    );

    const existing = activeRes.rows[0];
    if (!existing) {
      chosenRiderId = riderId;
      break;
    }

    const pickupDetour = haversineKm(
      existing.restaurant_lat,
      existing.restaurant_lng,
      order.restaurant_lat,
      order.restaurant_lng
    );
    const dropDetour = haversineKm(
      existing.delivery_lat,
      existing.delivery_lng,
      order.delivery_lat,
      order.delivery_lng
    );

    if (pickupDetour <= BATCH_ROUTE_MAX_DETOUR_KM && dropDetour <= BATCH_ROUTE_MAX_DETOUR_KM) {
      chosenRiderId = riderId;
      break;
    }
  }

  // Fallback: if no zero-load or compatible-batch rider matched, pick nearest eligible rider with spare capacity
  if (!chosenRiderId) {
    for (const [riderId] of nearby) {
      if (eligibleMap.has(riderId)) {
        chosenRiderId = riderId;
        break;
      }
    }
  }

  if (!chosenRiderId) {
    // All nearby riders busy or already offered; retry shortly
    if (attempt < 8) {
      await enqueueOrderDispatch(orderId, 4000, attempt + 1);
    }
    return;
  }

  // Atomically create the PENDING offer (guards against parallel worker jobs for the same order)
  const createdOffer = await withTransaction(async (client) => {
    const lockedOrder = await client.query<{ status: string; rider_id: string | null }>(
      `SELECT status, rider_id FROM orders WHERE id = $1 FOR UPDATE`,
      [orderId]
    );

    const o = lockedOrder.rows[0];
    if (!o || o.status !== 'READY' || o.rider_id !== null) {
      return null;
    }

    const existingPending = await client.query<{ id: string }>(
      `SELECT id FROM dispatch_offers
       WHERE order_id = $1 AND status = 'PENDING' AND expires_at > NOW()
       LIMIT 1`,
      [orderId]
    );
    if (existingPending.rows.length > 0) {
      return null;
    }

    const inserted = await client.query<{ id: string }>(
      `INSERT INTO dispatch_offers (order_id, rider_id, status, expires_at)
       VALUES ($1, $2, 'PENDING', NOW() + ($3 || ' seconds')::interval)
       RETURNING id`,
      [orderId, chosenRiderId, env.offerTimeoutSeconds]
    );

    return inserted.rows[0];
  });

  if (createdOffer) {
    await enqueueOfferTimeout(createdOffer.id, orderId, env.offerTimeoutSeconds);
  }
}

/**
 * Handles 30s timeout: if offer is still PENDING, expire it and dispatch to next nearest rider.
 */
export async function handleOfferTimeout(offerId: string, orderId: string): Promise<void> {
  const expired = await withTransaction(async (client) => {
    const res = await client.query<{ id: string; status: string }>(
      `UPDATE dispatch_offers
       SET status = 'EXPIRED', responded_at = NOW()
       WHERE id = $1 AND status = 'PENDING'
       RETURNING id, status`,
      [offerId]
    );
    return res.rowCount && res.rowCount > 0;
  });

  if (expired) {
    await enqueueOrderDispatch(orderId, 0, 1);
  }
}

/**
 * Concurrency-safe offer acceptance.
 * Uses deterministic row-level locking order (orders -> riders -> dispatch_offers)
 * inside a PostgreSQL transaction to guarantee:
 *   1. Zero double assignment (never two riders for one order)
 *   2. Zero capacity overflow (never active_orders > capacity)
 *   3. Late acceptances after 30s timeout are rejected even if the timeout job hasn't run yet
 */
export async function acceptOffer(riderId: string, offerId: string) {
  const result = await withTransaction(async (client) => {
    // Peek order_id first (non-locking) so we can acquire locks in deterministic order
    const peek = await client.query<{ order_id: string; rider_id: string }>(
      `SELECT order_id, rider_id FROM dispatch_offers WHERE id = $1`,
      [offerId]
    );
    const meta = peek.rows[0];
    if (!meta) {
      throw Errors.notFound('Offer not found');
    }
    if (meta.rider_id !== riderId) {
      throw Errors.forbidden('This offer does not belong to you');
    }

    // 1. Lock Order
    const orderRes = await client.query<{
      id: string;
      status: string;
      rider_id: string | null;
      total: string;
    }>(`SELECT id, status, rider_id, total FROM orders WHERE id = $1 FOR UPDATE`, [meta.order_id]);

    const order = orderRes.rows[0];
    if (!order) {
      throw Errors.notFound('Order not found');
    }
    if (order.rider_id !== null) {
      throw Errors.conflict('ORDER_ALREADY_ASSIGNED', 'Order has already been assigned to another rider');
    }
    if (order.status !== 'READY') {
      throw Errors.conflict('ORDER_NOT_DISPATCHABLE', `Order is in '${order.status}' status`);
    }

    // 2. Lock Rider
    const riderRes = await client.query<{
      id: string;
      capacity: number;
      active_orders: number;
    }>(`SELECT id, capacity, active_orders FROM riders WHERE id = $1 FOR UPDATE`, [riderId]);

    const rider = riderRes.rows[0];
    if (!rider) {
      throw Errors.notFound('Rider not found');
    }
    if (rider.active_orders >= rider.capacity) {
      throw Errors.conflict(
        'RIDER_AT_CAPACITY',
        `Rider already has ${rider.active_orders}/${rider.capacity} active orders`
      );
    }

    // 3. Lock Offer
    const offerRes = await client.query<{
      id: string;
      status: string;
      expired: boolean;
    }>(
      `SELECT id, status, (expires_at <= NOW()) AS expired
       FROM dispatch_offers
       WHERE id = $1
       FOR UPDATE`,
      [offerId]
    );

    const offer = offerRes.rows[0];
    if (!offer || offer.status !== 'PENDING') {
      throw Errors.conflict('OFFER_NOT_PENDING', `Offer is already ${offer?.status || 'closed'}`);
    }
    if (offer.expired) {
      await client.query(
        `UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = NOW() WHERE id = $1`,
        [offerId]
      );
      throw Errors.conflict('OFFER_EXPIRED', 'Offer has timed out (30s window elapsed)');
    }

    // All invariants verified: perform atomic assignment
    await client.query(
      `UPDATE dispatch_offers SET status = 'ACCEPTED', responded_at = NOW() WHERE id = $1`,
      [offerId]
    );
    await client.query(
      `UPDATE dispatch_offers
       SET status = 'EXPIRED', responded_at = NOW()
       WHERE order_id = $1 AND id <> $2 AND status = 'PENDING'`,
      [order.id, offerId]
    );
    await client.query(
      `UPDATE orders SET rider_id = $1, updated_at = NOW() WHERE id = $2`,
      [riderId, order.id]
    );
    await client.query(
      `UPDATE riders SET active_orders = active_orders + 1 WHERE id = $1`,
      [riderId]
    );

    return {
      offer_id: offerId,
      order_id: order.id,
      rider_id: riderId,
      status: 'ACCEPTED',
      active_orders: rider.active_orders + 1,
      capacity: rider.capacity,
    };
  });

  // Notify live tracking subscribers immediately
  await publishOrderTracking(result.order_id);
  return result;
}
