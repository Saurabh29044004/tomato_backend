import Redis from 'ioredis';
import { env } from './env';

export function createRedisClient(name = 'default'): Redis {
  const client = new Redis(env.redisUrl, {
    maxRetriesPerRequest: null, // required by BullMQ
    enableReadyCheck: false,
  });

  client.on('error', (err) => {
    console.error(`[redis:${name}] error:`, err.message);
  });

  return client;
}

export const redis = createRedisClient('main');
export const redisPub = createRedisClient('pub');

export const REDIS_KEYS = {
  ridersGeo: 'riders:geo',
  riderHeartbeat: (riderId: string) => `rider:heartbeat:${riderId}`,
  riderMeta: (riderId: string) => `rider:meta:${riderId}`,
  orderTrackChannel: (orderId: string) => `order:track:${orderId}`,
  rateLimit: (bucket: string) => `ratelimit:${bucket}`,
};
