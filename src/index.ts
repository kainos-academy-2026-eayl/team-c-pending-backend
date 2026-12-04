import 'dotenv/config';
import { createApp } from './app';
import {
  flushApplicationInsights,
  initializeApplicationInsights,
} from './lib/app_insights';
import logger, { flushLogger } from './lib/logger';
import { isHighErrorRate } from './monitoring/errorRate';
import { getRecentRequests } from './monitoring/requestLogged';

// Initialize Application Insights FIRST (before anything else)
initializeApplicationInsights();

if (!process.env.PORT) {
  throw new Error('PORT environment variable is not set');
}

const HOST = '0.0.0.0';
const PORT = Number(process.env.PORT);

if (!Number.isInteger(PORT) || PORT < 0 || PORT > 65535) {
  throw new Error(`Invalid PORT: ${process.env.PORT}`);
}

const app = createApp();

const stripeCheckoutService = app.locals?.stripeCheckoutService;
if (stripeCheckoutService) {
  let reconciling = false;
  const reconcile = async () => {
    if (reconciling) return;
    reconciling = true;
    try {
      await stripeCheckoutService.reconcile();
    } catch (error) {
      logger.error('Failed to start Stripe checkout reconciliation', {
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      reconciling = false;
    }
  };
  void reconcile();
  setInterval(() => void reconcile(), 60 * 1000);
}

// Check error rate every minute
setInterval(() => {
  const recentRequests = getRecentRequests();

  if (isHighErrorRate(recentRequests, Date.now())) {
    logger.error(
      `[ALERT] High error rate detected! ${recentRequests.length} recent requests, ${recentRequests.filter((r) => r.status === null || r.status >= 500).length} failed`,
    );
  }
}, 60 * 1000);

// Keep everything below this comment at the bottom of the file
const server = app.listen(PORT, HOST, () => {
  console.log(`Listening on http://${HOST}:${PORT}`);
});

async function shutdown(): Promise<void> {
  let exitCode = 0;
  try {
    await flushApplicationInsights();
  } catch (error) {
    console.error('Failed to flush Application Insights:', error);
    exitCode = 1;
  }

  try {
    await flushLogger();
  } catch (error) {
    console.error('Failed to flush logger:', error);
    exitCode = 1;
  }

  process.exit(exitCode);
}

let shuttingDown = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    server.close(() => {
      void shutdown();
    });
  });
}
