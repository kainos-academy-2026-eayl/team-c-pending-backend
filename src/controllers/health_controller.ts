import { type Request, type Response, Router } from 'express';
import { Pool } from 'pg';

const router = Router();
// Keep probe timeouts separate from business queries.
const readinessPool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 1,
  connectionTimeoutMillis: 1000,
  query_timeout: 1000,
  statement_timeout: 1000,
  idleTimeoutMillis: 1000,
  allowExitOnIdle: true,
});

readinessPool.on('error', () => {
  console.error('Database readiness connection failed');
});

router.get('/health', (_req: Request, res: Response) => {
  res.set('Cache-Control', 'no-store').status(200).json({ status: 'up' });
});

router.get('/health/ready', async (_req: Request, res: Response) => {
  res.set('Cache-Control', 'no-store');

  try {
    await readinessPool.query('SELECT 1');
    res.status(200).json({ status: 'ready', checks: { database: 'up' } });
  } catch {
    console.error('Database readiness check failed');
    res.status(503).json({ status: 'not_ready', checks: { database: 'down' } });
  }
});

export default router;
