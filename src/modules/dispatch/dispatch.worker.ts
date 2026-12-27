import { Worker } from 'bullmq';
import { createRedisClient } from '../../config/redis';
import {
  DISPATCH_QUEUE_NAME,
  DispatchOrderJob,
  OfferTimeoutJob,
} from './dispatch.queue';
import { dispatchOrderToNearestRider, handleOfferTimeout } from './dispatch.service';

export function startDispatchWorker(): Worker {
  const worker = new Worker(
    DISPATCH_QUEUE_NAME,
    async (job) => {
      if (job.name === 'dispatch-order') {
        const { orderId, attempt } = job.data as DispatchOrderJob;
        await dispatchOrderToNearestRider(orderId, attempt ?? 1);
      } else if (job.name === 'offer-timeout') {
        const { offerId, orderId } = job.data as OfferTimeoutJob;
        await handleOfferTimeout(offerId, orderId);
      }
    },
    {
      connection: createRedisClient('bullmq-worker'),
      concurrency: 15,
    }
  );

  worker.on('failed', (job, err) => {
    console.error(`[dispatch-worker] job ${job?.id} (${job?.name}) failed:`, err.message);
  });

  return worker;
}
