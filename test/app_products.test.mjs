import { once } from 'node:events';
import { expect, test, vi } from 'vitest';
import { createApp } from '../src/app.ts';

vi.mock('../src/prisma_repo/product_repository.ts', () => ({
  ProductRepository: class {
    findMany() {
      return Promise.resolve([
        {
          productID: 1,
          name: 'Desk lamp',
          price: 24.5,
          description: 'Adjustable task light',
          category: 'lighting',
          quantity: 8,
          image: 'https://example.com/lamp.png',
        },
      ]);
    }
  },
}));

test('createApp mounts the product router at /products', async () => {
  const app = createApp();
  const server = app.listen(0, '127.0.0.1');

  try {
    await once(server, 'listening');
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/products`,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([
      {
        productID: 1,
        name: 'Desk lamp',
        price: 24.5,
        description: 'Adjustable task light',
        category: 'lighting',
        quantity: 8,
        image: 'https://example.com/lamp.png',
      },
    ]);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

test.each([
  ['live Stripe key', { STRIPE_SECRET_KEY: 'sk_live_not_allowed' }],
  ['invalid webhook secret', { STRIPE_WEBHOOK_SECRET: 'invalid' }],
  ['remote frontend', { STRIPE_FRONTEND_ORIGIN: 'https://example.com' }],
  [
    'frontend URL with a path',
    { STRIPE_FRONTEND_ORIGIN: 'http://localhost:3001/path' },
  ],
  [
    'remote database',
    { DATABASE_URL: 'postgresql://test:test@example.com:5432/test' },
  ],
  [
    'database host override',
    {
      DATABASE_URL:
        'postgresql://test:test@localhost:5432/test?host=example.com',
    },
  ],
])('Stripe checkout refuses a %s', (_name, overrides) => {
  const env = {
    STRIPE_CHECKOUT_ENABLED: 'true',
    STRIPE_SECRET_KEY: 'sk_test_local',
    STRIPE_WEBHOOK_SECRET: 'whsec_local',
    STRIPE_FRONTEND_ORIGIN: 'http://localhost:3001',
    DATABASE_URL: 'postgresql://test:test@localhost:5432/test',
    ...overrides,
  };
  try {
    for (const [key, value] of Object.entries(env)) {
      vi.stubEnv(key, value);
    }
    expect(() => createApp()).toThrow();
  } finally {
    vi.unstubAllEnvs();
  }
});

test('Stripe checkout can be enabled only with local test configuration', async () => {
  const env = {
    STRIPE_CHECKOUT_ENABLED: 'true',
    STRIPE_SECRET_KEY: 'rk_test_local',
    STRIPE_WEBHOOK_SECRET: 'whsec_local',
    STRIPE_FRONTEND_ORIGIN: 'http://localhost:3001',
    DATABASE_URL: 'postgresql://test:test@127.0.0.1:5432/test',
  };
  try {
    for (const [key, value] of Object.entries(env)) {
      vi.stubEnv(key, value);
    }
    const app = createApp();
    const server = app.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const base = `http://127.0.0.1:${server.address().port}`;
      const checkout = await fetch(`${base}/stripe/checkout`, {
        method: 'POST',
      });
      expect(checkout.status).toBe(401);
      const webhook = await fetch(`${base}/stripe/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(webhook.status).toBe(400);
    } finally {
      await new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  } finally {
    vi.unstubAllEnvs();
  }
});
