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
        retrieve: vi.fn(),
      },
    },
  };
  const orders = { createOrder: vi.fn().mockResolvedValue(order) };
  const checkouts = {
    attachSession: vi.fn().mockResolvedValue({ count: 1 }),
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
  await expect(service.create(42)).resolves.toBe(
    'https://checkout.stripe.com/test',
  );
  expect(checkouts.finish).not.toHaveBeenCalled();
});

test('checkout creation uses the Stripe URL after attaching its session', async () => {
  const { stripe, checkouts, service } = setup();
  stripe.checkout.sessions.create.mockResolvedValue({
    ...session,
    url: 'https://checkout.stripe.com/test',
  });
  await expect(service.create(42)).resolves.toBe(
    'https://checkout.stripe.com/test',
  );
  expect(checkouts.attachSession).toHaveBeenCalledWith(
    expect.any(String),
    'cs_test',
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
  checkouts.findUnfinished.mockResolvedValue([
    { ...checkout, state: 'creating', sessionID: null },
  ]);
  stripe.checkout.sessions.create.mockRejectedValue(
    new Stripe.errors.StripeConnectionError({ message: 'Connection lost' }),
  );
  await service.reconcile();
  expect(checkouts.finish).not.toHaveBeenCalled();
});

test('reconciliation keeps an uncertain reservation when Stripe rate limits a retry', async () => {
  const { stripe, checkouts, service } = setup();
  checkouts.findUnfinished.mockResolvedValue([
    { ...checkout, state: 'creating', sessionID: null },
  ]);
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
  checkouts.findUnfinished.mockResolvedValue([
    { ...checkout, state: 'creating', sessionID: null },
  ]);
  stripe.checkout.sessions.create.mockRejectedValue(
    new Error('Invalid request'),
  );
  await service.reconcile();
  expect(checkouts.finish).not.toHaveBeenCalled();
});

test('reconciliation records unexpected non-Error failures and retains reservations', async () => {
  const { stripe, checkouts, service } = setup();
  checkouts.findUnfinished.mockResolvedValue([
    { ...checkout, state: 'creating', sessionID: null },
  ]);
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
  checkouts.findUnfinished.mockResolvedValue([
    { ...checkout, state: 'creating', sessionID: null },
  ]);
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
});

test.each([
  ['same open session', checkout],
  ['different session', { ...checkout, sessionID: 'cs_other' }],
  ['missing checkout', null],
])(
  'reconciliation handles a raced attachment with %s',
  async (_name, current) => {
    const { stripe, checkouts, service } = setup();
    checkouts.findUnfinished.mockResolvedValue([
      { ...checkout, state: 'creating', sessionID: null },
    ]);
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
  checkouts.findUnfinished.mockResolvedValue([
    { ...checkout, state: 'creating', sessionID: null },
  ]);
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
