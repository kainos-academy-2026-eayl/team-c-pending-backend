import 'dotenv/config';
import { createApp } from './app';
import {
  flushApplicationInsights,
  initializeApplicationInsights,
} from './lib/app_insights';
import { flushLogger } from './lib/logger';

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

// Register new controllers / middleware here!

// app.use('/', ...)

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
