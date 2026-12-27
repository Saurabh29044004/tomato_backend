import dotenv from 'dotenv';

dotenv.config();

export const env = {
  port: Number(process.env.PORT || 3000),
  nodeEnv: process.env.NODE_ENV || 'development',
  databaseUrl: process.env.DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/tomato',
  redisUrl: process.env.REDIS_URL || 'redis://localhost:6379',
  jwtSecret: process.env.JWT_SECRET || 'tomato_dev_secret_change_in_prod',
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '24h',
  webhookSecret: process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test',
  enableEvalHooks: (process.env.ENABLE_EVAL_HOOKS || 'true').toLowerCase() === 'true',
  runEmbeddedWorker: (process.env.RUN_EMBEDDED_WORKER || 'true').toLowerCase() === 'true',
  dispatchSearchRadiusKm: Number(process.env.DISPATCH_SEARCH_RADIUS_KM || 10),
  offerTimeoutSeconds: Number(process.env.OFFER_TIMEOUT_SECONDS || 30),
  riderHeartbeatTtlSeconds: Number(process.env.RIDER_HEARTBEAT_TTL_SECONDS || 60),
  geminiApiKey: process.env.GEMINI_API_KEY || '',
  geminiModel: process.env.GEMINI_MODEL || 'gemini-2.5-flash',
};
