import { once } from 'node:events';
import { expect, test, vi } from 'vitest';
import { createApp } from '../src/app.ts';
import logger from '../src/lib/logger.ts';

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

test('createApp leaves Google sign-in disabled when no configuration is set', () => {
  try {
    vi.stubEnv('GOOGLE_CLIENT_ID', undefined);
    vi.stubEnv('GOOGLE_CLIENT_SECRET', undefined);
    vi.stubEnv('GOOGLE_REDIRECT_URI', undefined);

    expect(createApp().locals.googleAuthService).toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
  }
});

test.each([
  ['client ID', { GOOGLE_CLIENT_ID: 'client-id' }],
  ['client secret', { GOOGLE_CLIENT_SECRET: 'client-secret' }],
  ['redirect URI', { GOOGLE_REDIRECT_URI: 'http://localhost/callback' }],
])(
  'createApp rejects incomplete Google configuration: %s',
  (_name, partial) => {
    try {
      vi.stubEnv('GOOGLE_CLIENT_ID', undefined);
      vi.stubEnv('GOOGLE_CLIENT_SECRET', undefined);
      vi.stubEnv('GOOGLE_REDIRECT_URI', undefined);
      for (const [key, value] of Object.entries(partial)) {
        vi.stubEnv(key, value);
      }

      expect(() => createApp()).toThrow(
        'Google sign-in requires GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, and GOOGLE_REDIRECT_URI',
      );
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

test('createApp enables Google sign-in when all required configuration is present', () => {
  try {
    vi.stubEnv('GOOGLE_CLIENT_ID', 'client-id');
    vi.stubEnv('GOOGLE_CLIENT_SECRET', 'client-secret');
    vi.stubEnv('GOOGLE_REDIRECT_URI', 'http://localhost/callback');

    expect(createApp().locals.googleAuthService).toBeDefined();
  } finally {
    vi.unstubAllEnvs();
  }
});

test('malformed JSON is not audited while denied admin requests are', async () => {
  const audit = vi.spyOn(logger, 'audit').mockImplementation(() => {});
  const app = createApp();
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const url = `http://127.0.0.1:${server.address().port}`;
    const malformed = await fetch(`${url}/products`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{',
    });
    expect(malformed.status).toBe(400);
    expect((await fetch(`${url}/orders/admin`)).status).toBe(401);
    expect(audit.mock.calls.map(([, event]) => event)).toEqual([
      {
        eventType: 'admin_audit',
        action: 'order.list',
        actorID: undefined,
        targetID: undefined,
        outcome: 'denied',
        statusCode: 401,
      },
    ]);
  } finally {
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    audit.mockRestore();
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
    STRIPE_CHECKOUT_MODE: 'local',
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

test('Stripe checkout remains available with local test configuration', async () => {
  const env = {
    STRIPE_CHECKOUT_ENABLED: 'true',
    STRIPE_CHECKOUT_MODE: 'local',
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

test.each([
  ['hosted sandbox', {}, true],
  ['live key', { STRIPE_SECRET_KEY: 'rk_live_not_allowed' }, false],
  ['unknown mode', { STRIPE_CHECKOUT_MODE: 'production' }, false],
  ['implicit local mode', { STRIPE_CHECKOUT_MODE: undefined }, false],
  ['missing pinned host', { STRIPE_DEV_DATABASE_HOST: undefined }, false],
  [
    'wrong pinned host',
    { STRIPE_DEV_DATABASE_HOST: 'other.postgres.database.azure.com' },
    false,
  ],
  [
    'HTTP frontend',
    { STRIPE_FRONTEND_ORIGIN: 'http://shop.example.test' },
    false,
  ],
  [
    'frontend path',
    { STRIPE_FRONTEND_ORIGIN: 'https://shop.example.test/path' },
    false,
  ],
  [
    'frontend credentials',
    { STRIPE_FRONTEND_ORIGIN: 'https://user:pass@shop.example.test' },
    false,
  ],
  ['invalid frontend URL', { STRIPE_FRONTEND_ORIGIN: 'not-a-url' }, false],
  ['invalid database URL', { DATABASE_URL: 'not-a-url' }, false],
  [
    'wrong database protocol',
    {
      DATABASE_URL:
        'https://test.postgres.database.azure.com/app?sslmode=verify-full',
    },
    false,
  ],
  [
    'unverified TLS',
    {
      DATABASE_URL:
        'postgresql://test:test@test.postgres.database.azure.com/app?sslmode=require',
    },
    false,
  ],
  [
    'conflicting TLS modes',
    {
      DATABASE_URL:
        'postgresql://test:test@test.postgres.database.azure.com/app?sslmode=verify-full&sslmode=disable',
    },
    false,
  ],
  [
    'host override',
    {
      DATABASE_URL:
        'postgresql://test:test@test.postgres.database.azure.com/app?sslmode=verify-full&host=other.test',
    },
    false,
  ],
  [
    'address override',
    {
      DATABASE_URL:
        'postgresql://test:test@test.postgres.database.azure.com/app?sslmode=verify-full&hostaddr=127.0.0.1',
    },
    false,
  ],
  [
    'local database in dev',
    {
      STRIPE_DEV_DATABASE_HOST: 'localhost',
      DATABASE_URL: 'postgresql://test:test@localhost/app?sslmode=verify-full',
    },
    false,
  ],
])('Stripe dev configuration: %s', (_name, overrides, accepted) => {
  const env = {
    STRIPE_CHECKOUT_ENABLED: 'true',
    STRIPE_CHECKOUT_MODE: 'dev',
    STRIPE_SECRET_KEY: 'rk_test_example',
    STRIPE_WEBHOOK_SECRET: 'whsec_example',
    STRIPE_FRONTEND_ORIGIN: 'https://shop.example.test',
    STRIPE_DEV_DATABASE_HOST: 'test.postgres.database.azure.com',
    DATABASE_URL:
      'postgresql://test:test@test.postgres.database.azure.com/app?sslmode=verify-full',
    ...overrides,
  };
  try {
    for (const [key, value] of Object.entries(env)) {
      vi.stubEnv(key, value);
    }
    if (accepted) {
      expect(createApp().locals.stripeCheckoutService).toBeDefined();
    } else {
      expect(() => createApp()).toThrow();
    }
  } finally {
    vi.unstubAllEnvs();
  }
});
