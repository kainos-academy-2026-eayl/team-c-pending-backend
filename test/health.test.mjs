import { once } from 'node:events';
import { createServer } from 'node:net';
import express from 'express';
import { Pool } from 'pg';
import { expect, test, vi } from 'vitest';
import { createApp } from '../src/app.ts';
import 'dotenv/config';

test('createApp falls back when JWT_SECRET is unset', () => {
  vi.stubEnv('JWT_SECRET', undefined);

  try {
    expect(createApp().locals.loginService).toBeDefined();
  } finally {
    vi.unstubAllEnvs();
  }
});

test('createApp wires the customer service and registration router', async () => {
  const app = createApp();
  expect(app.locals.customerService).toBeDefined();
  const server = app.listen(0, '127.0.0.1');

  try {
    await once(server, 'listening');
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/register`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      },
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: 'Invalid registration request',
    });
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

test('GET /health returns an uncached liveness response without authentication', async () => {
  const server = createApp().listen(0, '127.0.0.1');

  try {
    await once(server, 'listening');
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/health`,
    );
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toMatch(/^application\/json/);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(body).toEqual({ status: 'up' });
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

test.each([
  {
    available: true,
    status: 200,
    body: { status: 'ready', checks: { database: 'up' } },
  },
  {
    available: false,
    status: 503,
    body: { status: 'not_ready', checks: { database: 'down' } },
  },
])(
  'GET /health/ready returns $status when database availability is $available',
  async ({ available, status, body }) => {
    const query = vi.spyOn(Pool.prototype, 'query');
    if (available) {
      query.mockResolvedValue({ rows: [{ '?column?': 1 }] });
    } else {
      query.mockRejectedValue(
        new Error('Database connection failed: private details'),
      );
    }
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const server = createApp().listen(0, '127.0.0.1');

    try {
      await once(server, 'listening');
      const url = `http://127.0.0.1:${server.address().port}`;
      const response = await fetch(`${url}/health/ready`);
      expect(response.status).toBe(status);
      expect(response.headers.get('content-type')).toMatch(
        /^application\/json/,
      );
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual(body);
      expect(query).toHaveBeenCalledExactlyOnceWith('SELECT 1');
      if (!available) {
        expect(log).toHaveBeenCalledWith('Database readiness check failed');
      }

      const liveness = await fetch(`${url}/health`);
      expect(liveness.status).toBe(200);
      expect(await liveness.json()).toEqual({ status: 'up' });
      expect(query).toHaveBeenCalledTimes(1);
    } finally {
      query.mockRestore();
      log.mockRestore();
      await new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  },
);

test('background database pool errors are logged without exposing connection details', async () => {
  const query = vi
    .spyOn(Pool.prototype, 'query')
    .mockResolvedValue({ rows: [] });
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const server = createApp().listen(0, '127.0.0.1');

  try {
    await once(server, 'listening');
    const url = `http://127.0.0.1:${server.address().port}/health/ready`;
    const initial = await fetch(url);
    expect(initial.status).toBe(200);
    await initial.json();

    const pool = query.mock.contexts[0];
    expect(() =>
      pool.emit('error', new Error('private connection details')),
    ).not.toThrow();
    expect(log).toHaveBeenCalledExactlyOnceWith(
      'Database readiness connection failed',
    );

    const response = await fetch(url);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: 'ready',
      checks: { database: 'up' },
    });
  } finally {
    query.mockRestore();
    log.mockRestore();
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

test('database readiness times out when a database accepts TCP but never responds', async () => {
  const sockets = new Set();
  const database = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  database.listen(0, '127.0.0.1');
  await once(database, 'listening');

  vi.stubEnv(
    'DATABASE_URL',
    `postgresql://test:test@127.0.0.1:${database.address().port}/test?sslmode=disable`,
  );
  vi.resetModules();
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const { default: router } = await import(
    '../src/controllers/health_controller.ts'
  );
  const app = express();
  app.use(router);
  const server = app.listen(0, '127.0.0.1');

  try {
    await once(server, 'listening');
    const url = `http://127.0.0.1:${server.address().port}`;
    const started = performance.now();
    const response = await fetch(`${url}/health/ready`);
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body).toEqual({ status: 'not_ready', checks: { database: 'down' } });
    const elapsed = performance.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(900);
    expect(elapsed).toBeLessThan(2500);
    expect(log).toHaveBeenCalledWith('Database readiness check failed');

    const liveness = await fetch(`${url}/health`);
    expect(liveness.status).toBe(200);
    expect(await liveness.json()).toEqual({ status: 'up' });
  } finally {
    vi.unstubAllEnvs();
    log.mockRestore();
    for (const socket of sockets) socket.destroy();
    await Promise.all([
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
      new Promise((resolve, reject) => {
        database.close((error) => (error ? reject(error) : resolve()));
      }),
    ]);
  }
});
