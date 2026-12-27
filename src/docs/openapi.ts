export const openApiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Delivery Backend API',
    version: '1.0.0',
    description:
      'High-throughput food delivery backend with RBAC, idempotent orders, Redis GEO rider tracking, BullMQ async dispatch with row-level locks, SSE live ETA, HMAC payment webhooks, and grounded AI support.',
  },
  servers: [{ url: '/' }],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
      },
    },
    schemas: {
      ErrorResponse: {
        type: 'object',
        properties: {
          error: {
            type: 'object',
            properties: {
              code: { type: 'string' },
              message: { type: 'string' },
              details: { type: 'object' },
            },
            required: ['code', 'message'],
          },
        },
      },
      Order: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          customer_id: { type: 'string', format: 'uuid' },
          restaurant_id: { type: 'string', format: 'uuid' },
          rider_id: { type: 'string', format: 'uuid', nullable: true },
          status: {
            type: 'string',
            enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
          },
          payment_status: { type: 'string', enum: ['PENDING', 'PAID', 'FAILED'] },
          total: { type: 'number' },
          surge_multiplier: { type: 'number' },
          delivery_lat: { type: 'number' },
          delivery_lng: { type: 'number' },
        },
        required: ['id', 'status', 'total'],
      },
    },
  },
  paths: {
    '/health': {
      get: {
        summary: 'Health check',
        responses: { '200': { description: 'Service is healthy' } },
      },
    },
    '/api/auth/register': {
      post: {
        summary: 'Register a new user (customer, restaurant, rider, admin)',
        responses: { '201': { description: 'User created and JWT issued' } },
      },
    },
    '/api/auth/login': {
      post: {
        summary: 'Login and obtain JWT',
        responses: { '200': { description: 'Authenticated' } },
      },
    },
    '/api/orders': {
      post: {
        summary: 'Create an order (idempotent via Idempotency-Key header)',
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'Idempotency-Key',
            in: 'header',
            required: true,
            schema: { type: 'string' },
          },
        ],
        responses: {
          '201': { description: 'Order created' },
          '400': { description: 'Validation error' },
        },
      },
    },
    '/api/orders/{id}': {
      get: {
        summary: 'Fetch order details by ID',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'Order object' } },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        summary: 'Transition order state machine (PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED)',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': { description: 'Updated order' },
          '409': { description: 'Illegal state transition or unpaid order' },
        },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        summary: 'Live Server-Sent Events (SSE) stream of order status, rider coordinates, and ETA',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'text/event-stream' } },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        summary: 'Ingest rider GPS ping (Redis GEO + 60s heartbeat TTL)',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'Location updated' } },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        summary: 'List active pending dispatch offers for a rider',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'List of pending offers' } },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        summary: 'Atomically accept a dispatch offer within 30s timeout',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'offerId', in: 'path', required: true, schema: { type: 'string' } },
        ],
        responses: {
          '200': { description: 'Offer accepted and rider assigned' },
          '409': { description: 'Already assigned, expired, or rider at capacity' },
        },
      },
    },
    '/api/payments/webhook': {
      post: {
        summary: 'HMAC-SHA256 signed payment webhook (idempotent)',
        parameters: [
          {
            name: 'X-Signature',
            in: 'header',
            required: true,
            schema: { type: 'string', example: 't=1735000000,v1=<hex>' },
          },
        ],
        responses: {
          '200': { description: 'Webhook processed' },
          '401': { description: 'Invalid or replayed signature' },
        },
      },
    },
    '/api/support/ask': {
      post: {
        summary: 'Grounded AI support with DB/Redis tool calls and ops delay classification',
        security: [{ bearerAuth: [] }],
        responses: { '200': { description: 'Grounded support response' } },
      },
    },
    '/api/eval/actors': {
      post: {
        summary: 'Seed test riders, restaurants, and customers (enabled via ENABLE_EVAL_HOOKS)',
        responses: { '201': { description: 'Created actors with JWTs' } },
      },
    },
  },
};
