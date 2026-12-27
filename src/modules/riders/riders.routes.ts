import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { query } from '../../config/db';
import { env } from '../../config/env';
import { redis, REDIS_KEYS } from '../../config/redis';
import { authenticate, requireRole } from '../../middlewares/auth';
import { Errors } from '../../utils/errors';
import { acceptOffer } from '../dispatch/dispatch.service';
import { publishRiderLocationToActiveOrders } from '../tracking/tracking.service';

export const ridersRouter = Router();

const locationSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

// POST /api/riders/:id/location (high-frequency pings every 5s -> Redis GEO + 60s TTL)
ridersRouter.post(
  '/:id/location',
  authenticate,
  requireRole('rider', 'admin'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const riderId = String(req.params.id);
      if (req.user!.role === 'rider' && req.user!.sub !== riderId) {
        throw Errors.forbidden('Riders can only update their own location');
      }

      const { lat, lng } = locationSchema.parse(req.body);
      const nowIso = new Date().toISOString();

      // Single Redis pipeline: zero Postgres writes per location ping
      const pipeline = redis.pipeline();
      pipeline.geoadd(REDIS_KEYS.ridersGeo, lng, lat, riderId);
      pipeline.set(REDIS_KEYS.riderHeartbeat(riderId), '1', 'EX', env.riderHeartbeatTtlSeconds);
      pipeline.hset(REDIS_KEYS.riderMeta(riderId), {
        lat: String(lat),
        lng: String(lng),
        updated_at: nowIso,
      });
      await pipeline.exec();

      // Push live location + updated ETA to customers tracking this rider's active orders
      await publishRiderLocationToActiveOrders(riderId, lat, lng);

      res.json({
        rider_id: riderId,
        lat,
        lng,
        online: true,
        heartbeat_ttl_seconds: env.riderHeartbeatTtlSeconds,
        updated_at: nowIso,
      });
    } catch (err) {
      next(err);
    }
  }
);

// GET /api/riders/:id/offers (exact contract for automated tests)
ridersRouter.get(
  '/:id/offers',
  authenticate,
  requireRole('rider', 'admin'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const riderId = String(req.params.id);
      if (req.user!.role === 'rider' && req.user!.sub !== riderId) {
        throw Errors.forbidden('Riders can only view their own offers');
      }

      const offersRes = await query<{
        id: string;
        order_id: string;
        expires_at: string;
      }>(
        `SELECT id, order_id, expires_at
         FROM dispatch_offers
         WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > NOW()
         ORDER BY created_at ASC`,
        [riderId]
      );

      res.json({
        offers: offersRes.rows.map((o) => ({
          offer_id: o.id,
          order_id: o.order_id,
          expires_at: o.expires_at,
        })),
      });
    } catch (err) {
      next(err);
    }
  }
);

// POST /api/riders/:id/offers/:offerId/accept
ridersRouter.post(
  '/:id/offers/:offerId/accept',
  authenticate,
  requireRole('rider', 'admin'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const riderId = String(req.params.id);
      const offerId = String(req.params.offerId);

      if (req.user!.role === 'rider' && req.user!.sub !== riderId) {
        throw Errors.forbidden('Riders can only accept their own offers');
      }

      const accepted = await acceptOffer(riderId, offerId);
      res.json(accepted);
    } catch (err) {
      next(err);
    }
  }
);
