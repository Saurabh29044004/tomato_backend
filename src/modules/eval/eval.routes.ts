import { Router, Request, Response, NextFunction } from 'express';
import bcrypt from 'bcryptjs';
import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';
import { withTransaction } from '../../config/db';
import { env } from '../../config/env';
import { redis, REDIS_KEYS } from '../../config/redis';
import { signToken } from '../../middlewares/auth';
import { Errors } from '../../utils/errors';

export const evalRouter = Router();

const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(500).default(0),
  restaurants: z.number().int().min(0).max(200).default(0),
  customers: z.number().int().min(0).max(500).default(0),
  near: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
  rider_capacity: z.number().int().min(1).max(10).default(2),
});

function jitter(base: number, maxDelta = 0.012): number {
  return Number((base + (Math.random() * 2 - 1) * maxDelta).toFixed(6));
}

// POST /api/eval/actors (exact test hook contract, gated by ENABLE_EVAL_HOOKS env flag)
evalRouter.post('/actors', async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (!env.enableEvalHooks) {
      throw Errors.notFound('Eval hooks are disabled on this deployment');
    }

    const input = evalActorsSchema.parse(req.body);
    const defaultHash = await bcrypt.hash('eval-pass-123', 4);
    const batchTag = uuidv4().slice(0, 8);

    const created = await withTransaction(async (client) => {
      const riders: Array<{ id: string; token: string; capacity: number; lat: number; lng: number }> = [];
      const restaurants: Array<{ id: string; token: string }> = [];
      const customers: Array<{ id: string; token: string }> = [];

      for (let i = 0; i < input.riders; i++) {
        const email = `rider-${batchTag}-${i}@eval.tomato.local`;
        const userRes = await client.query<{ id: string }>(
          `INSERT INTO users (email, password_hash, name, role)
           VALUES ($1, $2, $3, 'rider')
           RETURNING id`,
          [email, defaultHash, `Eval Rider ${i + 1}`]
        );
        const id = userRes.rows[0].id;
        await client.query(`INSERT INTO riders (id, capacity) VALUES ($1, $2)`, [
          id,
          input.rider_capacity,
        ]);
        riders.push({
          id,
          token: signToken({ sub: id, role: 'rider', email }),
          capacity: input.rider_capacity,
          lat: jitter(input.near.lat),
          lng: jitter(input.near.lng),
        });
      }

      for (let i = 0; i < input.restaurants; i++) {
        const email = `restaurant-${batchTag}-${i}@eval.tomato.local`;
        const userRes = await client.query<{ id: string }>(
          `INSERT INTO users (email, password_hash, name, role)
           VALUES ($1, $2, $3, 'restaurant')
           RETURNING id`,
          [email, defaultHash, `Eval Restaurant ${i + 1}`]
        );
        const id = userRes.rows[0].id;
        await client.query(
          `INSERT INTO restaurants (id, name, lat, lng) VALUES ($1, $2, $3, $4)`,
          [id, `Eval Restaurant ${i + 1}`, jitter(input.near.lat, 0.008), jitter(input.near.lng, 0.008)]
        );
        restaurants.push({
          id,
          token: signToken({ sub: id, role: 'restaurant', email }),
        });
      }

      for (let i = 0; i < input.customers; i++) {
        const email = `customer-${batchTag}-${i}@eval.tomato.local`;
        const userRes = await client.query<{ id: string }>(
          `INSERT INTO users (email, password_hash, name, role)
           VALUES ($1, $2, $3, 'customer')
           RETURNING id`,
          [email, defaultHash, `Eval Customer ${i + 1}`]
        );
        const id = userRes.rows[0].id;
        customers.push({
          id,
          token: signToken({ sub: id, role: 'customer', email }),
        });
      }

      return { riders, restaurants, customers };
    });

    // Seed initial Redis GEO + 60s heartbeat for created riders near `input.near`
    if (created.riders.length > 0) {
      const pipeline = redis.pipeline();
      const nowIso = new Date().toISOString();
      for (const r of created.riders) {
        pipeline.geoadd(REDIS_KEYS.ridersGeo, r.lng, r.lat, r.id);
        pipeline.set(REDIS_KEYS.riderHeartbeat(r.id), '1', 'EX', env.riderHeartbeatTtlSeconds);
        pipeline.hset(REDIS_KEYS.riderMeta(r.id), {
          lat: String(r.lat),
          lng: String(r.lng),
          updated_at: nowIso,
        });
      }
      await pipeline.exec();
    }

    res.status(201).json({
      riders: created.riders.map(({ id, token, capacity }) => ({ id, token, capacity })),
      restaurants: created.restaurants,
      customers: created.customers,
    });
  } catch (err) {
    next(err);
  }
});
