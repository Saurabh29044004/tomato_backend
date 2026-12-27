import crypto from 'crypto';

const BASE_URL = process.env.SIM_BASE_URL || 'http://localhost:3000';
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const NUM_RIDERS = 100;
const NUM_RESTAURANTS = 15;
const NUM_CUSTOMERS = 50;
const NUM_ORDERS = 200;

async function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  const raw = JSON.stringify(body);
  const res = await fetch(`${BASE_URL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: raw,
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

async function get(path: string, token: string) {
  const res = await fetch(`${BASE_URL}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

function sign(rawBody: string) {
  const ts = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac('sha256', WEBHOOK_SECRET).update(`${ts}.${rawBody}`).digest('hex');
  return `t=${ts},v1=${sig}`;
}

async function main() {
  console.log(`[sim] Seeding ${NUM_RIDERS} riders, ${NUM_RESTAURANTS} restaurants, ${NUM_CUSTOMERS} customers...`);
  const seed = await post('/api/eval/actors', {
    riders: NUM_RIDERS,
    restaurants: NUM_RESTAURANTS,
    customers: NUM_CUSTOMERS,
    near: { lat: 12.9716, lng: 77.5946 },
    rider_capacity: 2,
  });

  if (seed.status !== 201) {
    throw new Error(`Failed to seed actors: ${JSON.stringify(seed)}`);
  }

  const { riders, restaurants, customers } = seed.body as {
    riders: Array<{ id: string; token: string; capacity: number }>;
    restaurants: Array<{ id: string; token: string }>;
    customers: Array<{ id: string; token: string }>;
  };

  // Start background rider movement & offer acceptance loop
  let acceptedCount = 0;
  let running = true;

  const riderLoop = setInterval(async () => {
    if (!running) return;
    await Promise.all(
      riders.map(async (r) => {
        const lat = 12.9716 + (Math.random() - 0.5) * 0.03;
        const lng = 77.5946 + (Math.random() - 0.5) * 0.03;
        await post(`/api/riders/${r.id}/location`, { lat, lng }, { Authorization: `Bearer ${r.token}` });

        const offers = await get(`/api/riders/${r.id}/offers`, r.token);
        for (const o of offers.body.offers || []) {
          const acc = await post(
            `/api/riders/${r.id}/offers/${o.offer_id}/accept`,
            {},
            { Authorization: `Bearer ${r.token}` }
          );
          if (acc.status === 200) {
            acceptedCount++;
          }
        }
      })
    );
  }, 2000);

  console.log(`[sim] Creating ${NUM_ORDERS} orders in batches...`);
  const orderIds: string[] = [];

  for (let i = 0; i < NUM_ORDERS; i += 20) {
    const batch = Array.from({ length: Math.min(20, NUM_ORDERS - i) }, async (_, idx) => {
      const n = i + idx;
      const customer = customers[n % customers.length];
      const restaurant = restaurants[n % restaurants.length];

      const created = await post(
        '/api/orders',
        {
          restaurant_id: restaurant.id,
          items: [{ name: `Dish #${n}`, qty: 1, price: 220 + (n % 5) * 30 }],
        },
        {
          Authorization: `Bearer ${customer.token}`,
          'Idempotency-Key': `sim-order-${Date.now()}-${n}`,
        }
      );

      if (created.status !== 201) return;
      const orderId = created.body.id as string;
      orderIds.push(orderId);

      // Pay via signed webhook
      const payload = {
        id: `sim_evt_${Date.now()}_${n}`,
        type: 'payment.succeeded',
        data: { order_id: orderId, amount: created.body.total },
      };
      const raw = JSON.stringify(payload);
      await fetch(`${BASE_URL}/api/payments/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Signature': sign(raw) },
        body: raw,
      });

      // Restaurant ACCEPTS -> marks READY (triggers BullMQ dispatch)
      await post(
        `/api/orders/${orderId}/status`,
        { status: 'ACCEPTED' },
        { Authorization: `Bearer ${restaurant.token}` }
      );
      await post(
        `/api/orders/${orderId}/status`,
        { status: 'READY' },
        { Authorization: `Bearer ${restaurant.token}` }
      );
    });

    await Promise.all(batch);
  }

  console.log(`[sim] All ${orderIds.length} orders marked READY. Waiting 12s for dispatch convergence...`);
  await new Promise((r) => setTimeout(r, 12000));

  running = false;
  clearInterval(riderLoop);
  console.log(`[sim] Done! Orders created: ${orderIds.length}, Offers accepted: ${acceptedCount}`);
}

main().catch((err) => {
  console.error('[sim] Error:', err);
  process.exit(1);
});
