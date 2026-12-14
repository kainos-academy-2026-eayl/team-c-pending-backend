import { expect, test, vi } from 'vitest';

vi.mock('../src/prismaClient.ts', () => ({
  default: {
    orderItem: { groupBy: vi.fn() },
    stripeCheckout: { findMany: vi.fn().mockResolvedValue([]) },
    $transaction: vi.fn(),
    product: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
  },
}));

import { ProductController } from '../src/controllers/product_controller.ts';
import logger from '../src/lib/logger.ts';
import { ProductRepository } from '../src/prisma_repo/product_repository.ts';
import prisma from '../src/prismaClient.ts';
import { AuthorizationService } from '../src/services/authorization_service.ts';
import OrderService from '../src/services/order_service.ts';
import { ProductService } from '../src/services/product_service.ts';

const authorization = { requireAdmin: vi.fn() };
prisma.$transaction.mockImplementation((callback) => callback(prisma));

test('product repository delegates all operations to Prisma', async () => {
  const data = {
    name: 'Desk lamp',
    price: 24.5,
    description: 'Adjustable task light',
    category: 'lighting',
    quantity: 8,
    image: 'https://example.com/lamp.png',
  };
  const product = { productID: 1, ...data };
  const repository = new ProductRepository();
  prisma.product.findMany.mockResolvedValue([product]);
  prisma.product.findUnique.mockResolvedValue(product);
  prisma.product.create.mockResolvedValue(product);
  prisma.product.update.mockResolvedValue(product);

  await expect(repository.findMany()).resolves.toEqual([product]);
  expect(prisma.product.findMany).toHaveBeenLastCalledWith({
    where: { hide: false },
  });
  await expect(repository.findManyForAdmin()).resolves.toEqual([product]);
  expect(prisma.product.findMany).toHaveBeenLastCalledWith();
  await expect(repository.findByCategory(data.category)).resolves.toEqual([
    product,
  ]);
  expect(prisma.product.findMany).toHaveBeenLastCalledWith({
    where: { category: data.category, hide: false },
  });
  await expect(repository.getProductCategories()).resolves.toEqual([
    data.category,
  ]);
  expect(prisma.product.findMany).toHaveBeenLastCalledWith({
    where: { hide: false },
    distinct: ['category'],
    select: { category: true },
  });
  await expect(repository.findByID(product.productID)).resolves.toBe(product);
  expect(prisma.product.findUnique).toHaveBeenLastCalledWith({
    where: { productID: product.productID, hide: false },
    include: {
      reviews: {
        include: {
          customer: {
            select: { customerID: true, firstName: true, lastName: true },
          },
        },
      },
    },
  });
  await expect(repository.create(data)).resolves.toBe(product);
  expect(prisma.product.create).toHaveBeenLastCalledWith({ data });
  const update = { quantity: 0 };
  await expect(repository.update(product.productID, update)).resolves.toBe(
    product,
  );
  expect(prisma.product.update).toHaveBeenLastCalledWith({
    where: { productID: product.productID },
    data: update,
  });
});

test.each([true, false])(
  'product visibility can be set to %s without deleting the product',
  async (hide) => {
    const product = { productID: 1, hide };
    prisma.product.update.mockResolvedValue(product);
    const repository = new ProductRepository();
    const service = new ProductService(repository, undefined, authorization);

    await expect(service.update(1, { hide }, 1)).resolves.toBe(product);
    expect(prisma.product.update).toHaveBeenLastCalledWith({
      where: { productID: 1 },
      data: hide ? { hide, basketEntries: { deleteMany: {} } } : { hide },
    });
    expect(prisma.product.delete).not.toHaveBeenCalled();
  },
);

test('hiding also preserves other product edits in the atomic basket removal', async () => {
  const data = { hide: true, name: 'Updated lamp', quantity: 8 };
  const product = { productID: 1, ...data };
  prisma.product.update.mockResolvedValue(product);

  await expect(new ProductRepository().update(1, data)).resolves.toBe(product);
  expect(prisma.product.update).toHaveBeenLastCalledWith({
    where: { productID: 1 },
    data: { ...data, basketEntries: { deleteMany: {} } },
  });
});

test('hiding with active checkouts requires and invokes preparation', async () => {
  const checkouts = [{ id: 'one', state: 'open', sessionID: 'cs_one' }];
  const product = { productID: 1, hide: true };
  prisma.product.update.mockResolvedValue(product);
  prisma.stripeCheckout.findMany
    .mockResolvedValueOnce(checkouts)
    .mockResolvedValueOnce(checkouts);
  const repository = new ProductRepository();
  await expect(repository.update(1, { hide: true })).rejects.toThrow(
    'payment is processing',
  );
  const prepare = vi.fn().mockResolvedValue(undefined);
  await expect(repository.update(1, { hide: true }, prepare)).resolves.toBe(
    product,
  );
  expect(prepare).toHaveBeenCalledExactlyOnceWith(checkouts);
});

test('best sellers rank by active units and restore database ranking order', async () => {
  prisma.orderItem.groupBy.mockResolvedValue([
    { productID: 9, _sum: { quantity: 20 } },
    { productID: 2, _sum: { quantity: 12 } },
  ]);
  prisma.product.findMany.mockResolvedValue([
    { productID: 2 },
    { productID: 9 },
  ]);
  const repository = new ProductRepository();
  await expect(repository.findBestSellers()).resolves.toEqual([
    { productID: 9 },
    { productID: 2 },
  ]);
  expect(prisma.orderItem.groupBy).toHaveBeenLastCalledWith({
    by: ['productID'],
    where: {
      quantity: { gt: 0 },
      itemStatus: { equals: 'active', mode: 'insensitive' },
      product: { hide: false },
      order: {
        status: {
          notIn: ['cancelled', 'canceled', 'refunded', 'awaiting_payment'],
          mode: 'insensitive',
        },
      },
    },
    _sum: { quantity: true },
    orderBy: [{ _sum: { quantity: 'desc' } }, { productID: 'asc' }],
    take: 12,
  });
  expect(prisma.product.findMany).toHaveBeenLastCalledWith({
    where: { productID: { in: [9, 2] } },
  });
});

test('best sellers exclude a product hidden after the ranking query', async () => {
  prisma.orderItem.groupBy.mockResolvedValue([
    { productID: 9 },
    { productID: 2 },
  ]);
  prisma.product.findMany.mockResolvedValue([
    { productID: 9, hide: true, price: 99 },
    { productID: 2, hide: false, price: 4 },
  ]);
  await expect(new ProductRepository().findBestSellers()).resolves.toEqual([
    { productID: 2, hide: false, price: 4 },
  ]);
});

test('best sellers return no products when there are no qualifying orders', async () => {
  prisma.orderItem.groupBy.mockResolvedValue([]);
  prisma.product.findMany.mockClear();
  await expect(new ProductRepository().findBestSellers()).resolves.toEqual([]);
  expect(prisma.product.findMany).not.toHaveBeenCalled();
});

test('best sellers report inconsistent product data', async () => {
  prisma.orderItem.groupBy.mockResolvedValue([{ productID: 9 }]);
  prisma.product.findMany.mockResolvedValue([]);
  await expect(new ProductRepository().findBestSellers()).rejects.toThrow(
    'Ranked product 9',
  );
});

test('product service delegates best-seller ranking', async () => {
  const products = [{ productID: 9 }];
  const repository = { findBestSellers: vi.fn().mockResolvedValue(products) };
  await expect(
    new ProductService(repository).findBestSellers(),
  ).resolves.toEqual(products);
  expect(repository.findBestSellers).toHaveBeenCalledOnce();
});

test.each([{ productID: 1, name: 'Desk lamp' }, null])(
  'product controller returns the product lookup result %j',
  async (product) => {
    const mockService = { findByID: vi.fn().mockResolvedValue(product) };
    const controller = new ProductController(mockService);
    const mockReq = { params: { productID: '1' } };
    const mockRes = {
      json: vi.fn(),
      status: vi.fn().mockReturnThis(),
    };

    await controller.getProductByID(mockReq, mockRes);

    expect(mockService.findByID).toHaveBeenCalledExactlyOnceWith(1);
    if (product) {
      expect(mockRes.json).toHaveBeenCalledWith(product);
    } else {
      expect(mockRes.status).toHaveBeenCalledWith(404);
    }
  },
);

test('hiding propagates failures from the atomic product and basket update', async () => {
  const error = new Error('Basket removal failed');
  prisma.product.update.mockRejectedValueOnce(error);

  await expect(new ProductRepository().update(1, { hide: true })).rejects.toBe(
    error,
  );
});

test.each([{ productID: 1, name: 'Desk lamp' }, null])(
  'product controller returns the product lookup result %j',
  async (product) => {
    prisma.product.findUnique.mockResolvedValue(product);
    const controller = new ProductController({});

    await expect(controller.findByProductID(1)).resolves.toBe(product);
    expect(prisma.product.findUnique).toHaveBeenLastCalledWith({
      where: { productID: 1 },
    });
  },
);

test('product service delegates its operations to the repository', async () => {
  const product = { productID: 1, name: 'Desk lamp', category: 'lighting' };
  const categories = ['lighting', 'kitchen'];
  const repository = {
    findMany: vi.fn().mockResolvedValue([product]),
    findManyForAdmin: vi.fn().mockResolvedValue([product]),
    findByID: vi.fn().mockResolvedValue(product),
    findByCategory: vi.fn().mockResolvedValue([product]),
    create: vi.fn().mockResolvedValue(product),
    getProductCategories: vi.fn().mockResolvedValue(categories),
  };
  const service = new ProductService(repository, undefined, authorization);

  await expect(service.findAll()).resolves.toEqual([product]);
  await expect(service.findAllForAdmin(1)).resolves.toEqual([product]);
  await expect(service.findByID(product.productID)).resolves.toBe(product);
  await expect(service.findByCategory(product.category)).resolves.toEqual([
    product,
  ]);
  await expect(service.getProductCategories()).resolves.toEqual(categories);

  const data = {
    name: 'Desk lamp',
    price: 24.5,
    description: 'Adjustable task light',
    category: 'lighting',
    quantity: 8,
    image: 'https://example.com/lamp.png',
  };
  await expect(service.create(data, 1)).resolves.toBe(product);

  expect(repository.findMany).toHaveBeenCalledOnce();
  expect(repository.findManyForAdmin).toHaveBeenCalledOnce();
  expect(repository.findByID).toHaveBeenCalledExactlyOnceWith(
    product.productID,
  );
  expect(repository.findByCategory).toHaveBeenCalledExactlyOnceWith(
    product.category,
  );
  expect(repository.getProductCategories).toHaveBeenCalledOnce();
  expect(repository.create).toHaveBeenCalledExactlyOnceWith(data);
});

test('privileged services reject non-admin and deleted users before repository access', async () => {
  const customers = {
    findByID: vi.fn(async (id) =>
      id === 1 ? { role: 'Admin' } : id === 2 ? { role: 'customer' } : null,
    ),
  };
  const auth = new AuthorizationService(customers);
  const products = {
    findManyForAdmin: vi.fn().mockResolvedValue([]),
    create: vi.fn(),
    update: vi.fn(),
  };
  const orders = { findAllForAdmin: vi.fn().mockResolvedValue([]) };
  const productService = new ProductService(products, undefined, auth);
  const orderService = new OrderService(orders, auth);

  for (const actorID of [2, 3]) {
    await expect(productService.findAllForAdmin(actorID)).rejects.toThrow(
      'not authorized',
    );
    await expect(productService.create({}, actorID)).rejects.toThrow(
      'not authorized',
    );
    await expect(
      productService.update(1, { hide: false }, actorID),
    ).rejects.toThrow('not authorized');
    await expect(orderService.findAllForAdmin(actorID)).rejects.toThrow(
      'not authorized',
    );
  }
  expect(products.findManyForAdmin).not.toHaveBeenCalled();
  expect(products.create).not.toHaveBeenCalled();
  expect(products.update).not.toHaveBeenCalled();
  expect(orders.findAllForAdmin).not.toHaveBeenCalled();
  await expect(productService.findAllForAdmin(1)).resolves.toEqual([]);
  await expect(orderService.findAllForAdmin(1)).resolves.toEqual([]);
});

test('audits privileged product and order operations, including failures', async () => {
  const audit = vi.spyOn(logger, 'audit').mockImplementation(() => {});
  const productRepository = {
    findManyForAdmin: vi.fn().mockResolvedValue([]),
    create: vi.fn().mockResolvedValue({ productID: 7 }),
    update: vi.fn().mockRejectedValue(new Error('database details')),
  };
  const products = new ProductService(
    productRepository,
    undefined,
    authorization,
  );
  const orders = new OrderService(
    { findAllForAdmin: vi.fn().mockResolvedValue([]) },
    authorization,
  );
  try {
    await products.findAllForAdmin(1);
    await products.create({ name: 'Private' }, 1);
    await expect(products.update(7, { name: 'Private' }, 1)).rejects.toThrow();
    await orders.findAllForAdmin(1);
    expect(audit.mock.calls).toEqual([
      [
        'Admin action',
        {
          eventType: 'admin_audit',
          action: 'product.list',
          actorID: 1,
          outcome: 'success',
        },
      ],
      [
        'Admin action',
        {
          eventType: 'admin_audit',
          action: 'product.create',
          actorID: 1,
          targetID: 7,
          outcome: 'success',
        },
      ],
      [
        'Admin action',
        {
          eventType: 'admin_audit',
          action: 'product.update',
          actorID: 1,
          targetID: 7,
          outcome: 'failure',
        },
      ],
      [
        'Admin action',
        {
          eventType: 'admin_audit',
          action: 'order.list',
          actorID: 1,
          outcome: 'success',
        },
      ],
    ]);
  } finally {
    audit.mockRestore();
  }
});
