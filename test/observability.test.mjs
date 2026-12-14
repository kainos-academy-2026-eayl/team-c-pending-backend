import { once } from 'node:events';
import express from 'express';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const insights = vi.hoisted(() => {
  vi.stubEnv('LOG_LEVEL', 'info');
  const client = {
    commonProperties: {},
    trackTrace: vi.fn(),
    flush: vi.fn().mockResolvedValue(undefined),
  };
  const configuration = {
    setAutoCollectConsole: vi.fn().mockReturnThis(),
    setAutoCollectExceptions: vi.fn().mockReturnThis(),
  };
  return {
    defaultClient: client,
    setup: vi.fn().mockReturnValue(configuration),
    start: vi.fn(),
  };
});

vi.mock('applicationinsights', () => ({ default: insights }));

let appInsightsModule;
let logger;
let flushLogger;
let correlationIdMiddleware;

beforeEach(async () => {
  vi.resetModules();
  appInsightsModule = await import('../src/lib/app_insights.ts');
  ({ default: logger, flushLogger } = await import('../src/lib/logger.ts'));
  ({ correlationIdMiddleware } = await import(
    '../src/middleware/correlation_id.ts'
  ));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

test('flushes the console logger after writing a message', async () => {
  logger.info('before shutdown');

  await expect(flushLogger()).resolves.toBeUndefined();
});

test('reports a console stream flush error', async () => {
  const error = new Error('console flush failed');
  const write = process.stderr.write.bind(process.stderr);
  const spy = vi
    .spyOn(process.stderr, 'write')
    .mockImplementation((chunk, ...args) => {
      if (chunk === '') {
        const callback = args.find((arg) => typeof arg === 'function');
        callback(error);
        return true;
      }
      return write(chunk, ...args);
    });

  try {
    await expect(flushLogger()).rejects.toThrow('console flush failed');
  } finally {
    spy.mockRestore();
  }
});

test('does not send or flush telemetry without a connection string', async () => {
  vi.stubEnv('APPLICATIONINSIGHTS_CONNECTION_STRING', '');
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});

  appInsightsModule.initializeApplicationInsights();
  logger.info('local-only message');

  expect(warning).toHaveBeenCalled();
  expect(insights.setup).not.toHaveBeenCalled();
  expect(insights.defaultClient.trackTrace).not.toHaveBeenCalled();
  await appInsightsModule.flushApplicationInsights();
  expect(insights.defaultClient.flush).not.toHaveBeenCalled();
  warning.mockRestore();
});

test('reports initialization errors and continues local logging', () => {
  vi.stubEnv('APPLICATIONINSIGHTS_CONNECTION_STRING', 'test-connection-string');
  const error = new Error('initialization failed');
  insights.setup.mockImplementationOnce(() => {
    throw error;
  });
  const report = vi.spyOn(console, 'error').mockImplementation(() => {});

  appInsightsModule.initializeApplicationInsights();
  logger.info('still available locally');

  expect(report).toHaveBeenCalledWith(
    'Failed to initialize Application Insights:',
    error,
  );
  expect(insights.defaultClient.trackTrace).not.toHaveBeenCalled();
  report.mockRestore();
});

test('sends structured logs with isolated IDs for overlapping requests', async () => {
  vi.stubEnv('APPLICATIONINSIGHTS_CONNECTION_STRING', 'test-connection-string');
  appInsightsModule.initializeApplicationInsights();

  const app = express();
  app.use(correlationIdMiddleware);

  const waiting = [];
  app.get('/test', async (req, res) => {
    await new Promise((resolve) => {
      waiting.push(resolve);
      if (waiting.length === 2) {
        for (const release of waiting) release();
      }
    });
    logger.error('request finished', { request: req.query.request });
    res.sendStatus(200);
  });

  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const url = `http://127.0.0.1:${server.address().port}/test`;
    const [first, second] = await Promise.all([
      fetch(`${url}?request=first`, {
        headers: { 'X-Correlation-ID': 'first-id' },
      }),
      fetch(`${url}?request=second`, {
        headers: { 'X-Correlation-ID': 'second-id' },
      }),
    ]);

    expect(first.headers.get('X-Correlation-ID')).toBe('first-id');
    expect(second.headers.get('X-Correlation-ID')).toBe('second-id');
    const finished = insights.defaultClient.trackTrace.mock.calls
      .map(([trace]) => trace)
      .filter((trace) => trace.message === 'request finished');
    expect(finished).toHaveLength(2);
    expect(finished).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          severity: 'Error',
          properties: expect.objectContaining({
            request: 'first',
            correlationId: 'first-id',
            level: 'error',
            service: 'team-c-pending-backend',
          }),
        }),
        expect.objectContaining({
          severity: 'Error',
          properties: expect.objectContaining({
            request: 'second',
            correlationId: 'second-id',
          }),
        }),
      ]),
    );
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

test('generates a correlation ID when the request has none', async () => {
  const app = express();
  app.use(correlationIdMiddleware);
  app.get('/test', (_req, res) => res.sendStatus(200));
  const server = app.listen(0, '127.0.0.1');

  try {
    await once(server, 'listening');
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/test`,
    );
    expect(response.headers.get('X-Correlation-ID')).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

test('labels telemetry as development when NODE_ENV is unset', () => {
  vi.stubEnv('APPLICATIONINSIGHTS_CONNECTION_STRING', 'test-connection-string');
  vi.stubEnv('NODE_ENV', '');

  appInsightsModule.initializeApplicationInsights();

  expect(insights.defaultClient.commonProperties.environment).toBe(
    'development',
  );
});

test('filters low-severity logs and maps warnings to telemetry severity', () => {
  vi.stubEnv('APPLICATIONINSIGHTS_CONNECTION_STRING', 'test-connection-string');
  appInsightsModule.initializeApplicationInsights();

  logger.warn('warning');
  logger.http('http');
  logger.verbose('verbose');
  logger.debug('debug');
  logger.silly('silly');

  expect(insights.defaultClient.trackTrace).toHaveBeenCalledOnce();
  expect(insights.defaultClient.trackTrace).toHaveBeenCalledWith(
    expect.objectContaining({
      message: 'warning',
      severity: 'Warning',
      properties: expect.objectContaining({ level: 'warn' }),
    }),
  );
});

test('reports telemetry errors without stopping local logging', () => {
  vi.stubEnv('APPLICATIONINSIGHTS_CONNECTION_STRING', 'test-connection-string');
  appInsightsModule.initializeApplicationInsights();

  const error = new Error('telemetry failed');
  insights.defaultClient.trackTrace.mockImplementationOnce(() => {
    throw error;
  });
  const report = vi.spyOn(console, 'error').mockImplementation(() => {});

  logger.error('first message');
  logger.info('next message');

  expect(report).toHaveBeenCalledWith(
    'Failed to send logs to Application Insights:',
    error,
  );
  expect(insights.defaultClient.trackTrace).toHaveBeenCalledTimes(2);
  report.mockRestore();
});

test('pre-service audit failures retain the request correlation ID', async () => {
  vi.stubEnv('APPLICATIONINSIGHTS_CONNECTION_STRING', 'test-connection-string');
  appInsightsModule.initializeApplicationInsights();
  const { auditRequest } = await import('../src/lib/audit.ts');
  const app = express();
  app.use(correlationIdMiddleware);
  app.post('/products', auditRequest('product.create'), (_req, res) =>
    res.sendStatus(400),
  );
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/products`,
      {
        method: 'POST',
        headers: { 'X-Correlation-ID': 'audit-request' },
      },
    );
    expect(response.status).toBe(400);
    expect(insights.defaultClient.trackTrace).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Admin action',
        properties: expect.objectContaining({
          action: 'product.create',
          correlationId: 'audit-request',
          outcome: 'failure',
        }),
      }),
    );
  } finally {
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

test('flushes Application Insights after sending logs', async () => {
  vi.stubEnv('APPLICATIONINSIGHTS_CONNECTION_STRING', 'test-connection-string');
  appInsightsModule.initializeApplicationInsights();
  logger.info('final message');

  await appInsightsModule.flushApplicationInsights();

  expect(insights.defaultClient.trackTrace).toHaveBeenCalledWith(
    expect.objectContaining({ message: 'final message' }),
  );
  expect(insights.defaultClient.flush).toHaveBeenCalledOnce();
  expect(
    insights.defaultClient.trackTrace.mock.invocationCallOrder[0],
  ).toBeLessThan(insights.defaultClient.flush.mock.invocationCallOrder[0]);
});
