import { initDb } from './config/db';
import { startDispatchWorker } from './modules/dispatch/dispatch.worker';

async function run() {
  await initDb();
  const worker = startDispatchWorker();
  console.log('[worker] Standalone BullMQ dispatch worker running...');

  const shutdown = async () => {
    await worker.close();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

run().catch((err) => {
  console.error('[worker] Fatal error:', err);
  process.exit(1);
});
