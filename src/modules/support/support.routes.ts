import { Router, Request, Response, NextFunction } from 'express';
import { FunctionDeclaration, GoogleGenAI, Type } from '@google/genai';

// import { GoogleGenAI, Type } from '@google/genai';
import { z } from 'zod';
import { query } from '../../config/db';
import { env } from '../../config/env';
import { authenticate } from '../../middlewares/auth';
import { Errors } from '../../utils/errors';
import { buildTrackingSnapshot } from '../tracking/tracking.service';

export const supportRouter = Router();

const askSchema = z.object({
  order_id: z.string().uuid(),
  question: z.string().min(2).max(500),
});

type DelayCategory =
  | 'ON_TIME'
  | 'PAYMENT_PENDING'
  | 'RESTAURANT_PREP_DELAY'
  | 'NO_RIDER_AVAILABLE'
  | 'TRANSIT_DELAY'
  | 'CANCELLED';

interface OrderToolSnapshot {
  order_id: string;
  status: string;
  payment_status: string;
  rider_id: string | null;
  eta_minutes: number | null;
  rider_location: { lat: number; lng: number } | null;
  minutes_since_placed: number;
  minutes_since_ready: number | null;
  pending_offers: number;
  expired_offers: number;
  cancellation_reason: string | null;
}

/**
 * Tool 1: Fetches grounded real-time order + dispatch + tracking state from DB & Redis.
 */
async function toolGetOrderDetails(orderId: string): Promise<OrderToolSnapshot | null> {
  const res = await query<{
    id: string;
    status: string;
    payment_status: string;
    rider_id: string | null;
    placed_at: string;
    ready_at: string | null;
    cancellation_reason: string | null;
    pending_offers: string;
    expired_offers: string;
  }>(
    `SELECT o.id, o.status, o.payment_status, o.rider_id, o.placed_at, o.ready_at,
            o.cancellation_reason,
            (SELECT COUNT(*)::text FROM dispatch_offers d WHERE d.order_id = o.id AND d.status = 'PENDING') AS pending_offers,
            (SELECT COUNT(*)::text FROM dispatch_offers d WHERE d.order_id = o.id AND d.status = 'EXPIRED') AS expired_offers
     FROM orders o
     WHERE o.id = $1`,
    [orderId]
  );

  const row = res.rows[0];
  if (!row) return null;

  const tracking = await buildTrackingSnapshot(orderId);
  const now = Date.now();
  const minutesSincePlaced = Math.max(
    0,
    Math.round((now - new Date(row.placed_at).getTime()) / 60000)
  );
  const minutesSinceReady = row.ready_at
    ? Math.max(0, Math.round((now - new Date(row.ready_at).getTime()) / 60000))
    : null;

  return {
    order_id: row.id,
    status: row.status,
    payment_status: row.payment_status,
    rider_id: row.rider_id,
    eta_minutes: tracking?.eta_minutes ?? null,
    rider_location: tracking?.rider_location ?? null,
    minutes_since_placed: minutesSincePlaced,
    minutes_since_ready: minutesSinceReady,
    pending_offers: Number(row.pending_offers),
    expired_offers: Number(row.expired_offers),
    cancellation_reason: row.cancellation_reason,
  };
}

/**
 * Tool 2: Classifies delay reason from real order data and persists it for ops analytics.
 */
async function toolClassifyAndLogDelay(
  orderId: string,
  reasonCategory: DelayCategory,
  summary: string
): Promise<{ logged: boolean; reason_category: DelayCategory }> {
  await query(
    `INSERT INTO support_delay_logs (order_id, reason_category, summary)
     VALUES ($1, $2, $3)`,
    [orderId, reasonCategory, summary]
  );
  return { logged: true, reason_category: reasonCategory };
}

function deterministicDelayReason(snap: OrderToolSnapshot): {
  category: DelayCategory;
  summary: string;
} {
  if (snap.status === 'CANCELLED') {
    return {
      category: 'CANCELLED',
      summary: snap.cancellation_reason || 'Order was cancelled',
    };
  }
  if (snap.status === 'PLACED' && snap.payment_status !== 'PAID') {
    return {
      category: 'PAYMENT_PENDING',
      summary: 'Awaiting payment confirmation before restaurant acceptance',
    };
  }
  if (snap.status === 'READY' && !snap.rider_id) {
    return {
      category: 'NO_RIDER_AVAILABLE',
      summary: `Food is ready (${snap.minutes_since_ready ?? 0} min ago); waiting for a nearby rider to accept (${snap.expired_offers} expired offers)`,
    };
  }
  if ((snap.status === 'ACCEPTED' || snap.status === 'PLACED') && snap.minutes_since_placed >= 15) {
    return {
      category: 'RESTAURANT_PREP_DELAY',
      summary: `Order has been in ${snap.status} for ${snap.minutes_since_placed} minutes`,
    };
  }
  if (snap.status === 'PICKED_UP' && (snap.eta_minutes ?? 0) > 25) {
    return {
      category: 'TRANSIT_DELAY',
      summary: `Rider is en route with an estimated ${snap.eta_minutes} minutes remaining`,
    };
  }
  return {
    category: 'ON_TIME',
    summary: `Order is currently ${snap.status} and progressing normally`,
  };
}

function buildGroundedFallbackAnswer(
  snap: OrderToolSnapshot,
  delay: { category: DelayCategory; summary: string }
): string {
  const etaPart =
    snap.eta_minutes !== null && snap.status !== 'DELIVERED' && snap.status !== 'CANCELLED'
      ? ` Estimated delivery time is about ${snap.eta_minutes} minute(s).`
      : '';
  const riderPart = snap.rider_id
    ? ` Rider ${snap.rider_id} is assigned to your order.`
    : ' No rider has been assigned yet.';

  return `Your order ${snap.order_id} is currently ${snap.status} (payment: ${snap.payment_status}).${riderPart}${etaPart} Ops status: ${delay.summary}.`;
}

// POST /api/support/ask
supportRouter.post('/ask', authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { order_id, question } = askSchema.parse(req.body);

    // Ownership check before invoking tools
    const ownerRes = await query<{ customer_id: string; restaurant_id: string; rider_id: string | null }>(
      `SELECT customer_id, restaurant_id, rider_id FROM orders WHERE id = $1`,
      [order_id]
    );
    const owner = ownerRes.rows[0];
    if (!owner) {
      throw Errors.notFound('Order not found');
    }

    const user = req.user!;
    if (
      user.role !== 'admin' &&
      owner.customer_id !== user.sub &&
      owner.restaurant_id !== user.sub &&
      owner.rider_id !== user.sub
    ) {
      throw Errors.forbidden('You can only ask support about your own order');
    }

    const toolsUsed: string[] = [];
    let snapshot: OrderToolSnapshot | null = null;
    let delayCategory: DelayCategory = 'ON_TIME';

    // If GEMINI_API_KEY is configured, run genuine Gemini function-calling loop
    if (env.geminiApiKey) {
      try {
        const ai = new GoogleGenAI({ apiKey: env.geminiApiKey });
        const functionDeclarations:FunctionDeclaration[] = [
          {
            name: 'get_order_details',
            description: 'Fetches real-time order status, payment status, assigned rider, and ETA from the database.',
            parameters: {
              type: Type.OBJECT,
              properties: {
                order_id: { type: Type.STRING, description: 'UUID of the order' },
              },
              required: ['order_id'],
            },
          },
          {
            name: 'classify_and_log_delay',
            description: 'Classifies the order delay reason for operations and logs it to the database.',
            parameters: {
              type: Type.OBJECT,
              properties: {
                order_id: { type: Type.STRING },
                reason_category: {
                  type: Type.STRING,
                  enum: [
                    'ON_TIME',
                    'PAYMENT_PENDING',
                    'RESTAURANT_PREP_DELAY',
                    'NO_RIDER_AVAILABLE',
                    'TRANSIT_DELAY',
                    'CANCELLED',
                  ],
                },
                summary: { type: Type.STRING },
              },
              required: ['order_id', 'reason_category', 'summary'],
            },
          },
        ];

        const systemInstruction =
          'You are Tomato customer support. You MUST call get_order_details first before answering. ' +
          'NEVER invent or guess an order status, rider, or ETA. Always call classify_and_log_delay to record the delay category for ops. ' +
          'Keep your final reply concise, warm, and strictly grounded in tool output.';

        const contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> = [
          {
            role: 'user',
            parts: [{ text: `Order ID: ${order_id}
Customer question: ${question}` }],
          },
        ];

        for (let turn = 0; turn < 4; turn++) {
          const response = await ai.models.generateContent({
            model: env.geminiModel,
            contents,
            config: {
              systemInstruction,
              tools: [{ functionDeclarations}],
            },
          });

          const calls = response.functionCalls;
          if (!calls || calls.length === 0) {
            const finalText = response.text?.trim();
            if (finalText && snapshot) {
              res.json({
                order_id,
                answer: finalText,
                status: snapshot.status,
                eta_minutes: snapshot.eta_minutes,
                delay_classification: delayCategory,
                tools_called: toolsUsed,
              });
              return;
            }
            break;
          }

          contents.push({
            role: 'model',
            parts: calls.map((c) => ({ functionCall: c })),
          });

          const toolResponseParts: Array<Record<string, unknown>> = [];
          for (const call of calls) {
            toolsUsed.push(call.name || 'unknown');
            if (call.name === 'get_order_details') {
              snapshot = await toolGetOrderDetails(order_id);
              toolResponseParts.push({
                functionResponse: {
                  name: 'get_order_details',
                  response: { result: snapshot },
                },
              });
            } else if (call.name === 'classify_and_log_delay') {
              const args = (call.args || {}) as {
                reason_category?: DelayCategory;
                summary?: string;
              };
              delayCategory = args.reason_category || 'ON_TIME';
              const logged = await toolClassifyAndLogDelay(
                order_id,
                delayCategory,
                args.summary || 'Classified by AI support'
              );
              toolResponseParts.push({
                functionResponse: {
                  name: 'classify_and_log_delay',
                  response: { result: logged },
                },
              });
            }
          }

          contents.push({ role: 'user', parts: toolResponseParts });
        }
      } catch (aiErr) {
        console.warn('[support] Gemini call failed, using grounded tool fallback:', (aiErr as Error).message);
      }
    }

    // Grounded deterministic tool-execution path (runs when GEMINI_API_KEY is unset or unavailable)
    if (!snapshot) {
      snapshot = await toolGetOrderDetails(order_id);
      toolsUsed.push('get_order_details');
    }
    if (!snapshot) {
      throw Errors.notFound('Order not found');
    }

    const delay = deterministicDelayReason(snapshot);
    delayCategory = delay.category;
    if (!toolsUsed.includes('classify_and_log_delay')) {
      await toolClassifyAndLogDelay(order_id, delay.category, delay.summary);
      toolsUsed.push('classify_and_log_delay');
    }

    res.json({
      order_id,
      answer: buildGroundedFallbackAnswer(snapshot, delay),
      status: snapshot.status,
      eta_minutes: snapshot.eta_minutes,
      delay_classification: delayCategory,
      tools_called: toolsUsed,
    });
  } catch (err) {
    next(err);
  }
});
