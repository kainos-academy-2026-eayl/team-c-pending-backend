import { once } from 'node:events';
import express from 'express';
import { expect, test, vi } from 'vitest';
import { createCustomerRouter } from '../src/controllers/customer_controller.ts';
import logger from '../src/lib/logger.ts';
import { CustomerHasActiveStripeCheckoutError } from '../src/prisma_repo/customer_repository.ts';
import { AuthorizationError } from '../src/services/authorization_service.ts';
import { CustomerService } from '../src/services/customer_service.ts';

async function withServer(customerService, run) {
  const app = express();
  app.use(express.json());
  app.locals.loginService = {
    getCustomerIDFromToken: vi.fn().mockImplementation(async (token) => {
      if (token === 'non-admin-token') return 2;
      return 1;
    }),
  };
  app.locals.basketService = {};
  app.use('/customers', createCustomerRouter(customerService));
  app.use((error, _req, res, _next) => {
    res.status(500).json({ error: error.message });
  });
  const server = app.listen(0, '127.0.0.1');

  try {
    await once(server, 'listening');
    await run(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

test('GET /customers returns only public customer fields', async () => {
  const customer = {
    customerID: 1,
    firstName: 'Test',
    lastName: 'Customer',
    email: 'test@example.com',
    password: 'stored-password-hash',
  };
  const service = { findAll: vi.fn().mockResolvedValue([customer]) };

  await withServer(service, async (url) => {
    const response = await fetch(`${url}/customers`, {
      headers: { Authorization: 'Bearer test-admin-token' },
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([
      {
        customerID: 1,
        firstName: 'Test',
        lastName: 'Customer',
        email: 'test@example.com',
      },
    ]);
    expect(service.findAll).toHaveBeenCalledOnce();
  });
});

test('POST /customers preserves the existing creation response', async () => {
  const data = {
    firstName: 'Test',
    lastName: 'Customer',
    email: 'test@example.com',
    password: 'submitted-password',
  };
  const service = {
    createForAdmin: vi.fn().mockResolvedValue({ customerID: 1, ...data }),
  };

  await withServer(service, async (url) => {
    const response = await fetch(`${url}/customers`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-admin-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(data),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toBe('All okay');
    expect(service.createForAdmin).toHaveBeenCalledExactlyOnceWith(data, 1);
  });
});

test('PATCH /customers/:customerID updates customer details', async () => {
  const changes = {
    firstName: 'Updated',
    lastName: 'Customer',
    email: 'updated@example.com',
  };
  const customer = { customerID: 1, ...changes, role: 'customer' };
  const service = { update: vi.fn().mockResolvedValue(customer) };

  await withServer(service, async (url) => {
    const response = await fetch(`${url}/customers/1`, {
      method: 'PATCH',
      headers: {
        Authorization: 'Bearer test-admin-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(changes),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(customer);
    expect(service.update).toHaveBeenCalledExactlyOnceWith(1, changes, 1);
  });
});

test.each([
  ['/customers/not-a-number', { firstName: 'Updated' }],
  ['/customers/1', {}],
])('PATCH %s rejects invalid customer updates', async (path, body) => {
  const service = { update: vi.fn() };

  await withServer(service, async (url) => {
    const response = await fetch(`${url}${path}`, {
      method: 'PATCH',
      headers: {
        Authorization: ['Bearer', 'admin-token'].join(' '),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: expect.stringMatching(/^Invalid customer/),
      issues: expect.any(Array),
    });
    expect(service.update).not.toHaveBeenCalled();
  });
});

test.each(['GET', 'POST'])(
  '%s /customers forwards service failures to Express',
  async (method) => {
    const error = new Error('Database unavailable');
    const service = {
      findAll: vi.fn().mockRejectedValue(error),
      createForAdmin: vi.fn().mockRejectedValue(error),
    };

    await withServer(service, async (url) => {
      const response = await fetch(`${url}/customers`, {
        method,
        headers: { Authorization: 'Bearer test-admin-token' },
        ...(method === 'POST'
          ? {
              headers: {
                Authorization: 'Bearer test-admin-token',
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                firstname: 'Test',
                lastname: 'Customer',
                email: 'test@example.com',
                password: 'submitted-password',
              }),
            }
          : {}),
      });

      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: 'Database unavailable' });
    });
  },
);

test('GET /customers rejects users without admin access', async () => {
  const service = {
    findAll: vi.fn().mockRejectedValue(new AuthorizationError()),
  };

  await withServer(service, async (url) => {
    const missingToken = await fetch(`${url}/customers`);
    expect(missingToken.status).toBe(401);

    const customerToken = await fetch(`${url}/customers`, {
      headers: { Authorization: 'Bearer non-admin-token' },
    });
    expect(customerToken.status).toBe(403);
    expect(service.findAll).toHaveBeenCalledExactlyOnceWith(2);
  });
});

test('GET /customers accepts admin roles regardless of capitalization', async () => {
  const service = { findAll: vi.fn().mockResolvedValue([]) };

  await withServer(service, async (url) => {
    const response = await fetch(`${url}/customers`, {
      headers: { Authorization: 'Bearer capital-admin-token' },
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([]);
    expect(service.findAll).toHaveBeenCalledOnce();
  });
});

test('customer deletion is blocked while a Stripe checkout is active', async () => {
  const error = new CustomerHasActiveStripeCheckoutError();
  const service = { delete: vi.fn().mockRejectedValue(error) };
  await withServer(service, async (url) => {
    const response = await fetch(`${url}/customers/1`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer test-admin-token' },
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: error.message });
  });
});

test('customer update enforces service ownership and current admin role', async () => {
  const repository = {
    findByID: vi.fn(async (id) => ({
      customerID: id,
      role: id === 1 ? 'admin' : 'customer',
    })),
    update: vi.fn(async (customerID, data) => ({
      customerID,
      ...data,
      role: 'customer',
    })),
  };
  await withServer(new CustomerService(repository), async (url) => {
    const update = (id, token) =>
      fetch(`${url}/customers/${id}`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ firstName: 'Updated' }),
      });

    expect((await update(2, 'non-admin-token')).status).toBe(200);
    expect((await update(2, 'admin-token')).status).toBe(200);
    expect((await update(1, 'non-admin-token')).status).toBe(403);
    expect(repository.update).toHaveBeenCalledTimes(2);
  });
});

test('audits admin request failures before service execution without duplicating service events', async () => {
  const audit = vi.spyOn(logger, 'audit').mockImplementation(() => {});
  const repository = {
    findByID: vi.fn(async (id) => ({
      customerID: id,
      role: id === 1 ? 'admin' : 'customer',
    })),
    findMany: vi.fn().mockResolvedValue([]),
    update: vi.fn().mockResolvedValue({
      customerID: 2,
      firstName: 'Updated',
      role: 'customer',
    }),
  };
  try {
    await withServer(new CustomerService(repository), async (url) => {
      expect((await fetch(`${url}/customers`)).status).toBe(401);
      expect(
        (
          await fetch(`${url}/customers`, {
            headers: { Authorization: 'Bearer admin-token' },
          })
        ).status,
      ).toBe(200);
      const patch = (id, token, body) =>
        fetch(`${url}/customers/${id}`, {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        });
      expect((await patch(2, 'admin-token', {})).status).toBe(400);
      expect((await patch(2, 'non-admin-token', {})).status).toBe(400);
      expect(
        (await patch(2, 'admin-token', { firstName: 'Updated' })).status,
      ).toBe(200);
      expect(
        (await patch(1, 'non-admin-token', { firstName: 'Updated' })).status,
      ).toBe(403);
    });
    expect(audit.mock.calls.map(([, event]) => event)).toEqual([
      {
        eventType: 'admin_audit',
        action: 'customer.list',
        actorID: undefined,
        targetID: undefined,
        outcome: 'denied',
        statusCode: 401,
      },
      {
        eventType: 'admin_audit',
        action: 'customer.list',
        actorID: 1,
        outcome: 'success',
      },
      {
        eventType: 'admin_audit',
        action: 'customer.update',
        actorID: 1,
        targetID: 2,
        outcome: 'failure',
        statusCode: 400,
      },
      {
        eventType: 'admin_audit',
        action: 'customer.update',
        actorID: 1,
        targetID: 2,
        outcome: 'success',
      },
      {
        eventType: 'admin_audit',
        action: 'customer.update',
        actorID: 2,
        targetID: 1,
        outcome: 'denied',
      },
    ]);
  } finally {
    audit.mockRestore();
  }
});
