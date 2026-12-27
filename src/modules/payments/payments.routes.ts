import crypto from 'crypto';
import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { withTransaction } from '../../config/db';
import { env } from '../../config/env';
import { Errors } from '../../utils/errors';

export const paymentsRouter = Router();

const MAX_WEBHOOK_AGE_SECONDS = 300; // 5-minute replay window

const webhookSchema = z.object({
  id: z.string().min(1),
  type: z.string().min(1),
  data: z.object({
    order_id: z.string().uuid(),
    amount: z.number().min(0),
  }),
});

function parseSignatureHeader(header: string): { timestamp: number; v1: string } | null {
  const parts = header.split(',').map((p) => p.trim());
  let tVal: string | undefined;
  let v1Val: string | undefined;

  for (const part of parts) {
    const [k, v] = part.split('=');
    if (k === 't') tVal = v;
    if (k === 'v1') v1Val = v;
  }

  if (!tVal || !v1Val) return null;
  const timestamp = Number(tVal);
  if (!Number.isFinite(timestamp)) return null;

  return { timestamp, v1: v1Val };
}

function verifyHmacSignature(rawBody: string, header: string, secret: string): void {
  const parsed = parseSignatureHeader(header);
  if (!parsed) {
    throw Errors.unauthorized('Malformed X-Signature header');
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - parsed.timestamp) > MAX_WEBHOOK_AGE_SECONDS) {
    throw Errors.unauthorized('Webhook timestamp outside allowed replay window');
  }

  const signedPayload = `${parsed.timestamp}.${rawBody}`;
  const expectedHex = crypto.createHmac('sha256', secret).update(signedPayload).digest('hex');

  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const providedBuf = Buffer.from(parsed.v1, 'hex');

  if (
    expectedBuf.length !== providedBuf.length ||
    !crypto.timingSafeEqual(expectedBuf, providedBuf)
  ) {
    throw Errors.unauthorized('Invalid webhook signature');
  }
}

// POST /api/payments/webhook
paymentsRouter.post('/webhook', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const signatureHeader = req.header('X-Signature');
    if (!signatureHeader) {
      throw Errors.unauthorized('Missing X-Signature header');
    }

    const rawBody = req.rawBody ? req.rawBody.toString('utf8') : JSON.stringify(req.body);
    verifyHmacSignature(rawBody, signatureHeader, env.webhookSecret);

    const event = webhookSchema.parse(req.body);

    const outcome = await withTransaction(async (client) => {
      // Idempotency guard: ignore duplicate event IDs
      const insertedEvent = await client.query<{ event_id: string }>(
        `INSERT INTO processed_webhooks (event_id, event_type, order_id)
         VALUES ($1, $2, $3)
         ON CONFLICT (event_id) DO NOTHING
         RETURNING event_id`,
        [event.id, event.type, event.data.order_id]
      );

      if (insertedEvent.rows.length === 0) {
        return { duplicate: true, orderId: event.data.order_id };
      }

      const orderRes = await client.query<{ id: string; payment_status: string }>(
        `SELECT id, payment_status FROM orders WHERE id = $1 FOR UPDATE`,
        [event.data.order_id]
      );
      if (orderRes.rows.length === 0) {
        throw Errors.notFound('Order referenced by payment webhook not found');
      }

      if (event.type === 'payment.succeeded') {
        await client.query(
          `UPDATE orders
           SET payment_status = 'PAID', updated_at = NOW()
           WHERE id = $1`,
          [event.data.order_id]
        );
      } else if (event.type === 'payment.failed') {
        await client.query(
          `UPDATE orders
           SET payment_status = 'FAILED', updated_at = NOW()
           WHERE id = $1`,
          [event.data.order_id]
        );
      }

      return { duplicate: false, orderId: event.data.order_id };
    });

    res.status(200).json({
      received: true,
      duplicate: outcome.duplicate,
      order_id: outcome.orderId,
    });
  } catch (err) {
    next(err);
  }
});
