import { Worker } from 'bullmq';
import { createApp } from './app';
import { initDb, pool } from './config/db';
import { env } from './config/env';
import { redis, redisPub } from './config/redis';
import { dispatchQueue } from './modules/dispatch/dispatch.queue';
import { startDispatchWorker } from './modules/dispatch/dispatch.worker';

async function bootstrap() {
  await initDb();
  console.log('[db] PostgreSQL schema initialized');

  let worker: Worker | null = null;
  if (env.runEmbeddedWorker) {
    worker = startDispatchWorker();
    console.log('[worker] Embedded BullMQ dispatch worker started');
  }

  const app = createApp();
  const server = app.listen(env.port, () => {
    console.log(`[server] Tomato API running on http://localhost:${env.port}`);
    console.log(`[docs] OpenAPI Swagger UI at http://localhost:${env.port}/docs`);
  });

  const shutdown = async (signal: string) => {
    console.log(`[server] Received ${signal}, shutting down gracefully...`);
    server.close();
    if (worker) await worker.close();
    await dispatchQueue.close();
    await redis.quit();
    await redisPub.quit();
    await pool.end();
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

bootstrap().catch((err) => {
  console.error('[fatal] Failed to start server:', err);
  process.exit(1);
});
