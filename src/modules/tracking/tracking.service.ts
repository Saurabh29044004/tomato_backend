import { query } from '../../config/db';
import { redis, redisPub, REDIS_KEYS } from '../../config/redis';
import { estimateEtaMinutes } from '../../utils/geo';

export interface TrackingPayload {
  order_id: string;
  status: string;
  rider_id: string | null;
  rider_location: { lat: number; lng: number } | null;
  eta_minutes: number | null;
  updated_at: string;
}

export async function buildTrackingSnapshot(orderId: string): Promise<TrackingPayload | null> {
  const result = await query<{
    id: string;
    status: string;
    rider_id: string | null;
    delivery_lat: number;
    delivery_lng: number;
    restaurant_lat: number;
    restaurant_lng: number;
  }>(
    `SELECT o.id, o.status, o.rider_id, o.delivery_lat, o.delivery_lng,
            r.lat AS restaurant_lat, r.lng AS restaurant_lng
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.id = $1`,
    [orderId]
  );

  const row = result.rows[0];
  if (!row) return null;

  let riderLocation: { lat: number; lng: number } | null = null;
  let etaMinutes: number | null = null;

  if (row.rider_id) {
    const meta = await redis.hgetall(REDIS_KEYS.riderMeta(row.rider_id));
    if (meta.lat && meta.lng) {
      riderLocation = { lat: Number(meta.lat), lng: Number(meta.lng) };
    }
  }

  if (row.status === 'DELIVERED') {
    etaMinutes = 0;
  } else if (row.status === 'CANCELLED') {
    etaMinutes = null;
  } else if (riderLocation) {
    if (row.status === 'PICKED_UP') {
      etaMinutes = estimateEtaMinutes(
        riderLocation.lat,
        riderLocation.lng,
        row.delivery_lat,
        row.delivery_lng,
        2
      );
    } else {
      // Rider heading to restaurant, then to customer
      const toRestaurant = estimateEtaMinutes(
        riderLocation.lat,
        riderLocation.lng,
        row.restaurant_lat,
        row.restaurant_lng,
        2
      );
      const restaurantToCustomer = estimateEtaMinutes(
        row.restaurant_lat,
        row.restaurant_lng,
        row.delivery_lat,
        row.delivery_lng,
        2
      );
      etaMinutes = toRestaurant + restaurantToCustomer;
    }
  } else {
    // No rider yet: estimate prep + delivery time from restaurant
    etaMinutes =
      estimateEtaMinutes(
        row.restaurant_lat,
        row.restaurant_lng,
        row.delivery_lat,
        row.delivery_lng,
        row.status === 'READY' ? 6 : 12
      );
  }

  return {
    order_id: row.id,
    status: row.status,
    rider_id: row.rider_id,
    rider_location: riderLocation,
    eta_minutes: etaMinutes,
    updated_at: new Date().toISOString(),
  };
}

export async function publishOrderTracking(orderId: string): Promise<void> {
  const snapshot = await buildTrackingSnapshot(orderId);
  if (!snapshot) return;
  await redisPub.publish(REDIS_KEYS.orderTrackChannel(orderId), JSON.stringify(snapshot));
}

export async function publishRiderLocationToActiveOrders(
  riderId: string,
  lat: number,
  lng: number
): Promise<void> {
  const activeOrders = await query<{
    id: string;
    status: string;
    delivery_lat: number;
    delivery_lng: number;
    restaurant_lat: number;
    restaurant_lng: number;
  }>(
    `SELECT o.id, o.status, o.delivery_lat, o.delivery_lng,
            r.lat AS restaurant_lat, r.lng AS restaurant_lng
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.rider_id = $1 AND o.status IN ('READY', 'PICKED_UP')`,
    [riderId]
  );

  if (activeOrders.rows.length === 0) return;

  const pipeline = redisPub.pipeline();
  const now = new Date().toISOString();

  for (const order of activeOrders.rows) {
    let etaMinutes: number;
    if (order.status === 'PICKED_UP') {
      etaMinutes = estimateEtaMinutes(lat, lng, order.delivery_lat, order.delivery_lng, 2);
    } else {
      etaMinutes =
        estimateEtaMinutes(lat, lng, order.restaurant_lat, order.restaurant_lng, 2) +
        estimateEtaMinutes(
          order.restaurant_lat,
          order.restaurant_lng,
          order.delivery_lat,
          order.delivery_lng,
          2
        );
    }

    const payload: TrackingPayload = {
      order_id: order.id,
      status: order.status,
      rider_id: riderId,
      rider_location: { lat, lng },
      eta_minutes: etaMinutes,
      updated_at: now,
    };

    pipeline.publish(REDIS_KEYS.orderTrackChannel(order.id), JSON.stringify(payload));
  }

  await pipeline.exec();
}
