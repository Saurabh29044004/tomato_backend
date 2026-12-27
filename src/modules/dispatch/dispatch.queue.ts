import { Queue } from 'bullmq';
import { createRedisClient } from '../../config/redis';

export const DISPATCH_QUEUE_NAME = 'tomato-dispatch';

export interface DispatchOrderJob {
  orderId: string;
  attempt?: number;
}

export interface OfferTimeoutJob {
  offerId: string;
  orderId: string;
}

export const dispatchQueue = new Queue(DISPATCH_QUEUE_NAME, {
  connection: createRedisClient('bullmq-queue'),
  defaultJobOptions: {
    removeOnComplete: 500,
    removeOnFail: 500,
  },
});

export async function enqueueOrderDispatch(orderId: string, delayMs = 0, attempt = 1): Promise<void> {
  await dispatchQueue.add(
    'dispatch-order',
    { orderId, attempt } satisfies DispatchOrderJob,
    {
      delay: delayMs,
      jobId: `dispatch-${orderId}-${attempt}-${Date.now()}`,
    }
  );
}

export async function enqueueOfferTimeout(
  offerId: string,
  orderId: string,
  timeoutSeconds: number
): Promise<void> {
  await dispatchQueue.add(
    'offer-timeout',
    { offerId, orderId } satisfies OfferTimeoutJob,
    {
      delay: timeoutSeconds * 1000,
      jobId: `timeout-${offerId}`,
    }
  );
}
