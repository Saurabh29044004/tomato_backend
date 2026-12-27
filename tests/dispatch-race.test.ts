import crypto from 'crypto';
import { describe, it, expect } from 'vitest';

const BASE_URL = process.env.TEST_BASE_URL || 'http://localhost:3000';
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test';

async function api(path: string, init: RequestInit = {}) {
  const res = await fetch(`${BASE_URL}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

function signWebhook(rawBody: string, secret = WEBHOOK_SECRET, ts = Math.floor(Date.now() / 1000)) {
  const sig = crypto.createHmac('sha256', secret).update(`${ts}.${rawBody}`).digest('hex');
  return `t=${ts},v1=${sig}`;
}

describe('Tomato Backend Integration & Concurrency Suite', () => {
  it('prevents duplicate orders with the same Idempotency-Key and rejects unpaid ACCEPT', async () => {
    const actors = await api('/api/eval/actors', {
      method: 'POST',
      body: JSON.stringify({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2,
      }),
    });
    expect(actors.status).toBe(201);

    const customer = actors.body.customers[0];
    const restaurant = actors.body.restaurants[0];
    const idemKey = `idem-${Date.now()}-${Math.random()}`;

    const [first, second] = await Promise.all([
      api('/api/orders', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${customer.token}`,
          'Idempotency-Key': idemKey,
        },
        body: JSON.stringify({
          restaurant_id: restaurant.id,
          items: [{ name: 'Paneer Tikka', qty: 1, price: 320 }],
        }),
      }),
      api('/api/orders', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${customer.token}`,
          'Idempotency-Key': idemKey,
        },
        body: JSON.stringify({
          restaurant_id: restaurant.id,
          items: [{ name: 'Paneer Tikka', qty: 1, price: 320 }],
        }),
      }),
    ]);

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(first.body.id).toBe(second.body.id);

    // Accepting before payment webhook must fail with 409
    const prematureAccept = await api(`/api/orders/${first.body.id}/status`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${restaurant.token}` },
      body: JSON.stringify({ status: 'ACCEPTED' }),
    });
    expect(prematureAccept.status).toBe(409);

    // Forged webhook must fail with 401
    const payload = JSON.stringify({
      id: `evt_${Date.now()}`,
      type: 'payment.succeeded',
      data: { order_id: first.body.id, amount: first.body.total },
    });
    const forged = await api('/api/payments/webhook', {
      method: 'POST',
      headers: { 'X-Signature': signWebhook(payload, 'wrong_secret') },
      body: payload,
    });
    expect(forged.status).toBe(401);

    // Valid webhook succeeds and is idempotent on replay
    const validSig = signWebhook(payload);
    const paid1 = await api('/api/payments/webhook', {
      method: 'POST',
      headers: { 'X-Signature': validSig },
      body: payload,
    });
    const paid2 = await api('/api/payments/webhook', {
      method: 'POST',
      headers: { 'X-Signature': validSig },
      body: payload,
    });
    expect(paid1.status).toBe(200);
    expect(paid1.body.duplicate).toBe(false);
    expect(paid2.status).toBe(200);
    expect(paid2.body.duplicate).toBe(true);

    // Now restaurant can ACCEPT
    const accepted = await api(`/api/orders/${first.body.id}/status`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${restaurant.token}` },
      body: JSON.stringify({ status: 'ACCEPTED' }),
    });
    expect(accepted.status).toBe(200);
    expect(accepted.body.status).toBe('ACCEPTED');
  });

  it('prevents double assignment and respects rider capacity under concurrent accept races', async () => {
    const actors = await api('/api/eval/actors', {
      method: 'POST',
      body: JSON.stringify({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9352, lng: 77.6245 },
        rider_capacity: 1,
      }),
    });
    expect(actors.status).toBe(201);

    const rider = actors.body.riders[0];
    const restaurant = actors.body.restaurants[0];
    const customer = actors.body.customers[0];

    // Ping rider right next to the restaurant
    await api(`/api/riders/${rider.id}/location`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rider.token}` },
      body: JSON.stringify({ lat: 12.9352, lng: 77.6245 }),
    });

    // Create, pay, accept, and mark READY
    const orderRes = await api('/api/orders', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${customer.token}`,
        'Idempotency-Key': `race-${Date.now()}`,
      },
      body: JSON.stringify({
        restaurant_id: restaurant.id,
        items: [{ name: 'Biryani', qty: 1, price: 280 }],
      }),
    });
    const orderId = orderRes.body.id;

    const webhookBody = JSON.stringify({
      id: `evt_race_${Date.now()}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: orderRes.body.total },
    });
    await api('/api/payments/webhook', {
      method: 'POST',
      headers: { 'X-Signature': signWebhook(webhookBody) },
      body: webhookBody,
    });

    await api(`/api/orders/${orderId}/status`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${restaurant.token}` },
      body: JSON.stringify({ status: 'ACCEPTED' }),
    });
    await api(`/api/orders/${orderId}/status`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${restaurant.token}` },
      body: JSON.stringify({ status: 'READY' }),
    });

    // Poll briefly until BullMQ worker creates the offer
    let offerId: string | null = null;
    for (let i = 0; i < 20; i++) {
      const offersRes = await api(`/api/riders/${rider.id}/offers`, {
        headers: { Authorization: `Bearer ${rider.token}` },
      });
      const match = (offersRes.body.offers || []).find((o: { order_id: string }) => o.order_id === orderId);
      if (match) {
        offerId = match.offer_id;
        break;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    expect(offerId).not.toBeNull();

    // Fire 10 simultaneous accept requests for the exact same offer
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        api(`/api/riders/${rider.id}/offers/${offerId}/accept`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${rider.token}` },
        })
      )
    );

    const successes = results.filter((r) => r.status === 200);
    const conflicts = results.filter((r) => r.status === 409);

    expect(successes.length).toBe(1);
    expect(conflicts.length).toBe(9);
  });
});
