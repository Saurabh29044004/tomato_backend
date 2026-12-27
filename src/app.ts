import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import swaggerUi from 'swagger-ui-express';
import { query } from './config/db';
import { redis } from './config/redis';
import { openApiSpec } from './docs/openapi';
import { errorHandler } from './middlewares/errorHandler';
import { rateLimit } from './middlewares/rateLimit';
import { authRouter } from './modules/auth/auth.routes';
import { evalRouter } from './modules/eval/eval.routes';
import { ordersRouter } from './modules/orders/orders.routes';
import { paymentsRouter } from './modules/payments/payments.routes';
import { ridersRouter } from './modules/riders/riders.routes';
import { supportRouter } from './modules/support/support.routes';
import { trackingRouter } from './modules/tracking/tracking.routes';

export function createApp() {
  const app = express();

  app.use(helmet({ contentSecurityPolicy: false }));
  app.use(cors());

  // Preserve exact raw body buffer for HMAC-SHA256 webhook verification
  app.use(
    express.json({
      limit: '1mb',
      verify: (req, _res, buf) => {
        (req as express.Request).rawBody = buf;
      },
    })
  );

  // Health check
  app.get('/health', async (_req, res) => {
    try {
      await query('SELECT 1');
      const pong = await redis.ping();
      res.json({ status: 'ok', postgres: 'connected', redis: pong });
    } catch (err) {
      res.status(503).json({
        status: 'degraded',
        error: (err as Error).message,
      });
    }
  });

  // OpenAPI documentation
  app.get('/docs/openapi.json', (_req, res) => {
    res.json(openApiSpec);
  });
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec));

  // Public landing check (works cleanly in incognito browser)
  app.get('/', (_req, res) => {
    res.json({
      service: 'Tomato Delivery Backend',
      status: 'running',
      docs: '/docs',
      health: '/health',
    });
  });

  // Routes (with generous rate limits on public/support routes so load tests pass cleanly)
  app.use('/api/auth', rateLimit({ windowSeconds: 60, maxRequests: 120, keyPrefix: 'auth' }), authRouter);
  app.use('/api/orders', ordersRouter);
  app.use('/api/orders', trackingRouter);
  app.use('/api/riders', ridersRouter);
  app.use('/api/payments', paymentsRouter);
  app.use(
    '/api/support',
    rateLimit({ windowSeconds: 60, maxRequests: 60, keyPrefix: 'support' }),
    supportRouter
  );
  app.use('/api/eval', evalRouter);

  // 404 fallback in consistent error format
  app.use((_req, res) => {
    res.status(404).json({
      error: {
        code: 'NOT_FOUND',
        message: 'Endpoint not found',
      },
    });
  });

  app.use(errorHandler);
  return app;
}
