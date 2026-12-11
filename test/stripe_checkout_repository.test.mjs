import { expect, test, vi } from 'vitest';
import { Prisma } from '../src/generated/prisma/client.ts';
import { StripeCheckoutRepository } from '../src/prisma_repo/stripe_checkout_repository.ts';

function setup() {
  const transaction = {
    stripeCheckout: {
      findUniqueOrThrow: vi.fn().mockResolvedValue({
        orderID: 8,
        order: {
          customerID: 42,
          orderItems: [{ productID: 7, quantity: 2 }],
        },
      }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    order: { update: vi.fn() },
    product: { update: vi.fn().mockResolvedValue({ hide: false }) },
    basketEntry: { upsert: vi.fn() },
  };
  const client = {
    stripeCheckout: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      updateMany: vi.fn(),
    },
    $transaction: vi.fn((callback) => callback(transaction)),
  };
  return {
    client,
    transaction,
    repository: new StripeCheckoutRepository(client),
  };
}

test('checkout access is scoped to the customer and session transitions are conditional', async () => {
  const { client, repository } = setup();
  await repository.find('checkout');
  await repository.findForCustomer('checkout', 42);
  expect(client.stripeCheckout.findFirst).toHaveBeenCalledWith(
    expect.objectContaining({
      where: { id: 'checkout', order: { customerID: 42 } },
    }),
  );
  await repository.attachSession('checkout', 'cs_test');
  expect(client.stripeCheckout.updateMany).toHaveBeenCalledWith({
    where: { id: 'checkout', state: 'creating', sessionID: null },
    data: { sessionID: 'cs_test', state: 'open' },
  });
  await repository.saveCreationParams('checkout', { mode: 'payment' });
  expect(client.stripeCheckout.updateMany).toHaveBeenCalledWith({
    where: {
      id: 'checkout',
      state: 'creating',
      sessionID: null,
      creationParams: { equals: Prisma.DbNull },
    },
    data: { creationParams: { mode: 'payment' } },
  });
  await repository.markProcessing('checkout', 'cs_test');
  expect(client.stripeCheckout.updateMany).toHaveBeenCalledWith({
    where: { id: 'checkout', sessionID: 'cs_test', state: 'open' },
    data: { state: 'processing' },
  });
  await repository.findUnfinished();
  expect(client.stripeCheckout.findMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: { state: { in: ['creating', 'open', 'processing'] } },
    }),
  );
});

test('cancellation restores stock but does not restore hidden products to the basket', async () => {
  const { transaction, repository } = setup();
  transaction.product.update.mockResolvedValue({ hide: true });
  await repository.finish('checkout', 'cs_test', 'cancelled');
  expect(transaction.product.update).toHaveBeenCalledOnce();
  expect(transaction.basketEntry.upsert).not.toHaveBeenCalled();
});

test('cancellation restores reserved stock and merges basket quantities once', async () => {
  const { transaction, repository } = setup();
  await expect(
    repository.finish('checkout', 'cs_test', 'cancelled'),
  ).resolves.toBe(true);
  expect(transaction.stripeCheckout.updateMany).toHaveBeenCalledWith({
    where: {
      id: 'checkout',
      sessionID: 'cs_test',
      state: { in: ['open', 'processing'] },
    },
    data: { state: 'cancelled' },
  });
  expect(transaction.order.update).toHaveBeenCalledWith({
    where: { orderID: 8 },
    data: { status: 'cancelled' },
  });
  expect(transaction.product.update).toHaveBeenCalledWith({
    where: { productID: 7 },
    data: { quantity: { increment: 2 } },
  });
  expect(transaction.basketEntry.upsert).toHaveBeenCalledWith({
    where: { customerID_productID: { customerID: 42, productID: 7 } },
    create: { customerID: 42, productID: 7, quantity: 2 },
    update: { quantity: { increment: 2 } },
  });

  vi.clearAllMocks();
  transaction.stripeCheckout.updateMany.mockResolvedValue({ count: 0 });
  await expect(
    repository.finish('checkout', 'cs_test', 'cancelled'),
  ).resolves.toBe(false);
  expect(transaction.order.update).not.toHaveBeenCalled();
  expect(transaction.product.update).not.toHaveBeenCalled();
  expect(transaction.basketEntry.upsert).not.toHaveBeenCalled();
});

test('a paid checkout never restores stock, and an uncreated session can only cancel creating reservations', async () => {
  const { transaction, repository } = setup();
  await expect(repository.finish('checkout', 'cs_test', 'paid')).resolves.toBe(
    true,
  );
  expect(transaction.order.update).toHaveBeenCalledWith({
    where: { orderID: 8 },
    data: { status: 'paid' },
  });
  expect(transaction.product.update).not.toHaveBeenCalled();
  expect(transaction.basketEntry.upsert).not.toHaveBeenCalled();

  await repository.finish('checkout', null, 'cancelled');
  expect(transaction.stripeCheckout.updateMany).toHaveBeenLastCalledWith({
    where: { id: 'checkout', sessionID: null, state: { in: ['creating'] } },
    data: { state: 'cancelled' },
  });
});
