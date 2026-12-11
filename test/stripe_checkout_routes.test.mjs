import { once } from 'node:events';
import express from 'express';
import Stripe from 'stripe';
import { expect, test, vi } from 'vitest';
import {
  createStripeCheckoutRouter,
  createStripeWebhook,
} from '../src/controllers/stripe_checkout_controller.ts';
import { Prisma } from '../src/generated/prisma/client.ts';
import {
  OrderBasketEmptyError,
  OrderInsufficientStockError,
  OrderProductsNotFoundError,
} from '../src/prisma_repo/order_repository.ts';

const checkoutID = '123e4567-e89b-42d3-a456-426614174000';
const auth = { Authorization: 'Bearer test-token' };

async function withCheckoutServer(service, run, customerID = 42) {
  const app = express();
  app.locals.loginService = {
    getCustomerIDFromToken: vi.fn().mockResolvedValue(customerID),
  };
  app.use('/checkout', createStripeCheckoutRouter(service));
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    await run(`http://127.0.0.1:${server.address().port}/checkout`);
  } finally {
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}

test('only accepts Stripe-signed webhook bodies', async () => {
  const stripe = new Stripe('test');
  const secret = `whsec_${'local-test-signature'}`;
  const service = { processEvent: vi.fn().mockResolvedValue(undefined) };
  const app = express();
  app.post(
    '/webhook',
    express.raw({ type: 'application/json' }),
    createStripeWebhook(stripe, secret, service),
  );
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const url = `http://127.0.0.1:${server.address().port}/webhook`;
    const payload = JSON.stringify({
      id: 'evt_test',
      type: 'checkout.session.completed',
      livemode: false,
      data: { object: {} },
    });
    const signature = stripe.webhooks.generateTestHeaderString({
      payload,
      secret,
    });
    const post = (body, header) =>
      fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Stripe-Signature': header,
        },
        body,
      });
    expect(
      (
        await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: payload,
        })
      ).status,
    ).toBe(400);
    expect((await post(`${payload} `, signature)).status).toBe(400);
    expect(service.processEvent).not.toHaveBeenCalled();
    expect((await post(payload, signature)).status).toBe(200);
    expect(service.processEvent).toHaveBeenCalledOnce();
  } finally {
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

test('checkout routes require a valid bearer token', async () => {
  const service = { create: vi.fn() };
  await withCheckoutServer(
    service,
    async (url) => {
      expect((await fetch(url, { method: 'POST' })).status).toBe(401);
      expect((await fetch(url, { method: 'POST', headers: auth })).status).toBe(
        401,
      );
      expect(service.create).not.toHaveBeenCalled();
    },
    null,
  );
});

test('checkout creation uses the authenticated customer', async () => {
  const service = {
    create: vi.fn().mockResolvedValue({
      url: 'https://checkout.stripe.com/test',
      checkoutID,
    }),
  };
  await withCheckoutServer(service, async (url) => {
    const response = await fetch(url, { method: 'POST', headers: auth });
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({
      url: 'https://checkout.stripe.com/test',
      checkoutID,
    });
    expect(service.create).toHaveBeenCalledExactlyOnceWith(42);
  });
});

test.each([
  [new OrderBasketEmptyError(), 400, { error: 'Basket is empty' }],
  [
    new OrderInsufficientStockError([7]),
    409,
    { error: 'Insufficient stock', productIDs: [7] },
  ],
  [
    new OrderProductsNotFoundError([7]),
    400,
    { error: 'Order contains unknown products' },
  ],
  [
    new Prisma.PrismaClientKnownRequestError('Conflict', {
      code: 'P2034',
      clientVersion: 'test',
    }),
    409,
    { error: 'Checkout conflicted; please retry' },
  ],
  [
    new Prisma.PrismaClientKnownRequestError('Database constraint failed', {
      code: 'P2003',
      clientVersion: 'test',
    }),
    503,
    { error: 'Unable to start checkout; please retry' },
  ],
  [
    new Error('Stripe unavailable'),
    503,
    { error: 'Unable to start checkout; please retry' },
  ],
  [
    'Unexpected failure',
    503,
    { error: 'Unable to start checkout; please retry' },
  ],
])(
  'checkout creation maps %s to a safe response',
  async (error, status, body) => {
    const service = { create: vi.fn().mockRejectedValue(error) };
    await withCheckoutServer(service, async (url) => {
      const response = await fetch(url, { method: 'POST', headers: auth });
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual(body);
    });
  },
);

test('status and cancellation only access the authenticated customer checkout', async () => {
  const service = {
    getForCustomer: vi.fn().mockResolvedValue(null),
    cancellationToken: vi.fn().mockReturnValue('test-return-token'),
    cancel: vi.fn().mockResolvedValue('cancelled'),
  };
  await withCheckoutServer(service, async (url) => {
    for (const [path, method] of [
      ['/not-a-uuid', 'GET'],
      ['/not-a-uuid/cancel', 'POST'],
      ['/not-a-uuid/resume', 'POST'],
    ]) {
      expect(
        (await fetch(`${url}${path}`, { method, headers: auth })).status,
      ).toBe(400);
    }
    expect(service.getForCustomer).not.toHaveBeenCalled();

    expect(
      (await fetch(`${url}/${checkoutID}`, { headers: auth })).status,
    ).toBe(404);
    expect(
      (
        await fetch(`${url}/${checkoutID}/cancel`, {
          method: 'POST',
          headers: auth,
        })
      ).status,
    ).toBe(404);
    expect(service.getForCustomer).toHaveBeenCalledWith(checkoutID, 42);
    expect(
      (
        await fetch(`${url}/${checkoutID}/resume`, {
          method: 'POST',
          headers: auth,
        })
      ).status,
    ).toBe(404);
    expect(service.cancel).not.toHaveBeenCalled();

    service.getForCustomer.mockResolvedValue({ state: 'paid', orderID: 8 });
    const status = await fetch(`${url}/${checkoutID}`, { headers: auth });
    expect(await status.json()).toEqual({
      state: 'paid',
      orderID: 8,
      cancelToken: 'test-return-token',
      unavailableItems: false,
    });
    expect(service.cancellationToken).toHaveBeenCalledExactlyOnceWith(
      checkoutID,
    );
    expect(
      (
        await fetch(`${url}/${checkoutID}/cancel`, {
          method: 'POST',
          headers: auth,
        })
      ).status,
    ).toBe(409);
    expect(service.cancel).not.toHaveBeenCalled();

    service.getForCustomer.mockResolvedValue({ state: 'open', orderID: 8 });
    expect(
      (
        await fetch(`${url}/${checkoutID}/cancel`, {
          method: 'POST',
          headers: auth,
        })
      ).status,
    ).toBe(204);
    expect(service.cancel).toHaveBeenCalledExactlyOnceWith(checkoutID, 42);
  });
});

test('cancelled checkout status reports a currently hidden item', async () => {
  const service = {
    getForCustomer: vi.fn().mockResolvedValue({
      state: 'cancelled',
      orderID: 8,
      order: { orderItems: [{ product: { hide: true } }] },
    }),
    cancellationToken: vi.fn().mockReturnValue('test-return-token'),
  };
  await withCheckoutServer(service, async (url) => {
    const response = await fetch(`${url}/${checkoutID}`, { headers: auth });
    expect(await response.json()).toMatchObject({ unavailableItems: true });
  });
});

test.each(['paid', 'processing'])(
  'cancellation reports a raced %s payment without claiming basket restoration',
  async (state) => {
    const service = {
      getForCustomer: vi.fn().mockResolvedValue({ state: 'open', orderID: 8 }),
      cancel: vi.fn().mockResolvedValue(state),
    };
    await withCheckoutServer(service, async (url) => {
      const response = await fetch(`${url}/${checkoutID}/cancel`, {
        method: 'POST',
        headers: auth,
      });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ state });
    });
  },
);

test.each([
  { url: 'https://checkout.stripe.com/test' },
  { state: 'cancelled' },
])(
  'resume returns the current session outcome %j for its owner',
  async (result) => {
    const service = {
      getForCustomer: vi.fn().mockResolvedValue({ state: 'open' }),
      resume: vi.fn().mockResolvedValue(result),
    };
    await withCheckoutServer(service, async (url) => {
      const response = await fetch(`${url}/${checkoutID}/resume`, {
        method: 'POST',
        headers: auth,
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(result);
      expect(service.resume).toHaveBeenCalledExactlyOnceWith(checkoutID, 42);
    });
  },
);

test.each([new Error('Stripe unavailable'), 'Unexpected failure'])(
  'resume failures surface without a success response',
  async (error) => {
    const service = {
      getForCustomer: vi.fn().mockResolvedValue({ state: 'open' }),
      resume: vi.fn().mockRejectedValue(error),
    };
    await withCheckoutServer(service, async (url) => {
      const response = await fetch(`${url}/${checkoutID}/resume`, {
        method: 'POST',
        headers: auth,
      });
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        error: 'Unable to resume checkout; please retry',
      });
    });
  },
);
