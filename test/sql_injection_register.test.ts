import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { PrismaPg } from '@prisma/adapter-pg';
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
import registrationRouter from '../src/controllers/registration_controller.ts';
import { PrismaClient } from '../src/generated/prisma/client.ts';
import type { CustomerRepository } from '../src/prisma_repo/customer_repository.ts';
import { CustomerService } from '../src/services/customer_service.ts';

const injectionText = "' OR '1'='1' --";

async function withRegistrationServer(
  customerService: Pick<CustomerService, 'create'>,
  run: (url: string) => Promise<void>,
) {
  const app = express();
  app.use(express.json());
  app.locals.customerService = customerService;
  app.locals.loginService = {
    issueToken: vi.fn().mockReturnValue('test-token'),
  };
  app.use(registrationRouter);
  const server = app.listen(0, '127.0.0.1');

  try {
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Registration test server did not start on a TCP port');
    }
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

test('registration rejects an invalid SQL-like email before creating a customer', async () => {
  const customerService = { create: vi.fn() };

  await withRegistrationServer(customerService, async (url) => {
    const response = await fetch(`${url}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        firstName: 'Test',
        lastName: 'Customer',
        email: injectionText,
        password: 'Password123!',
      }),
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: 'Invalid registration request',
    });
    expect(customerService.create).not.toHaveBeenCalled();
  });
});

const connectionString = process.env.TEST_DATABASE_URL;

describe.skipIf(!connectionString)('registration against PostgreSQL', () => {
  let client: PrismaClient;
  let repository: CustomerRepository;
  let testEmails: string[] = [];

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
    await client.customer.deleteMany({ where: { email: { in: testEmails } } });
    testEmails = [];
  });

  afterAll(async () => {
    vi.doUnmock('../src/prismaClient.ts');
    await client.$disconnect();
  });

  test('stores SQL-like names as text without changing another customer', async () => {
    const existingEmail = `${randomUUID()}@example.test`;
    const registrationEmail = `${randomUUID()}@example.test`;
    testEmails = [existingEmail, registrationEmail];
    const existingCustomer = await client.customer.create({
      data: {
        firstName: 'Existing',
        lastName: 'Customer',
        email: existingEmail,
        password: 'test-hash',
        role: 'customer',
      },
    });

    await withRegistrationServer(
      new CustomerService(repository),
      async (url) => {
        const response = await fetch(`${url}/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            firstName: injectionText,
            lastName: 'Customer',
            email: registrationEmail,
            password: 'Password123!',
          }),
        });

        expect(response.status).toBe(201);
        expect(await response.json()).toMatchObject({
          firstName: injectionText,
          email: registrationEmail,
        });
      },
    );

    await expect(
      client.customer.findUnique({ where: { email: registrationEmail } }),
    ).resolves.toMatchObject({ firstName: injectionText });
    await expect(
      client.customer.findUnique({ where: { email: existingEmail } }),
    ).resolves.toEqual(existingCustomer);
  });
});
