import { Router, Request, Response, NextFunction } from 'express';
import { query } from '../../config/db';
import { createRedisClient, REDIS_KEYS } from '../../config/redis';
import { authenticate } from '../../middlewares/auth';
import { Errors } from '../../utils/errors';
import { buildTrackingSnapshot } from './tracking.service';

export const trackingRouter = Router();

trackingRouter.get('/:id/track', authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orderId =String(req.params.id);
    const orderRes = await query<{
      id: string;
      customer_id: string;
      restaurant_id: string;
      rider_id: string | null;
    }>('SELECT id, customer_id, restaurant_id, rider_id FROM orders WHERE id = $1', [orderId]);

    const order = orderRes.rows[0];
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
      throw Errors.forbidden('You cannot track this order');
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    // Send initial state immediately upon subscribing
    const initial = await buildTrackingSnapshot(orderId);
    if (initial) {
      res.write(`event: tracking\ndata: ${JSON.stringify(initial)}\n\n`);
    }

    const subscriber = createRedisClient(`sse-${orderId.slice(0, 8)}`);
    const channel = REDIS_KEYS.orderTrackChannel(orderId);

    await subscriber.subscribe(channel);
    subscriber.on('message', (_ch, message) => {
      res.write(`event: tracking\ndata: ${message}\n\n`);
    });

    // Keep-alive comment every 15s to prevent proxy timeouts
    const keepAlive = setInterval(() => {
      res.write(': keep-alive\n\n');
    }, 15000);

    req.on('close', () => {
      clearInterval(keepAlive);
      subscriber.unsubscribe(channel).catch(() => {});
      subscriber.quit().catch(() => {});
      res.end();
    });
  } catch (err) {
    next(err);
  }
});
