import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { expect, test } from 'vitest';
import { PrismaClient } from '../src/generated/prisma/client.ts';
import BasketRepository from '../src/prisma_repo/basket_repository.ts';
import { OrderRepository } from '../src/prisma_repo/order_repository.ts';

const adminUrl = process.env.TEST_SEED_DATABASE_URL;
const run = promisify(execFile);

test.skipIf(!adminUrl)(
  'seed rolls back on failure, retries, and is safe across concurrent runs',
  async () => {
    const url = new URL(adminUrl);
    if (
      url.searchParams.has('host') ||
      url.searchParams.has('hostaddr') ||
      !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    ) {
      throw new Error('TEST_SEED_DATABASE_URL must point to local PostgreSQL');
    }

    const database = `seed_test_${randomUUID().replaceAll('-', '')}`;
    const admin = new pg.Pool({ connectionString: adminUrl });
    let created = false;
    let db;
    let prisma;
    try {
      await admin.query(`CREATE DATABASE "${database}"`);
      created = true;
      url.pathname = `/${database}`;
      const env = { ...process.env, DATABASE_URL: url.toString() };
      db = new pg.Pool({ connectionString: url.toString() });
      await run(
        process.execPath,
        [
          'node_modules/prisma/build/index.js',
          'migrate',
          'deploy',
          '--config',
          'prisma7.config.ts',
        ],
        { env },
      );
      await db.query(`
        CREATE FUNCTION reject_test_shovel() RETURNS trigger AS $$
        BEGIN
          IF NEW."seedKey" = 'shovel' THEN RAISE EXCEPTION 'injected seed failure'; END IF;
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;
        CREATE TRIGGER reject_test_shovel BEFORE INSERT ON "Product"
        FOR EACH ROW EXECUTE FUNCTION reject_test_shovel();
      `);
      const seed = () =>
        run(
          process.execPath,
          ['node_modules/tsx/dist/cli.mjs', 'scripts/seed.ts'],
          { env },
        );
      await expect(seed()).rejects.toThrow();
      let result = await db.query(
        'SELECT COUNT(*)::int AS count FROM "Product"',
      );
      expect(result.rows[0].count).toBe(0);
      await db.query('DROP TRIGGER reject_test_shovel ON "Product"');
      await Promise.all([seed(), seed()]);
      result = await db.query(
        'SELECT COUNT(*)::int AS count, COUNT(DISTINCT "seedKey")::int AS keys FROM "Product"',
      );
      expect(result.rows[0]).toEqual({ count: 13, keys: 13 });
      await db.query('UPDATE "Product" SET price = 42 WHERE "seedKey" = $1', [
        'shovel',
      ]);
      await seed();
      result = await db.query(
        'SELECT price, (SELECT COUNT(*)::int FROM "Product") AS count FROM "Product" WHERE "seedKey" = $1',
        ['shovel'],
      );
      expect(result.rows[0]).toEqual({ price: 42, count: 13 });
      prisma = new PrismaClient({
        adapter: new PrismaPg({ connectionString: url.toString() }),
      });
      const product = await prisma.product.findUniqueOrThrow({
        where: { seedKey: 'shovel' },
      });
      const customer = await prisma.customer.create({
        data: {
          firstName: 'Seed',
          lastName: 'Test',
          email: 'seed-test@example.test',
          password: 'test',
          role: 'customer',
        },
      });
      await prisma.basketEntry.create({
        data: {
          customerID: customer.customerID,
          productID: product.productID,
          quantity: 1,
        },
      });
      await prisma.order.create({
        data: {
          customerID: customer.customerID,
          type: 'delivery',
          orderItems: {
            create: {
              productID: product.productID,
              quantity: 1,
              unitPrice: 42,
            },
          },
        },
      });
      const basket = await new BasketRepository(prisma).getBasket(
        customer.customerID,
      );
      const orders = await new OrderRepository(prisma).findOrdersByCustomerID(
        customer.customerID,
      );
      expect(basket[0].product).not.toHaveProperty('seedKey');
      expect(orders[0].orderItems[0].product).not.toHaveProperty('seedKey');
    } finally {
      if (prisma) await prisma.$disconnect();
      if (db) await db.end();
      if (created)
        await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
      await admin.end();
    }
  },
  90000,
);
