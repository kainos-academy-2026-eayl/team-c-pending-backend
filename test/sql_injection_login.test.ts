import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { PrismaPg } from '@prisma/adapter-pg';
import { hash } from 'bcryptjs';
import express from 'express';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
  vi,
} from 'vitest';
import loginRouter from '../src/controllers/login_controller.ts';
import { PrismaClient } from '../src/generated/prisma/client.ts';
import type { CustomerRepository } from '../src/prisma_repo/customer_repository.ts';

const injectionEmail = "' OR '1'='1' -- ";

test('login rejects an invalid SQL-like email before calling the service', async () => {
  const loginService = { login: vi.fn() };
  const app = express();
  app.use(express.json());
  app.locals.loginService = loginService;
  app.use(loginRouter);
  const server = app.listen(0, '127.0.0.1');

  try {
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Login test server did not start on a TCP port');
    }

    const response = await fetch(`http://127.0.0.1:${address.port}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: injectionEmail, password: 'Password123!' }),
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: 'Invalid login request',
    });
    expect(loginService.login).not.toHaveBeenCalled();
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

const connectionString = process.env.TEST_DATABASE_URL;

describe.skipIf(!connectionString)('login against PostgreSQL', () => {
  const ip = `test-${randomUUID()}`;
  let client: PrismaClient;
  let repository: CustomerRepository;
  let customerID: number | undefined;

  beforeAll(async () => {
    client = new PrismaClient({
      adapter: new PrismaPg({ connectionString }),
    });
    vi.doMock('../src/prismaClient.ts', () => ({ default: client }));
    const { CustomerRepository } = await import(
      '../src/prisma_repo/customer_repository.ts'
    );
    repository = new CustomerRepository();
  });

  afterEach(async () => {
    await client.passwordAttempts.deleteMany({ where: { ip } });
    if (customerID !== undefined) {
      await client.customer.deleteMany({ where: { customerID } });
      customerID = undefined;
    }
  });

  afterAll(async () => {
    vi.doUnmock('../src/prismaClient.ts');
    await client.$disconnect();
  });

  test('SQL-like input cannot match a customer or obtain a login token', async () => {
    const password = 'Password123!';
    const customer = await client.customer.create({
      data: {
        firstName: 'Test',
        lastName: 'Customer',
        email: `${randomUUID()}@example.test`,
        password: await hash(password, 4),
        role: 'customer',
      },
    });
    customerID = customer.customerID;
    const { LoginService } = await import('../src/services/login_service.ts');
    const service = new LoginService(repository, 'test-only-secret');

    await expect(service.login(customer.email, password, ip)).resolves.toEqual({
      success: true,
      token: expect.any(String),
    });
    await expect(repository.findByEmail(injectionEmail)).resolves.toBeNull();
    await expect(service.login(injectionEmail, password, ip)).resolves.toEqual({
      success: false,
      message: 'Incorrect username or password',
    });
    await expect(
      client.customer.findUnique({ where: { customerID } }),
    ).resolves.toEqual(customer);
  });
});
