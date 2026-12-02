import 'dotenv/config';
import { createApp } from './app';
import { isHighErrorRate } from './monitoring/errorRate';
import { getRecentRequests } from './monitoring/requestLogged';

if (!process.env.PORT) {
  throw new Error('PORT environment variable is not set');
}

const HOST = '0.0.0.0';
const PORT = Number(process.env.PORT);

if (!Number.isInteger(PORT) || PORT < 0 || PORT > 65535) {
  throw new Error(`Invalid PORT: ${process.env.PORT}`);
}

const app = createApp();

// Check error rate every minute
setInterval(() => {
  const recentRequests = getRecentRequests();

  if (isHighErrorRate(recentRequests, Date.now())) {
    console.error(
      `[ALERT] High error rate detected! ${recentRequests.length} recent requests, ${recentRequests.filter((r) => r.status === null || r.status >= 500).length} failed`,
    );
  }
}, 60 * 1000);

// Keep everything below this comment at the bottom of the file
const server = app.listen(PORT, HOST, () => {
  console.log(`Listening on http://${HOST}:${PORT}`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
}
