import { once } from 'node:events';
import express from 'express';
import { expect, test, vi } from 'vitest';
import registrationRouter from '../src/controllers/registration_controller.ts';
import { Prisma } from '../src/generated/prisma/client.ts';

async function withRegistrationServer(customerService, run) {
  const app = express();
  app.use(express.json());
  app.locals.customerService = customerService;
  app.locals.loginService = {
    issueToken: vi.fn().mockReturnValue('signed-token'),
  };
  app.use(registrationRouter);
  const errorHandler = vi.fn((_error, _req, res, _next) => {
    res.status(500).json({ error: 'Internal server error' });
  });
  app.use(errorHandler);
  const server = app.listen(0, '127.0.0.1');

  try {
    await once(server, 'listening');
    await run(`http://127.0.0.1:${server.address().port}`, errorHandler);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

test('registration rejects invalid request bodies', async () => {
  const customerService = { create: vi.fn() };

  await withRegistrationServer(customerService, async (url) => {
    const response = await fetch(`${url}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        firstName: 'Test',
        lastName: 'Customer',
        email: 'invalid',
        password: '',
      }),
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: 'Invalid registration request',
    });
    expect(customerService.create).not.toHaveBeenCalled();
  });
});

test('registration does not expose an email availability endpoint', async () => {
  await withRegistrationServer({}, async (url) => {
    const response = await fetch(`${url}/register/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'test@example.com' }),
    });
    expect(response.status).toBe(404);
  });
});

test('registration creates a customer without returning an access token', async () => {
  const customerService = {
    create: vi.fn().mockResolvedValue({
      customerID: 1,
      firstName: 'Test',
      lastName: 'Customer',
      email: 'test@example.com',
      password: 'hashed-password',
    }),
  };

  await withRegistrationServer(customerService, async (url) => {
    const response = await fetch(`${url}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        firstName: ' Test ',
        lastName: 'Customer',
        email: 'test@example.com',
        password: 'Submitted-password1',
      }),
    });

    expect(response.status).toBe(202);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      message: 'If registration can be completed, you can sign in.',
    });
    expect(customerService.create).toHaveBeenCalledExactlyOnceWith({
      firstName: 'Test',
      lastName: 'Customer',
      email: 'test@example.com',
      password: 'Submitted-password1',
    });
  });
});

test.each([
  ['legacy', { target: ['email'] }],
  [
    'PostgreSQL adapter',
    {
      driverAdapterError: {
        cause: {
          kind: 'UniqueConstraintViolation',
          constraint: { index: 'Customer_email_key' },
        },
      },
    },
  ],
])(
  'registration returns the same neutral response for an existing email (%s)',
  async (_label, meta) => {
    const duplicateError = new Prisma.PrismaClientKnownRequestError(
      'Unique constraint failed',
      {
        code: 'P2002',
        clientVersion: '7.10.1',
        meta,
      },
    );
    const customerService = {
      create: vi.fn().mockRejectedValue(duplicateError),
    };

    await withRegistrationServer(customerService, async (url) => {
      const response = await fetch(`${url}/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          firstName: 'Test',
          lastName: 'Customer',
          email: 'test@example.com',
          password: 'Submitted-password1',
        }),
      });

      expect(response.status).toBe(202);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({
        message: 'If registration can be completed, you can sign in.',
      });
    });
  },
);

test.each([
  ['an unexpected error', new Error('Database unavailable')],
  [
    'a non-duplicate Prisma error',
    new Prisma.PrismaClientKnownRequestError('Operation timed out', {
      code: 'P2024',
      clientVersion: '7.10.1',
    }),
  ],
  [
    'a different unique constraint violation',
    new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
      code: 'P2002',
      clientVersion: '7.10.1',
      meta: { target: ['customerID'] },
    }),
  ],
])(
  'registration forwards %s to error handling',
  async (_description, error) => {
    const customerService = {
      create: vi.fn().mockRejectedValue(error),
    };

    await withRegistrationServer(customerService, async (url, errorHandler) => {
      const response = await fetch(`${url}/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          firstName: 'Test',
          lastName: 'Customer',
          email: 'test@example.com',
          password: 'Submitted-password1',
        }),
      });

      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: 'Internal server error' });
      expect(errorHandler).toHaveBeenCalledExactlyOnceWith(
        error,
        expect.anything(),
        expect.anything(),
        expect.any(Function),
      );
    });
  },
);
