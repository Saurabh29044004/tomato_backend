import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { query, withTransaction } from '../../config/db';
import { authenticate, requireRole } from '../../middlewares/auth';
import { Errors } from '../../utils/errors';
import { enqueueOrderDispatch } from '../dispatch/dispatch.queue';
import { computeSurgeMultiplier } from '../dispatch/dispatch.service';
import { publishOrderTracking } from '../tracking/tracking.service';
import { isLegalTransition, OrderStatus } from './orders.state';

export const ordersRouter = Router();

const itemSchema = z.object({
  name: z.string().min(1).default('Item'),
  quantity: z.number().int().min(1).optional(),
  qty: z.number().int().min(1).optional(),
  price: z.number().min(0).default(100),
});

const createOrderSchema = z.object({
  restaurant_id: z.string().uuid(),
  items: z.array(itemSchema).default([]),
  total: z.number().min(0).optional(),
  delivery_lat: z.number().min(-90).max(90).optional(),
  delivery_lng: z.number().min(-180).max(180).optional(),
  delivery_location: z
    .object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) })
    .optional(),
  drop: z
    .object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) })
    .optional(),
});

const updateStatusSchema = z.object({
  status: z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
  reason: z.string().max(300).optional(),
});

function serializeOrder(row: Record<string, unknown>) {
  return {
    id: row.id,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    rider_id: row.rider_id ?? null,
    status: row.status,
    payment_status: row.payment_status,
    items: row.items,
    total: Number(row.total),
    surge_multiplier: Number(row.surge_multiplier ?? 1),
    delivery_lat: Number(row.delivery_lat),
    delivery_lng: Number(row.delivery_lng),
    cancellation_reason: row.cancellation_reason ?? null,
    placed_at: row.placed_at,
    accepted_at: row.accepted_at,
    ready_at: row.ready_at,
    picked_up_at: row.picked_up_at,
    delivered_at: row.delivered_at,
    cancelled_at: row.cancelled_at,
    updated_at: row.updated_at,
  };
}

// POST /api/orders (idempotent via Idempotency-Key header)
ordersRouter.post(
  '/',
  authenticate,
  requireRole('customer', 'admin'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const idempotencyKey = req.header('Idempotency-Key')?.trim();
      if (!idempotencyKey) {
        throw Errors.badRequest('Idempotency-Key header is required');
      }

      const data = createOrderSchema.parse(req.body);
      const customerId = req.user!.sub;

      // Fast-path idempotency check
      const cached = await query<{ status_code: number; response_body: unknown }>(
        `SELECT status_code, response_body FROM idempotency_keys WHERE key = $1 AND user_id = $2`,
        [idempotencyKey, customerId]
      );
      if (cached.rows.length > 0) {
        res.status(cached.rows[0].status_code).json(cached.rows[0].response_body);
        return;
      }

      // Verify restaurant exists
      const restRes = await query<{ id: string; lat: number; lng: number }>(
        `SELECT id, lat, lng FROM restaurants WHERE id = $1`,
        [data.restaurant_id]
      );
      const restaurant = restRes.rows[0];
      if (!restaurant) {
        throw Errors.notFound('Restaurant not found');
      }

      const computedItemsTotal = data.items.reduce((sum, item) => {
        const q = item.quantity ?? item.qty ?? 1;
        return sum + q * item.price;
      }, 0);

      const surgeMultiplier = await computeSurgeMultiplier();
      const baseTotal = data.total ?? (computedItemsTotal > 0 ? computedItemsTotal : 250);
      const finalTotal = Number((baseTotal * surgeMultiplier).toFixed(2));

      const deliveryLat =
        data.delivery_lat ?? data.delivery_location?.lat ?? data.drop?.lat ?? restaurant.lat + 0.015;
      const deliveryLng =
        data.delivery_lng ?? data.delivery_location?.lng ?? data.drop?.lng ?? restaurant.lng + 0.015;

      const responseBody = await withTransaction(async (client) => {
        // Advisory lock on (user_id, idempotency_key) to handle simultaneous duplicate POSTs safely
        await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
          `${customerId}:${idempotencyKey}`,
        ]);

        const existingKey = await client.query<{ status_code: number; response_body: unknown }>(
          `SELECT status_code, response_body FROM idempotency_keys WHERE key = $1 AND user_id = $2`,
          [idempotencyKey, customerId]
        );
        if (existingKey.rows.length > 0) {
          return {
            statusCode: existingKey.rows[0].status_code,
            body: existingKey.rows[0].response_body,
          };
        }

        const inserted = await client.query(
          `INSERT INTO orders
            (customer_id, restaurant_id, status, payment_status, items, total, surge_multiplier, delivery_lat, delivery_lng)
           VALUES ($1, $2, 'PLACED', 'PENDING', $3::jsonb, $4, $5, $6, $7)
           RETURNING *`,
          [
            customerId,
            restaurant.id,
            JSON.stringify(data.items),
            finalTotal,
            surgeMultiplier,
            deliveryLat,
            deliveryLng,
          ]
        );

        const orderPayload = serializeOrder(inserted.rows[0]);

        await client.query(
          `INSERT INTO idempotency_keys (key, user_id, status_code, response_body)
           VALUES ($1, $2, 201, $3::jsonb)`,
          [idempotencyKey, customerId, JSON.stringify(orderPayload)]
        );

        return { statusCode: 201, body: orderPayload };
      });

      res.status(responseBody.statusCode).json(responseBody.body);
    } catch (err) {
      next(err);
    }
  }
);

// GET /api/orders/:id
ordersRouter.get('/:id', authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await query(`SELECT * FROM orders WHERE id = $1`, [req.params.id]);
    const order = result.rows[0];
    if (!order) {
      throw Errors.notFound('Order not found');
    }

    const user = req.user!;
    const allowed =
      user.role === 'admin' ||
      order.customer_id === user.sub ||
      order.restaurant_id === user.sub ||
      order.rider_id === user.sub;

    if (!allowed) {
      throw Errors.forbidden('You do not have access to this order');
    }

    res.json(serializeOrder(order));
  } catch (err) {
    next(err);
  }
});

// POST /api/orders/:id/status
ordersRouter.post(
  '/:id/status',
  authenticate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { status: nextStatus, reason } = updateStatusSchema.parse(req.body);
      const user = req.user!;
      const orderId = String(req.params.id);

      const updated = await withTransaction(async (client) => {
        const orderRes = await client.query(`SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [
          orderId,
        ]);
        const order = orderRes.rows[0];
        if (!order) {
          throw Errors.notFound('Order not found');
        }

        const currentStatus = order.status as OrderStatus;
        if (!isLegalTransition(currentStatus, nextStatus)) {
          throw Errors.conflict(
            'INVALID_STATE_TRANSITION',
            `Cannot transition order from ${currentStatus} to ${nextStatus}`
          );
        }

        // Role & ownership enforcement per transition
        if (nextStatus === 'ACCEPTED') {
          if (user.role !== 'admin' && (user.role !== 'restaurant' || order.restaurant_id !== user.sub)) {
            throw Errors.forbidden('Only the order restaurant or admin can accept an order');
          }
          if (order.payment_status !== 'PAID') {
            throw Errors.conflict(
              'PAYMENT_REQUIRED',
              'Order cannot be accepted until payment has succeeded'
            );
          }
        } else if (nextStatus === 'READY') {
          if (user.role !== 'admin' && (user.role !== 'restaurant' || order.restaurant_id !== user.sub)) {
            throw Errors.forbidden('Only the order restaurant or admin can mark an order READY');
          }
        } else if (nextStatus === 'PICKED_UP' || nextStatus === 'DELIVERED') {
          if (user.role !== 'admin' && (user.role !== 'rider' || order.rider_id !== user.sub)) {
            throw Errors.forbidden('Only the assigned rider or admin can update delivery status');
          }
        } else if (nextStatus === 'CANCELLED') {
          const isOwnerCustomer = user.role === 'customer' && order.customer_id === user.sub;
          const isOwnerRestaurant = user.role === 'restaurant' && order.restaurant_id === user.sub;
          const isAdmin = user.role === 'admin';

          if (!isOwnerCustomer && !isOwnerRestaurant && !isAdmin) {
            throw Errors.forbidden('You cannot cancel this order');
          }
          if (isOwnerCustomer && currentStatus === 'READY') {
            throw Errors.conflict(
              'CANCELLATION_NOT_ALLOWED',
              'Customers cannot cancel an order once food is READY'
            );
          }
        }

        const timestampCol: Record<string, string | null> = {
          ACCEPTED: 'accepted_at',
          READY: 'ready_at',
          PICKED_UP: 'picked_up_at',
          DELIVERED: 'delivered_at',
          CANCELLED: 'cancelled_at',
        };
        const tsCol = timestampCol[nextStatus];
        const tsSql = tsCol ? `, ${tsCol} = NOW()` : '';
        const cancelSql = nextStatus === 'CANCELLED' ? `, cancellation_reason = $3` : '';
        const params: unknown[] =
          nextStatus === 'CANCELLED' ? [nextStatus, orderId, reason ?? null] : [nextStatus, orderId];

        const updatedRes = await client.query(
          `UPDATE orders
           SET status = $1, updated_at = NOW() ${tsSql} ${cancelSql}
           WHERE id = $2
           RETURNING *`,
          params
        );

        // Free up rider capacity when order completes or cancels after assignment
        if ((nextStatus === 'DELIVERED' || nextStatus === 'CANCELLED') && order.rider_id) {
          await client.query(
            `UPDATE riders
             SET active_orders = GREATEST(active_orders - 1, 0)
             WHERE id = $1`,
            [order.rider_id]
          );
        }

        // Expire any pending dispatch offers if order is cancelled
        if (nextStatus === 'CANCELLED') {
          await client.query(
            `UPDATE dispatch_offers
             SET status = 'EXPIRED', responded_at = NOW()
             WHERE order_id = $1 AND status = 'PENDING'`,
            [orderId]
          );
        }

        return serializeOrder(updatedRes.rows[0]);
      });

      // Async dispatch trigger: ALWAYS via BullMQ queue, never inline in the HTTP handler
      if (nextStatus === 'READY') {
        await enqueueOrderDispatch(orderId);
      }

      // Broadcast status change to live tracking subscribers
      await publishOrderTracking(orderId);

      res.json(updated);
    } catch (err) {
      next(err);
    }
  }
);
