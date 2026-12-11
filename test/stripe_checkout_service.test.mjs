import { createHmac } from 'node:crypto';
import Stripe from 'stripe';
import { expect, test, vi } from 'vitest';
import logger from '../src/lib/logger.ts';
import { StripeCheckoutService } from '../src/services/stripe_checkout_service.ts';

vi.mock('../src/lib/logger', () => ({
  default: { error: vi.fn(), warn: vi.fn() },
}));

const checkoutID = '123e4567-e89b-42d3-a456-426614174000';
const order = {
  date: new Date('2026-01-01T00:00:00Z'),
  orderItems: [{ unitPrice: 4.5, quantity: 2, product: { name: 'Test' } }],
};
const checkout = { id: checkoutID, sessionID: 'cs_test', state: 'open', order };
const creationParams = {
  mode: 'payment',
  cancel_url: `http://localhost:3001/checkout/cancel?checkout=${checkoutID}&token=${createHmac('sha256', 'test-cancellation-secret').update(`stripe-checkout-cancel:${checkoutID}`).digest('hex')}`,
};
const creatingCheckout = {
  ...checkout,
  state: 'creating',
  sessionID: null,
  creationParams,
  order: { ...order, date: new Date() },
};
const session = {
  id: 'cs_test',
  metadata: { checkoutID },
  livemode: false,
  currency: 'gbp',
  amount_total: 900,
  payment_status: 'paid',
  status: 'complete',
};

function setup() {
  const stripe = {
    checkout: {
      sessions: {
        create: vi.fn(),
        expire: vi.fn(),
        list: vi.fn(() => (async function* () {})()),
        retrieve: vi.fn().mockResolvedValue({
          ...session,
          status: 'open',
          payment_status: 'unpaid',
          url: 'https://checkout.stripe.com/test',
        }),
      },
    },
  };
  const orders = { createOrder: vi.fn().mockResolvedValue(order) };
  const checkouts = {
    attachSession: vi.fn().mockResolvedValue({ count: 1 }),
    saveCreationParams: vi.fn().mockResolvedValue({ count: 1 }),
    find: vi.fn().mockResolvedValue(checkout),
    findForCustomer: vi.fn(),
    findUnfinished: vi.fn().mockResolvedValue([]),
    finish: vi.fn().mockResolvedValue(true),
    markProcessing: vi.fn(),
  };
  const service = new StripeCheckoutService(
    stripe,
    orders,
    checkouts,
    'http://localhost:3001',
    'test-cancellation-secret',
  );
  return { stripe, orders, checkouts, service };
}

test('session creation rejects invalid prices without sending them to Stripe', async () => {
  const { stripe, orders, checkouts, service } = setup();
  orders.createOrder.mockResolvedValue({
    ...order,
    orderItems: [{ ...order.orderItems[0], unitPrice: 1.001 }],
  });
  await expect(service.create(42)).rejects.toThrow('invalid price');
  expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
  expect(checkouts.finish).toHaveBeenCalledWith(
    expect.any(String),
    null,
    'cancelled',
  );
});

test('an uncertain Stripe API failure retains the reservation', async () => {
  const { stripe, checkouts, service } = setup();
  stripe.checkout.sessions.create.mockRejectedValue(
    new Stripe.errors.StripeAPIError({
      message: 'Unavailable',
      statusCode: 503,
    }),
  );
  await expect(service.create(42)).rejects.toThrow('Unavailable');
  expect(checkouts.finish).not.toHaveBeenCalled();
});

test('checkout creation persists its parameters before contacting Stripe', async () => {
  const { stripe, orders, checkouts, service } = setup();
  stripe.checkout.sessions.create.mockResolvedValue({
    ...session,
    url: 'https://checkout.stripe.com/test',
  });
  await service.create(42);
  const id = orders.createOrder.mock.calls[0][1];
  const params = stripe.checkout.sessions.create.mock.calls[0][0];
  expect(checkouts.saveCreationParams).toHaveBeenCalledWith(id, params);
  expect(checkouts.saveCreationParams.mock.invocationCallOrder[0]).toBeLessThan(
    stripe.checkout.sessions.create.mock.invocationCallOrder[0],
  );
  expect(stripe.checkout.sessions.create).toHaveBeenCalledWith(params, {
    idempotencyKey: `checkout-${id}`,
  });
});

test('checkout creation never calls Stripe when parameters cannot be saved', async () => {
  const { stripe, checkouts, service } = setup();
  checkouts.saveCreationParams.mockRejectedValue(new Error('Database error'));
  await expect(service.create(42)).rejects.toThrow('Database error');
  expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
  expect(checkouts.finish).not.toHaveBeenCalled();
});

test('checkout creation never calls Stripe after losing its reservation', async () => {
  const { stripe, checkouts, service } = setup();
  checkouts.saveCreationParams.mockResolvedValue({ count: 0 });
  await expect(service.create(42)).rejects.toThrow('no longer available');
  expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
});

test('checkout creation rejects live or unusable Stripe sessions', async () => {
  const { stripe, checkouts, service } = setup();
  stripe.checkout.sessions.create.mockResolvedValue({
    ...session,
    livemode: true,
  });
  await expect(service.create(42)).rejects.toThrow(
    'invalid test checkout session',
  );
  expect(checkouts.attachSession).not.toHaveBeenCalled();
});

test('checkout status is looked up for the authenticated customer', async () => {
  const { checkouts, service } = setup();
  checkouts.findForCustomer.mockResolvedValue(checkout);
  await expect(service.getForCustomer(checkoutID, 42)).resolves.toBe(checkout);
  expect(checkouts.findForCustomer).toHaveBeenCalledExactlyOnceWith(
    checkoutID,
    42,
  );
});

test('product hiding expires an open checkout without changing its payment state first', async () => {
  const { stripe, checkouts, service } = setup();
  const expired = { ...session, status: 'expired', payment_status: 'unpaid' };
  stripe.checkout.sessions.expire.mockResolvedValue(expired);
  await expect(service.expireForProduct(checkoutID, 'cs_test')).resolves.toBe(
    expired,
  );
  expect(checkouts.finish).not.toHaveBeenCalled();
  await service.settleExpiredSession(expired);
  expect(checkouts.finish).toHaveBeenCalledWith(
    checkoutID,
    'cs_test',
    'cancelled',
  );
});

test('product hiding blocks an unpaid completed Stripe session', async () => {
  const { stripe, service } = setup();
  stripe.checkout.sessions.retrieve.mockResolvedValue({
    ...session,
    status: 'complete',
    payment_status: 'unpaid',
  });
  await expect(service.expireForProduct(checkoutID, 'cs_test')).resolves.toBe(
    'processing',
  );
  expect(stripe.checkout.sessions.expire).not.toHaveBeenCalled();
});

test('product hiding handles a payment completing during expiry', async () => {
  const { stripe, service } = setup();
  stripe.checkout.sessions.expire.mockRejectedValue(
    new Stripe.errors.StripeInvalidRequestError({
      message: 'Session complete',
    }),
  );
  stripe.checkout.sessions.retrieve
    .mockResolvedValueOnce({
      ...session,
      status: 'open',
      payment_status: 'unpaid',
    })
    .mockResolvedValueOnce({
      ...session,
      status: 'complete',
      payment_status: 'unpaid',
    });
  await expect(service.expireForProduct(checkoutID, 'cs_test')).resolves.toBe(
    'processing',
  );
});

test('product hiding does not expire an already paid session', async () => {
  const { stripe, service } = setup();
  stripe.checkout.sessions.retrieve.mockResolvedValue(session);
  await expect(service.expireForProduct(checkoutID, 'cs_test')).resolves.toBe(
    'paid',
  );
  expect(stripe.checkout.sessions.expire).not.toHaveBeenCalled();
});

test.each([
  ['live mode', { ...session, livemode: true }],
  ['wrong session', { ...session, id: 'cs_other' }],
  ['wrong checkout', { ...session, metadata: { checkoutID: 'other' } }],
])(
  'product hiding rejects a Stripe session with %s',
  async (_label, invalid) => {
    const { stripe, service } = setup();
    stripe.checkout.sessions.retrieve.mockResolvedValue(invalid);
    await expect(
      service.expireForProduct(checkoutID, 'cs_test'),
    ).rejects.toThrow('does not match');
    expect(stripe.checkout.sessions.expire).not.toHaveBeenCalled();
  },
);

test('product hiding propagates unexpected Stripe expiry failures', async () => {
  const { stripe, service } = setup();
  const error = new Error('Stripe unavailable');
  stripe.checkout.sessions.expire.mockRejectedValue(error);
  await expect(service.expireForProduct(checkoutID, 'cs_test')).rejects.toBe(
    error,
  );
});

test('product hiding rejects an unrecognised Stripe session status', async () => {
  const { stripe, service } = setup();
  stripe.checkout.sessions.retrieve.mockResolvedValue({
    ...session,
    status: null,
  });
  await expect(service.expireForProduct(checkoutID, 'cs_test')).rejects.toThrow(
    'Unable to expire',
  );
});

test('checkout creation refuses to attach a session to a conflicting reservation', async () => {
  const { stripe, checkouts, service } = setup();
  stripe.checkout.sessions.create.mockResolvedValue({
    ...session,
    url: 'https://checkout.stripe.com/test',
  });
  checkouts.attachSession.mockResolvedValue({ count: 0 });
  checkouts.find.mockResolvedValue({ ...checkout, sessionID: 'cs_other' });
  await expect(service.create(42)).rejects.toThrow('no longer available');
});

test('an already attached matching session is safe to return after a race', async () => {
  const { stripe, checkouts, service } = setup();
  stripe.checkout.sessions.create.mockResolvedValue({
    ...session,
    url: 'https://checkout.stripe.com/test',
  });
  checkouts.attachSession.mockResolvedValue({ count: 0 });
  await expect(service.create(42)).resolves.toEqual({
    url: 'https://checkout.stripe.com/test',
    checkoutID: expect.any(String),
  });
  expect(checkouts.finish).not.toHaveBeenCalled();
});

test('checkout creation uses the Stripe URL after attaching its session', async () => {
  const { stripe, orders, checkouts, service } = setup();
  stripe.checkout.sessions.create.mockResolvedValue({
    ...session,
    url: 'https://checkout.stripe.com/test',
  });
  await expect(service.create(42)).resolves.toEqual({
    url: 'https://checkout.stripe.com/test',
    checkoutID: expect.any(String),
  });
  expect(checkouts.attachSession).toHaveBeenCalledWith(
    expect.any(String),
    'cs_test',
  );
  const id = orders.createOrder.mock.calls[0][1];
  const parameters = stripe.checkout.sessions.create.mock.calls[0][0];
  const cancelURL = new URL(parameters.cancel_url);
  expect(cancelURL.origin).toBe('http://localhost:3001');
  expect(cancelURL.pathname).toBe('/checkout/cancel');
  expect(cancelURL.searchParams.get('checkout')).toBe(id);
  expect(cancelURL.searchParams.get('token')).toBe(
    createHmac('sha256', 'test-cancellation-secret')
      .update(`stripe-checkout-cancel:${id}`)
      .digest('hex'),
  );
  expect(parameters.custom_text.submit.message).toContain(
    'No real payments are taken',
  );
  expect(parameters.custom_text.submit.message).toContain(
    '4242 4242 4242 4242',
  );
  expect(parameters.custom_text.submit.message).toContain(
    'Never enter real card details',
  );
});

test.each([
  ['live event', { livemode: true, session }, 'Live Stripe events'],
  [
    'live session',
    { livemode: false, session: { ...session, livemode: true } },
    'Invalid checkout session',
  ],
  [
    'missing metadata',
    { livemode: false, session: { ...session, metadata: null } },
    'Invalid checkout session',
  ],
  [
    'wrong session',
    { livemode: false, session: { ...session, id: 'cs_other' } },
    'does not match',
  ],
  [
    'wrong currency',
    { livemode: false, session: { ...session, currency: 'usd' } },
    'total',
  ],
  [
    'wrong amount',
    { livemode: false, session: { ...session, amount_total: 1 } },
    'total',
  ],
])(
  'rejects %s without marking an order paid',
  async (_name, input, message) => {
    const { checkouts, service } = setup();
    await expect(
      service.processEvent({
        type: 'checkout.session.completed',
        livemode: input.livemode,
        data: { object: input.session },
      }),
    ).rejects.toThrow(message);
    expect(checkouts.finish).not.toHaveBeenCalled();
  },
);

test('a repeated paid webhook is idempotent but a conflicting outcome fails', async () => {
  const { checkouts, service } = setup();
  const event = {
    type: 'checkout.session.completed',
    livemode: false,
    data: { object: session },
  };
  checkouts.finish.mockResolvedValue(false);
  checkouts.find
    .mockResolvedValueOnce(checkout)
    .mockResolvedValueOnce({ ...checkout, state: 'paid' });
  await expect(service.processEvent(event)).resolves.toBeUndefined();
  checkouts.find.mockResolvedValue(checkout);
  await expect(service.processEvent(event)).rejects.toThrow('Conflicting');
});

test.each([
  [
    'expired',
    { ...session, status: 'expired', payment_status: 'unpaid' },
    'cancelled',
  ],
  ['paid', session, 'paid'],
  [
    'failed asynchronous payment',
    {
      ...session,
      payment_status: 'unpaid',
      payment_intent: { status: 'requires_payment_method' },
    },
    'cancelled',
  ],
])(
  'reconciliation handles an interrupted %s checkout',
  async (_name, recovered, outcome) => {
    const { stripe, checkouts, service } = setup();
    checkouts.findUnfinished.mockResolvedValue([checkout]);
    stripe.checkout.sessions.retrieve.mockResolvedValue(recovered);
    await service.reconcile();
    expect(stripe.checkout.sessions.retrieve).toHaveBeenCalledWith('cs_test', {
      expand: ['payment_intent'],
    });
    expect(checkouts.finish).toHaveBeenCalledExactlyOnceWith(
      checkoutID,
      'cs_test',
      outcome,
    );
  },
);

test('reconciliation keeps a reservation when Stripe cannot be reached', async () => {
  const { stripe, checkouts, service } = setup();
  checkouts.findUnfinished.mockResolvedValue([creatingCheckout]);
  stripe.checkout.sessions.create.mockRejectedValue(
    new Stripe.errors.StripeConnectionError({ message: 'Connection lost' }),
  );
  await service.reconcile();
  expect(checkouts.finish).not.toHaveBeenCalled();
});

test('reconciliation keeps an uncertain reservation when Stripe rate limits a retry', async () => {
  const { stripe, checkouts, service } = setup();
  checkouts.findUnfinished.mockResolvedValue([creatingCheckout]);
  stripe.checkout.sessions.create.mockRejectedValue(
    new Stripe.errors.StripeRateLimitError({
      message: 'Rate limited',
      statusCode: 429,
    }),
  );
  await service.reconcile();
  expect(checkouts.finish).not.toHaveBeenCalled();
});

test('reconciliation retains a creating reservation after a failed retry', async () => {
  const { stripe, checkouts, service } = setup();
  checkouts.findUnfinished.mockResolvedValue([creatingCheckout]);
  stripe.checkout.sessions.create.mockRejectedValue(
    new Error('Invalid request'),
  );
  await service.reconcile();
  expect(checkouts.finish).not.toHaveBeenCalled();
});

test('reconciliation records unexpected non-Error failures and retains reservations', async () => {
  const { stripe, checkouts, service } = setup();
  checkouts.findUnfinished.mockResolvedValue([creatingCheckout]);
  stripe.checkout.sessions.create.mockRejectedValue('Unexpected failure');
  await service.reconcile();
  expect(checkouts.finish).not.toHaveBeenCalled();
  expect(logger.error).toHaveBeenCalledWith(
    'Failed to reconcile Stripe checkout',
    { checkoutID, error: 'Unexpected failure' },
  );
});

test('reconciliation attaches and processes a recovered completed session', async () => {
  const { stripe, checkouts, service } = setup();
  checkouts.findUnfinished.mockResolvedValue([creatingCheckout]);
  stripe.checkout.sessions.create.mockResolvedValue(session);
  await service.reconcile();
  expect(checkouts.attachSession).toHaveBeenCalledExactlyOnceWith(
    checkoutID,
    'cs_test',
  );
  expect(checkouts.finish).toHaveBeenCalledExactlyOnceWith(
    checkoutID,
    'cs_test',
    'paid',
  );
  const cancelURL = new URL(
    stripe.checkout.sessions.create.mock.calls[0][0].cancel_url,
  );
  expect(cancelURL.searchParams.get('token')).toBe(
    service.cancellationToken(checkoutID),
  );
});

test('reconciliation replays the saved parameters despite configuration and product changes', async () => {
  const { stripe, orders, checkouts, service } = setup();
  stripe.checkout.sessions.create.mockRejectedValue(
    new Stripe.errors.StripeConnectionError({ message: 'Connection lost' }),
  );
  await expect(service.create(42)).rejects.toThrow('Connection lost');
  const id = orders.createOrder.mock.calls[0][1];
  const savedParams = checkouts.saveCreationParams.mock.calls[0][1];
  checkouts.findUnfinished.mockResolvedValue([
    {
      ...creatingCheckout,
      id,
      creationParams: savedParams,
      order: {
        ...creatingCheckout.order,
        orderItems: [{ ...order.orderItems[0], product: { name: 'Renamed' } }],
      },
    },
  ]);
  stripe.checkout.sessions.create.mockResolvedValue({
    ...session,
    metadata: { checkoutID: id },
    status: 'open',
  });
  const rotated = new StripeCheckoutService(
    stripe,
    orders,
    checkouts,
    'https://new.example',
    'rotated-secret',
  );
  await rotated.reconcile();
  expect(stripe.checkout.sessions.create).toHaveBeenLastCalledWith(
    savedParams,
    {
      idempotencyKey: `checkout-${id}`,
    },
  );
  expect(checkouts.attachSession).toHaveBeenCalledWith(id, 'cs_test');
});

test.each(['legacy', 'stale'])(
  'reconciliation finds an existing %s session without creating another',
  async (kind) => {
    const { stripe, checkouts, service } = setup();
    checkouts.findUnfinished.mockResolvedValue([
      {
        ...creatingCheckout,
        creationParams: kind === 'legacy' ? null : creationParams,
        order: { ...order, date: new Date(Date.now() - 24 * 60 * 60 * 1000) },
      },
    ]);
    stripe.checkout.sessions.list.mockImplementation(() =>
      (async function* () {
        yield { ...session, metadata: { checkoutID: 'other' } };
        yield { ...session, livemode: true };
        yield session;
      })(),
    );
    await service.reconcile();
    expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
    expect(checkouts.attachSession).toHaveBeenCalledWith(checkoutID, 'cs_test');
    expect(checkouts.finish).toHaveBeenCalledWith(
      checkoutID,
      'cs_test',
      'paid',
    );
  },
);

test.each([
  ['no', [], 'No matching Stripe session'],
  ['multiple', [session, session], 'Multiple Stripe sessions'],
])(
  'reconciliation retains legacy reservations with %s matching sessions',
  async (_label, sessions, error) => {
    const { stripe, checkouts, service } = setup();
    checkouts.findUnfinished.mockResolvedValue([
      { ...creatingCheckout, creationParams: null },
    ]);
    stripe.checkout.sessions.list.mockImplementation(() =>
      (async function* () {
        yield* sessions;
      })(),
    );
    await service.reconcile();
    expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
    expect(checkouts.attachSession).not.toHaveBeenCalled();
    expect(checkouts.finish).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      'Failed to reconcile Stripe checkout',
      expect.objectContaining({
        checkoutID,
        error: expect.stringContaining(error),
      }),
    );
  },
);

test.each([
  { ...session, livemode: true },
  { ...session, metadata: { checkoutID: 'other' } },
  { ...session, metadata: null },
])(
  'reconciliation rejects an unexpected session returned on retry',
  async (invalid) => {
    const { stripe, checkouts, service } = setup();
    checkouts.findUnfinished.mockResolvedValue([creatingCheckout]);
    stripe.checkout.sessions.create.mockResolvedValue(invalid);
    await service.reconcile();
    expect(checkouts.attachSession).not.toHaveBeenCalled();
    expect(checkouts.finish).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      'Failed to reconcile Stripe checkout',
      expect.objectContaining({
        error: 'Stripe session does not match the checkout',
      }),
    );
  },
);

test.each([
  ['same open session', checkout],
  ['different session', { ...checkout, sessionID: 'cs_other' }],
  ['missing checkout', null],
])(
  'reconciliation handles a raced attachment with %s',
  async (_name, current) => {
    const { stripe, checkouts, service } = setup();
    checkouts.findUnfinished.mockResolvedValue([creatingCheckout]);
    stripe.checkout.sessions.create.mockResolvedValue({
      ...session,
      status: 'open',
    });
    checkouts.attachSession.mockResolvedValue({ count: 0 });
    checkouts.find.mockResolvedValue(current);
    await service.reconcile();
    expect(checkouts.finish).not.toHaveBeenCalled();
  },
);

test('reconciliation restores stock for a recovered expired session', async () => {
  const { stripe, checkouts, service } = setup();
  checkouts.findUnfinished.mockResolvedValue([creatingCheckout]);
  stripe.checkout.sessions.create.mockResolvedValue({
    ...session,
    status: 'expired',
    payment_status: 'unpaid',
  });
  await service.reconcile();
  expect(checkouts.finish).toHaveBeenCalledExactlyOnceWith(
    checkoutID,
    'cs_test',
    'cancelled',
  );
});

test('reconciliation leaves a payment pending while its outcome is uncertain', async () => {
  const { stripe, checkouts, service } = setup();
  checkouts.findUnfinished.mockResolvedValue([checkout]);
  stripe.checkout.sessions.retrieve.mockResolvedValue({
    ...session,
    payment_status: 'unpaid',
    payment_intent: { status: 'processing' },
  });
  await service.reconcile();
  expect(checkouts.finish).not.toHaveBeenCalled();
});

test('an unpaid completed event remains processing rather than paid', async () => {
  const { checkouts, service } = setup();
  await service.processEvent({
    type: 'checkout.session.completed',
    livemode: false,
    data: { object: { ...session, payment_status: 'unpaid' } },
  });
  expect(checkouts.markProcessing).toHaveBeenCalledExactlyOnceWith(
    checkoutID,
    'cs_test',
  );
  expect(checkouts.finish).not.toHaveBeenCalled();
});

test.each([
  ['checkout.session.async_payment_succeeded', session, 'paid'],
  [
    'checkout.session.async_payment_failed',
    { ...session, payment_status: 'unpaid' },
    'cancelled',
  ],
  [
    'checkout.session.expired',
    { ...session, payment_status: 'unpaid' },
    'cancelled',
  ],
])('processes the %s event', async (type, object, outcome) => {
  const { checkouts, service } = setup();
  await service.processEvent({ type, livemode: false, data: { object } });
  expect(checkouts.finish).toHaveBeenCalledExactlyOnceWith(
    checkoutID,
    'cs_test',
    outcome,
  );
});

test('ignores unrelated events and never treats an unpaid success event as paid', async () => {
  const { checkouts, service } = setup();
  await service.processEvent({
    type: 'payment_intent.created',
    livemode: false,
    data: { object: {} },
  });
  await service.processEvent({
    type: 'checkout.session.async_payment_succeeded',
    livemode: false,
    data: { object: { ...session, payment_status: 'unpaid' } },
  });
  expect(checkouts.finish).not.toHaveBeenCalled();
  expect(checkouts.markProcessing).not.toHaveBeenCalled();
});

test('reconciliation ignores an unfinished checkout without a session', async () => {
  const { stripe, checkouts, service } = setup();
  checkouts.findUnfinished.mockResolvedValue([
    { ...checkout, state: 'processing', sessionID: null },
  ]);
  await service.reconcile();
  expect(stripe.checkout.sessions.retrieve).not.toHaveBeenCalled();
  expect(checkouts.finish).not.toHaveBeenCalled();
});

test('cancellation never expires another customer checkout or a paid checkout', async () => {
  const { stripe, checkouts, service } = setup();
  checkouts.findForCustomer.mockResolvedValueOnce(null).mockResolvedValueOnce({
    ...checkout,
    state: 'paid',
  });
  await expect(service.cancel(checkoutID, 42)).rejects.toThrow('not found');
  await expect(service.cancel(checkoutID, 42)).rejects.toThrow(
    'no longer be cancelled',
  );
  expect(stripe.checkout.sessions.expire).not.toHaveBeenCalled();
});

test('cancellation is idempotent and only releases stock after Stripe expires the session', async () => {
  const { stripe, checkouts, service } = setup();
  checkouts.findForCustomer
    .mockResolvedValueOnce({ ...checkout, state: 'cancelled' })
    .mockResolvedValueOnce(checkout);
  await service.cancel(checkoutID, 42);
  expect(stripe.checkout.sessions.expire).not.toHaveBeenCalled();
  stripe.checkout.sessions.expire.mockResolvedValue({
    ...session,
    status: 'expired',
    payment_status: 'unpaid',
  });
  await service.cancel(checkoutID, 42);
  expect(stripe.checkout.sessions.expire).toHaveBeenCalledExactlyOnceWith(
    'cs_test',
  );
  expect(checkouts.finish).toHaveBeenCalledExactlyOnceWith(
    checkoutID,
    'cs_test',
    'cancelled',
  );
});

test.each(['paid', 'unpaid'])(
  'return cancellation preserves a completed %s payment before its webhook arrives',
  async (paymentStatus) => {
    const { stripe, checkouts, service } = setup();
    checkouts.findForCustomer.mockResolvedValue(checkout);
    stripe.checkout.sessions.retrieve.mockResolvedValue({
      ...session,
      payment_status: paymentStatus,
    });
    await expect(service.cancel(checkoutID, 42)).resolves.toBe(
      paymentStatus === 'paid' ? 'paid' : 'processing',
    );
    expect(stripe.checkout.sessions.expire).not.toHaveBeenCalled();
    if (paymentStatus === 'paid') {
      expect(checkouts.finish).toHaveBeenCalledWith(
        checkoutID,
        'cs_test',
        'paid',
      );
    } else {
      expect(checkouts.markProcessing).toHaveBeenCalledWith(
        checkoutID,
        'cs_test',
      );
      expect(checkouts.finish).not.toHaveBeenCalled();
    }
  },
);

test('cancellation restores an already expired session without expiring it again', async () => {
  const { stripe, checkouts, service } = setup();
  checkouts.findForCustomer.mockResolvedValue(checkout);
  stripe.checkout.sessions.retrieve.mockResolvedValue({
    ...session,
    status: 'expired',
    payment_status: 'unpaid',
  });
  await expect(service.cancel(checkoutID, 42)).resolves.toBe('cancelled');
  expect(stripe.checkout.sessions.expire).not.toHaveBeenCalled();
});

test.each([
  ['complete', 'paid', 'paid'],
  ['complete', 'unpaid', 'processing'],
  ['expired', 'unpaid', 'cancelled'],
])(
  'cancellation reconciles a %s/%s session that changed while expiring',
  async (status, paymentStatus, outcome) => {
    const { stripe, checkouts, service } = setup();
    checkouts.findForCustomer.mockResolvedValue(checkout);
    stripe.checkout.sessions.retrieve
      .mockResolvedValueOnce({ ...session, status: 'open' })
      .mockResolvedValueOnce({
        ...session,
        status,
        payment_status: paymentStatus,
      });
    stripe.checkout.sessions.expire.mockRejectedValue(
      new Stripe.errors.StripeInvalidRequestError({
        message: 'Session is no longer open',
      }),
    );
    await expect(service.cancel(checkoutID, 42)).resolves.toBe(outcome);
    if (outcome === 'processing') {
      expect(checkouts.markProcessing).toHaveBeenCalledWith(
        checkoutID,
        'cs_test',
      );
    } else {
      expect(checkouts.finish).toHaveBeenCalledWith(
        checkoutID,
        'cs_test',
        outcome,
      );
    }
  },
);

test('cancellation surfaces an expiry failure if the session remains open', async () => {
  const { stripe, checkouts, service } = setup();
  checkouts.findForCustomer.mockResolvedValue(checkout);
  stripe.checkout.sessions.expire.mockRejectedValue(
    new Stripe.errors.StripeInvalidRequestError({
      message: 'Session could not expire',
    }),
  );
  await expect(service.cancel(checkoutID, 42)).rejects.toThrow(
    'could not expire',
  );
});

test('cancellation surfaces unexpected Stripe expiry failures', async () => {
  const { stripe, checkouts, service } = setup();
  checkouts.findForCustomer.mockResolvedValue(checkout);
  stripe.checkout.sessions.expire.mockRejectedValue(
    new Error('Network failed'),
  );
  await expect(service.cancel(checkoutID, 42)).rejects.toThrow(
    'Network failed',
  );
});

test('cancellation rejects a live session returned after an expiry race', async () => {
  const { stripe, checkouts, service } = setup();
  checkouts.findForCustomer.mockResolvedValue(checkout);
  stripe.checkout.sessions.retrieve
    .mockResolvedValueOnce({ ...session, status: 'open' })
    .mockResolvedValueOnce({ ...session, livemode: true });
  stripe.checkout.sessions.expire.mockRejectedValue(
    new Stripe.errors.StripeInvalidRequestError({
      message: 'Session is no longer open',
    }),
  );
  await expect(service.cancel(checkoutID, 42)).rejects.toThrow('Live Stripe');
});
test('cancellation rejects a live session without changing its reservation', async () => {
  const { stripe, checkouts, service } = setup();
  checkouts.findForCustomer.mockResolvedValue(checkout);
  stripe.checkout.sessions.retrieve.mockResolvedValue({
    ...session,
    livemode: true,
  });
  await expect(service.cancel(checkoutID, 42)).rejects.toThrow('Live Stripe');
  expect(stripe.checkout.sessions.expire).not.toHaveBeenCalled();
  expect(checkouts.finish).not.toHaveBeenCalled();
});

test('resuming a checkout requires ownership and a usable sandbox session', async () => {
  const { stripe, checkouts, service } = setup();
  checkouts.findForCustomer
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ ...checkout, state: 'paid' })
    .mockResolvedValueOnce({ ...checkout, sessionID: null })
    .mockResolvedValue(checkout);
  await expect(service.resume(checkoutID, 42)).rejects.toThrow('not found');
  await expect(service.resume(checkoutID, 42)).resolves.toEqual({
    state: 'paid',
  });
  await expect(service.resume(checkoutID, 42)).resolves.toEqual({
    state: 'open',
  });
  await expect(service.resume(checkoutID, 42)).resolves.toEqual({
    url: 'https://checkout.stripe.com/test',
  });
  stripe.checkout.sessions.retrieve.mockResolvedValue({
    ...session,
    status: 'open',
    livemode: true,
  });
  await expect(service.resume(checkoutID, 42)).rejects.toThrow('Live Stripe');
  stripe.checkout.sessions.retrieve.mockResolvedValue({
    ...session,
    status: 'open',
    url: null,
  });
  await expect(service.resume(checkoutID, 42)).rejects.toThrow(
    'URL is unavailable',
  );
});

test.each([
  ['expired', 'unpaid', 'cancelled'],
  ['complete', 'paid', 'paid'],
  ['complete', 'unpaid', 'processing'],
])(
  'resuming a %s/%s session reconciles it instead of returning a stale payment URL',
  async (status, paymentStatus, state) => {
    const { stripe, checkouts, service } = setup();
    checkouts.findForCustomer.mockResolvedValue(checkout);
    stripe.checkout.sessions.retrieve.mockResolvedValue({
      ...session,
      status,
      payment_status: paymentStatus,
    });
    await expect(service.resume(checkoutID, 42)).resolves.toEqual({ state });
    expect(stripe.checkout.sessions.expire).not.toHaveBeenCalled();
  },
);

test.each(['requires_payment_method', 'canceled'])(
  'resume and cancellation settle failed asynchronous payment %s',
  async (intentStatus) => {
    for (const action of ['resume', 'cancel', 'cancel race']) {
      const { stripe, checkouts, service } = setup();
      checkouts.findForCustomer.mockResolvedValue(checkout);
      const failed = {
        ...session,
        payment_status: 'unpaid',
        payment_intent: { status: intentStatus },
      };
      if (action === 'cancel race') {
        stripe.checkout.sessions.retrieve
          .mockResolvedValueOnce({ ...session, status: 'open' })
          .mockResolvedValueOnce(failed);
        stripe.checkout.sessions.expire.mockRejectedValue(
          new Stripe.errors.StripeInvalidRequestError({ message: 'Complete' }),
        );
      } else {
        stripe.checkout.sessions.retrieve.mockResolvedValue(failed);
      }
      const result =
        action === 'resume'
          ? await service.resume(checkoutID, 42)
          : await service.cancel(checkoutID, 42);
      expect(result).toEqual(
        action === 'resume' ? { state: 'cancelled' } : 'cancelled',
      );
      expect(stripe.checkout.sessions.retrieve).toHaveBeenLastCalledWith(
        'cs_test',
        { expand: ['payment_intent'] },
      );
      expect(checkouts.finish).toHaveBeenCalledExactlyOnceWith(
        checkoutID,
        'cs_test',
        'cancelled',
      );
      expect(checkouts.markProcessing).not.toHaveBeenCalled();
    }
  },
);
