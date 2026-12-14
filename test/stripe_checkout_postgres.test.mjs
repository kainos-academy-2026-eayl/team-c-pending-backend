import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import Stripe from 'stripe';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from 'vitest';
import { PrismaClient } from '../src/generated/prisma/client.ts';
import BasketRepository from '../src/prisma_repo/basket_repository.ts';
import { OrderRepository } from '../src/prisma_repo/order_repository.ts';
import { ProductRepository } from '../src/prisma_repo/product_repository.ts';
import { StripeCheckoutRepository } from '../src/prisma_repo/stripe_checkout_repository.ts';
import { ProductService } from '../src/services/product_service.ts';
import { StripeCheckoutService } from '../src/services/stripe_checkout_service.ts';

const connectionString = process.env.TEST_DATABASE_URL;

describe.skipIf(!connectionString)(
  'Stripe reservations against PostgreSQL',
  () => {
    let client;
    let orders;
    let checkouts;
    let stripe;
    let service;
    let customerID;
    let productID;
    let extraProductID;

    beforeAll(() => {
      client = new PrismaClient({
        adapter: new PrismaPg({ connectionString }),
      });
      orders = new OrderRepository(client);
      checkouts = new StripeCheckoutRepository(client);
    });

    beforeEach(async () => {
      extraProductID = undefined;
      customerID = (
        await client.customer.create({
          data: {
            firstName: 'Test',
            lastName: 'Customer',
            email: `${randomUUID()}@example.test`,
            password: 'test',
            role: 'customer',
          },
        })
      ).customerID;
      productID = (
        await client.product.create({
          data: {
            name: 'Test product',
            price: 4.5,
            description: '',
            category: 'test',
            quantity: 3,
          },
        })
      ).productID;
      await client.basketEntry.create({
        data: { customerID, productID, quantity: 2 },
      });
      stripe = {
        checkout: {
          sessions: {
            create: vi.fn().mockResolvedValue({
              id: 'cs_test_fixture',
              url: 'https://checkout.stripe.com/test',
              livemode: false,
            }),
            expire: vi.fn(),
            retrieve: vi.fn(),
          },
        },
      };
      service = new StripeCheckoutService(
        stripe,
        orders,
        checkouts,
        'http://localhost:3001',
        'test-cancellation-secret',
      );
    });

    afterEach(async () => {
      await client.stripeCheckout.deleteMany({
        where: { order: { customerID } },
      });
      await client.orderItem.deleteMany({ where: { order: { customerID } } });
      await client.order.deleteMany({ where: { customerID } });
      await client.basketEntry.deleteMany({ where: { customerID } });
      await client.product.delete({ where: { productID } });
      if (extraProductID)
        await client.product.delete({ where: { productID: extraProductID } });
      await client.customer.delete({ where: { customerID } });
    });

    afterAll(async () => client.$disconnect());

    async function createCheckout() {
      await expect(service.create(customerID)).resolves.toEqual({
        url: 'https://checkout.stripe.com/test',
        checkoutID: expect.any(String),
      });
      const checkout = await client.stripeCheckout.findFirstOrThrow({
        where: { order: { customerID } },
      });
      const session = {
        id: checkout.sessionID,
        metadata: { checkoutID: checkout.id },
        livemode: false,
        currency: 'gbp',
        amount_total: 900,
        payment_status: 'paid',
        status: 'complete',
      };
      stripe.checkout.sessions.retrieve.mockResolvedValue({
        ...session,
        status: 'open',
        payment_status: 'unpaid',
      });
      return { checkout, session };
    }

    test('persists and replays the original request after an interrupted creation', async () => {
      stripe.checkout.sessions.create.mockRejectedValueOnce(
        new Stripe.errors.StripeConnectionError({ message: 'Connection lost' }),
      );
      await expect(service.create(customerID)).rejects.toThrow(
        'Connection lost',
      );
      const checkout = await client.stripeCheckout.findFirstOrThrow({
        where: { order: { customerID } },
      });
      const params = stripe.checkout.sessions.create.mock.calls[0][0];
      expect(checkout.creationParams).toEqual(params);
      await client.product.update({
        where: { productID },
        data: { name: 'Renamed' },
      });
      stripe.checkout.sessions.create.mockResolvedValueOnce({
        id: 'cs_test_fixture',
        metadata: { checkoutID: checkout.id },
        livemode: false,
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
      expect(stripe.checkout.sessions.create).toHaveBeenLastCalledWith(params, {
        idempotencyKey: `checkout-${checkout.id}`,
      });
      expect((await checkouts.find(checkout.id)).sessionID).toBe(
        'cs_test_fixture',
      );
    });

    test('reserves stock, uses server prices, and confirms only verified paid events', async () => {
      const { checkout, session } = await createCheckout();
      expect(
        stripe.checkout.sessions.create.mock.calls[0][0].line_items,
      ).toMatchObject([
        { price_data: { currency: 'gbp', unit_amount: 450 }, quantity: 2 },
      ]);
      expect(
        (await client.product.findUniqueOrThrow({ where: { productID } }))
          .quantity,
      ).toBe(1);
      expect(await client.basketEntry.count({ where: { customerID } })).toBe(0);
      await expect(
        orders.updateOrder(checkout.orderID, { status: 'paid' }, customerID),
      ).rejects.toThrow();
      await expect(
        orders.delete(checkout.orderID, customerID),
      ).rejects.toThrow();

      await service.processEvent({
        type: 'checkout.session.completed',
        livemode: false,
        data: { object: { ...session, payment_status: 'unpaid' } },
      });
      expect((await checkouts.find(checkout.id)).state).toBe('processing');
      await service.processEvent({
        type: 'checkout.session.async_payment_succeeded',
        livemode: false,
        data: { object: session },
      });
      await service.processEvent({
        type: 'checkout.session.async_payment_succeeded',
        livemode: false,
        data: { object: session },
      });
      expect((await checkouts.find(checkout.id)).order.status).toBe('paid');
      expect(
        (await client.product.findUniqueOrThrow({ where: { productID } }))
          .quantity,
      ).toBe(1);
    });

    test('duplicate expiry releases stock once and preserves later basket changes', async () => {
      const { checkout, session } = await createCheckout();
      await client.basketEntry.create({
        data: { customerID, productID, quantity: 1 },
      });
      const event = {
        type: 'checkout.session.expired',
        livemode: false,
        data: {
          object: { ...session, status: 'expired', payment_status: 'unpaid' },
        },
      };
      await Promise.all([
        service.processEvent(event),
        service.processEvent(event),
      ]);
      expect((await checkouts.find(checkout.id)).state).toBe('cancelled');
      expect(
        (await client.product.findUniqueOrThrow({ where: { productID } }))
          .quantity,
      ).toBe(3);
      expect(
        (
          await client.basketEntry.findFirstOrThrow({
            where: { customerID, productID },
          })
        ).quantity,
      ).toBe(3);
    });

    test('hiding expires checkout, restores stock and excludes the hidden item from the basket', async () => {
      const extra = await client.product.create({
        data: {
          name: 'Available item',
          price: 2,
          description: '',
          category: 'test',
          quantity: 3,
        },
      });
      extraProductID = extra.productID;
      await client.basketEntry.create({
        data: { customerID, productID: extraProductID, quantity: 1 },
      });
      const { checkout, session } = await createCheckout();
      stripe.checkout.sessions.expire.mockResolvedValue({
        ...session,
        status: 'expired',
        payment_status: 'unpaid',
      });
      await new ProductService(new ProductRepository(client), service, {
        requireAdmin: vi.fn(),
      }).update(productID, { hide: true }, customerID);
      expect((await checkouts.find(checkout.id)).state).toBe('cancelled');
      expect(
        await client.product.findUniqueOrThrow({ where: { productID } }),
      ).toMatchObject({ hide: true, quantity: 3 });
      await expect(
        new ProductRepository(client).findByID(productID),
      ).resolves.toBeNull();
      expect(
        await client.basketEntry.count({ where: { customerID, productID } }),
      ).toBe(0);
      expect(
        await client.basketEntry.findFirstOrThrow({
          where: { customerID, productID: extraProductID },
        }),
      ).toMatchObject({ quantity: 1 });
    });

    test('hiding rolls back when Stripe reports a processing payment', async () => {
      const { checkout, session } = await createCheckout();
      stripe.checkout.sessions.retrieve.mockResolvedValue({
        ...session,
        status: 'complete',
        payment_status: 'unpaid',
      });
      await expect(
        new ProductService(new ProductRepository(client), service, {
          requireAdmin: vi.fn(),
        }).update(productID, { hide: true }, customerID),
      ).rejects.toThrow('payment is processing');
      expect(
        (await client.product.findUniqueOrThrow({ where: { productID } })).hide,
      ).toBe(false);
      expect((await checkouts.find(checkout.id)).state).toBe('open');
    });

    test('a basket update racing a hide cannot re-add the hidden item', async () => {
      const { session } = await createCheckout();
      let releaseExpiration;
      let expirationStarted;
      const started = new Promise((resolve) => {
        expirationStarted = resolve;
      });
      stripe.checkout.sessions.expire.mockImplementation(async () => {
        expirationStarted();
        await new Promise((resolve) => {
          releaseExpiration = resolve;
        });
        return { ...session, status: 'expired', payment_status: 'unpaid' };
      });
      const hiding = new ProductService(
        new ProductRepository(client),
        service,
        { requireAdmin: vi.fn() },
      ).update(productID, { hide: true }, customerID);
      await started;
      const adding = new BasketRepository(client).updateQuantity(
        customerID,
        productID,
        1,
      );
      const outcome = adding.then(
        () => 'added',
        () => 'rejected',
      );
      try {
        expect(
          await Promise.race([
            outcome,
            new Promise((resolve) => setTimeout(() => resolve('waiting'), 50)),
          ]),
        ).toBe('waiting');
      } finally {
        releaseExpiration();
      }
      await hiding;
      await expect(adding).rejects.toThrow('no longer available');
      expect(
        await client.basketEntry.count({ where: { customerID, productID } }),
      ).toBe(0);
    });

    test('an unclassified Stripe failure retains the reservation', async () => {
      stripe.checkout.sessions.create.mockRejectedValue(
        new Error('Stripe unavailable'),
      );
      await expect(service.create(customerID)).rejects.toThrow(
        'Stripe unavailable',
      );
      expect(
        (await client.product.findUniqueOrThrow({ where: { productID } }))
          .quantity,
      ).toBe(1);
      expect(await client.basketEntry.count({ where: { customerID } })).toBe(0);
      expect(
        (
          await client.stripeCheckout.findFirstOrThrow({
            where: { order: { customerID } },
          })
        ).state,
      ).toBe('creating');
    });

    test('recovers an uncertain Stripe response idempotently without releasing stock', async () => {
      stripe.checkout.sessions.create.mockRejectedValueOnce(
        new Stripe.errors.StripeConnectionError({ message: 'Connection lost' }),
      );
      await expect(service.create(customerID)).rejects.toThrow(
        'Connection lost',
      );
      const checkout = await client.stripeCheckout.findFirstOrThrow({
        where: { order: { customerID } },
      });
      expect(checkout.state).toBe('creating');
      expect(
        (await client.product.findUniqueOrThrow({ where: { productID } }))
          .quantity,
      ).toBe(1);

      stripe.checkout.sessions.create.mockResolvedValueOnce({
        id: 'cs_test_fixture',
        metadata: { checkoutID: checkout.id },
        livemode: false,
        status: 'open',
      });
      await service.reconcile();
      expect((await checkouts.find(checkout.id)).state).toBe('open');
      expect(stripe.checkout.sessions.create).toHaveBeenCalledTimes(2);
      expect(stripe.checkout.sessions.create.mock.calls[0][1]).toEqual(
        stripe.checkout.sessions.create.mock.calls[1][1],
      );
      expect(
        (await client.product.findUniqueOrThrow({ where: { productID } }))
          .quantity,
      ).toBe(1);
    });

    test('cancellation expires the Stripe session before releasing stock', async () => {
      const { checkout, session } = await createCheckout();
      stripe.checkout.sessions.expire.mockRejectedValueOnce(
        new Error('Stripe unavailable'),
      );
      await expect(service.cancel(checkout.id, customerID)).rejects.toThrow(
        'Stripe unavailable',
      );
      expect(
        (await client.product.findUniqueOrThrow({ where: { productID } }))
          .quantity,
      ).toBe(1);
      stripe.checkout.sessions.expire.mockResolvedValueOnce({
        ...session,
        status: 'expired',
        payment_status: 'unpaid',
      });
      await service.cancel(checkout.id, customerID);
      expect((await checkouts.find(checkout.id)).state).toBe('cancelled');
      expect(
        (await client.product.findUniqueOrThrow({ where: { productID } }))
          .quantity,
      ).toBe(3);
    });

    test('an asynchronous payment failure releases the reservation', async () => {
      const { checkout, session } = await createCheckout();
      await service.processEvent({
        type: 'checkout.session.async_payment_failed',
        livemode: false,
        data: { object: { ...session, payment_status: 'unpaid' } },
      });
      expect((await checkouts.find(checkout.id)).state).toBe('cancelled');
      expect(
        (await client.product.findUniqueOrThrow({ where: { productID } }))
          .quantity,
      ).toBe(3);
    });

    test('rejects mismatched payment totals and conflicting outcomes', async () => {
      const { checkout, session } = await createCheckout();
      const event = {
        type: 'checkout.session.completed',
        livemode: false,
        data: { object: { ...session, amount_total: 1 } },
      };
      await expect(service.processEvent(event)).rejects.toThrow('total');
      expect((await checkouts.find(checkout.id)).state).toBe('open');
      await service.processEvent({ ...event, data: { object: session } });
      await expect(
        service.processEvent({
          ...event,
          type: 'checkout.session.expired',
          data: { object: session },
        }),
      ).rejects.toThrow('Conflicting');
      expect(
        (await client.product.findUniqueOrThrow({ where: { productID } }))
          .quantity,
      ).toBe(1);
    });

    test('recovers a reservation whose Stripe session creation was interrupted', async () => {
      const id = randomUUID();
      await orders.createOrder({ customerID, type: 'delivery' }, id);
      await client.stripeCheckout.update({
        where: { id },
        data: { createdAt: new Date(Date.now() - 6 * 60_000) },
      });
      stripe.checkout.sessions.list = vi.fn(() =>
        (async function* () {
          yield {
            id: 'cs_test_fixture',
            metadata: { checkoutID: id },
            livemode: false,
            status: 'open',
          };
        })(),
      );
      await service.reconcile();
      expect((await checkouts.find(id)).state).toBe('open');
      expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
      expect(
        (await client.product.findUniqueOrThrow({ where: { productID } }))
          .quantity,
      ).toBe(1);
    });
  },
);
