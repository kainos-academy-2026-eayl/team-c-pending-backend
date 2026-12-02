import 'dotenv/config';
import { createApp } from './app';
import {
  flushApplicationInsights,
  initializeApplicationInsights,
} from './lib/app_insights';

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

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    server.close(() => {
      flushApplicationInsights().then(
        () => process.exit(0),
        (error: unknown) => {
          console.error('Failed to flush Application Insights:', error);
          process.exit(1);
        },
      );
    });
  });
}
