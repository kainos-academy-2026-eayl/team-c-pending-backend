import { afterEach, beforeEach, expect, test, vi } from 'vitest';

vi.mock('../src/prismaClient.ts', () => ({
  default: { $transaction: vi.fn(), $disconnect: vi.fn() },
}));

import prisma from '../src/prismaClient.ts';

const originalExitCode = process.exitCode;
let tx;

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  process.exitCode = originalExitCode;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  tx = {
    product: {
      findMany: vi.fn().mockResolvedValue([]),
      createMany: vi.fn().mockResolvedValue({ count: 13 }),
    },
  };
  prisma.$transaction.mockImplementation((callback) => callback(tx));
});

afterEach(() => {
  process.exitCode = originalExitCode;
  vi.restoreAllMocks();
});

test('inserts uniquely identified products without updating existing products', async () => {
  await import('../scripts/seed.ts');
  const { data, skipDuplicates } = tx.product.createMany.mock.calls[0][0];
  expect(data).toHaveLength(13);
  expect(new Set(data.map((product) => product.seedKey)).size).toBe(13);
  expect(skipDuplicates).toBe(true);
  expect(prisma.$disconnect).toHaveBeenCalledOnce();
});

test('includes the telescopic fork with its supplied details', async () => {
  await import('../scripts/seed.ts');
  const { data } = tx.product.createMany.mock.calls[0][0];
  expect(data).toContainEqual({
    seedKey: 'telescopic-fork',
    name: 'Telescopic Fork',
    price: 1000,
    description: 'There is a signed note from Dwight attached',
    image: '/telescopic-fork.png',
    category: 'Equipment',
    quantity: 1,
  });
});

test('refuses to insert when an unlinked product has the same name', async () => {
  tx.product.findMany
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ productID: 8, name: 'Shovel', seedKey: null }]);
  await import('../scripts/seed.ts');
  expect(tx.product.createMany).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(1);
  expect(console.error).toHaveBeenCalled();
  expect(prisma.$disconnect).toHaveBeenCalledOnce();
});

test('accepts a matching key inserted by a concurrent seed', async () => {
  tx.product.findMany
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([
      { productID: 8, name: 'Shovel', seedKey: 'shovel' },
    ]);
  await import('../scripts/seed.ts');
  expect(tx.product.createMany).toHaveBeenCalledOnce();
  expect(process.exitCode).toBe(originalExitCode);
});

test('reports insertion failures and disconnects', async () => {
  const error = new Error('insertion failed');
  tx.product.createMany.mockRejectedValue(error);
  await import('../scripts/seed.ts');
  expect(console.error).toHaveBeenCalledWith('Product seed failed:', error);
  expect(process.exitCode).toBe(1);
  expect(prisma.$disconnect).toHaveBeenCalledOnce();
});
