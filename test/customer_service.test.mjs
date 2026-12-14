import { compare, getRounds } from 'bcryptjs';
import { expect, test, vi } from 'vitest';

vi.mock('../src/prismaClient.ts', () => {
  const prismaMock = {
    $transaction: vi.fn(),
    orderItem: { deleteMany: vi.fn() },
    order: { deleteMany: vi.fn() },
    basketEntry: { deleteMany: vi.fn() },
    stripeCheckout: {
      findFirst: vi.fn().mockResolvedValue(null),
      deleteMany: vi.fn(),
    },
    customer: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
  };
  prismaMock.$transaction.mockImplementation((callback) =>
    callback(prismaMock),
  );

  return { default: prismaMock };
});

import logger from '../src/lib/logger.ts';
import { CustomerRepository } from '../src/prisma_repo/customer_repository.ts';
import prisma from '../src/prismaClient.ts';
import { CustomerService } from '../src/services/customer_service.ts';

test('customer repository delegates all operations to Prisma', async () => {
  const customer = { customerID: 1, email: 'user@example.com', role: 'Admin' };
  const repository = new CustomerRepository();
  prisma.customer.findMany.mockResolvedValue([customer]);
  prisma.customer.findUnique.mockResolvedValue(customer);
  prisma.customer.create.mockResolvedValue(customer);
  prisma.customer.update.mockResolvedValue(customer);
  prisma.customer.delete.mockResolvedValue(customer);

  await expect(repository.findMany()).resolves.toEqual([customer]);
  await expect(repository.findByEmail(customer.email)).resolves.toBe(customer);
  expect(prisma.customer.findUnique).toHaveBeenLastCalledWith({
    where: { email: customer.email },
  });
  await expect(repository.findByID(customer.customerID)).resolves.toBe(
    customer,
  );
  expect(prisma.customer.findUnique).toHaveBeenLastCalledWith({
    where: { customerID: customer.customerID },
  });
  await expect(
    repository.create({
      firstname: 'Test',
      lastname: 'Customer',
      email: customer.email,
      password: 'hashed-password',
    }),
  ).resolves.toBe(customer);
  await expect(
    repository.update(customer.customerID, { firstname: 'Updated' }),
  ).resolves.toBe(customer);
  await expect(
    repository.update(customer.customerID, { password: 'updated-password' }),
  ).resolves.toBe(customer);
  expect(prisma.customer.update).toHaveBeenLastCalledWith({
    where: { customerID: customer.customerID },
    data: { password: expect.any(String) },
  });
  const storedPassword = prisma.customer.update.mock.lastCall[0].data.password;
  expect(storedPassword).not.toBe('updated-password');
  await expect(compare('updated-password', storedPassword)).resolves.toBe(true);
  expect(getRounds(storedPassword)).toBe(12);
  await expect(repository.delete(customer.customerID)).resolves.toBe(customer);
  expect(prisma.customer.delete).toHaveBeenLastCalledWith({
    where: { customerID: customer.customerID },
  });
});

test('customer service delegates its operations to the repository', async () => {
  const customer = { customerID: 1, email: 'user@example.com', role: 'Admin' };
  const repository = {
    findMany: vi.fn().mockResolvedValue([customer]),
    findByID: vi.fn().mockResolvedValue(customer),
    update: vi.fn().mockResolvedValue(customer),
    create: vi.fn().mockResolvedValue(customer),
  };
  const service = new CustomerService(repository);

  await expect(service.findAll(1)).resolves.toEqual([customer]);
  await expect(service.findByID(customer.customerID, 1)).resolves.toBe(
    customer,
  );
  const changes = { firstName: 'Updated' };
  await expect(service.update(customer.customerID, changes, 1)).resolves.toBe(
    customer,
  );
  const data = {
    firstname: 'Test',
    lastname: 'Customer',
    email: customer.email,
    password: 'hashed-password',
  };
  await expect(service.create(data)).resolves.toBe(customer);

  expect(repository.findMany).toHaveBeenCalledOnce();
  expect(repository.findByID).toHaveBeenCalledWith(customer.customerID);
  expect(repository.update).toHaveBeenCalledExactlyOnceWith(
    customer.customerID,
    changes,
  );
  expect(repository.create).toHaveBeenCalledExactlyOnceWith({
    ...data,
    role: 'customer',
    password: expect.any(String),
  });
  const storedPassword = repository.create.mock.calls[0][0].password;
  expect(storedPassword).not.toBe(data.password);
  await expect(compare(data.password, storedPassword)).resolves.toBe(true);
  expect(getRounds(storedPassword)).toBe(12);
});

test('customer updates allow the owner or an admin, and reject others', async () => {
  const repository = {
    findByID: vi.fn(async (id) =>
      id === 1
        ? { customerID: 1, role: 'customer' }
        : id === 2
          ? { customerID: 2, role: 'Admin' }
          : null,
    ),
    update: vi.fn().mockResolvedValue({ customerID: 1 }),
  };
  const service = new CustomerService(repository);
  await expect(service.update(1, { firstName: 'Owner' }, 1)).resolves.toEqual({
    customerID: 1,
  });
  await expect(service.update(1, { firstName: 'Admin' }, 2)).resolves.toEqual({
    customerID: 1,
  });
  await expect(service.update(2, { firstName: 'Other' }, 1)).rejects.toThrow(
    'not authorized',
  );
  await expect(service.update(3, { firstName: 'Deleted' }, 3)).rejects.toThrow(
    'not authorized',
  );
  expect(repository.update).toHaveBeenCalledTimes(2);
});

test('customer administration rejects non-admin users before repository access', async () => {
  const repository = {
    findByID: vi.fn().mockResolvedValue({ role: 'customer' }),
    findMany: vi.fn(),
    delete: vi.fn(),
    create: vi.fn(),
  };
  const service = new CustomerService(repository);
  await expect(service.findAll(1)).rejects.toThrow('not authorized');
  await expect(service.delete(2, 1)).rejects.toThrow('not authorized');
  await expect(
    service.createForAdmin(
      {
        firstName: 'A',
        lastName: 'B',
        email: 'a@example.com',
        password: 'password',
      },
      1,
    ),
  ).rejects.toThrow('not authorized');
  expect(repository.findMany).not.toHaveBeenCalled();
  expect(repository.delete).not.toHaveBeenCalled();
  expect(repository.create).not.toHaveBeenCalled();
});

test('audits a missing customer lookup as a failure', async () => {
  const audit = vi.spyOn(logger, 'audit').mockImplementation(() => {});
  const repository = {
    findByID: vi.fn(async (id) =>
      id === 1 ? { customerID: 1, role: 'admin' } : null,
    ),
  };

  try {
    await expect(
      new CustomerService(repository).findByID(2, 1),
    ).resolves.toBeNull();
    expect(audit).toHaveBeenCalledExactlyOnceWith('Admin action', {
      eventType: 'admin_audit',
      action: 'customer.read',
      actorID: 1,
      targetID: 2,
      outcome: 'failure',
    });
  } finally {
    audit.mockRestore();
  }
});

test('audits privileged customer actions and failures, but not self-service', async () => {
  const audit = vi.spyOn(logger, 'audit').mockImplementation(() => {});
  const repository = {
    findByID: vi.fn(async (id) => ({
      customerID: id,
      role: id === 1 ? 'admin' : 'customer',
    })),
    findMany: vi.fn().mockResolvedValue([]),
    update: vi.fn().mockResolvedValue({ customerID: 2 }),
    delete: vi.fn().mockRejectedValue(new Error('database details')),
    create: vi.fn().mockResolvedValue({ customerID: 3 }),
  };
  const service = new CustomerService(repository);

  try {
    await service.findAll(1);
    await service.findByID(1, 1);
    await service.findByID(2, 1);
    await service.update(1, { email: 'private@example.com' }, 1);
    await service.update(2, { email: 'private@example.com' }, 1);
    await expect(
      service.update(1, { firstName: 'Private' }, 2),
    ).rejects.toThrow();
    await expect(service.delete(2, 1)).rejects.toThrow('database details');
    await service.createForAdmin(
      {
        firstName: 'Private',
        lastName: 'Name',
        email: 'private@example.com',
        password: 'secret',
      },
      1,
    );

    expect(audit.mock.calls).toEqual([
      [
        'Admin action',
        {
          eventType: 'admin_audit',
          action: 'customer.list',
          actorID: 1,
          outcome: 'success',
        },
      ],
      [
        'Admin action',
        {
          eventType: 'admin_audit',
          action: 'customer.read',
          actorID: 1,
          targetID: 2,
          outcome: 'success',
        },
      ],
      [
        'Admin action',
        {
          eventType: 'admin_audit',
          action: 'customer.update',
          actorID: 1,
          targetID: 2,
          outcome: 'success',
        },
      ],
      [
        'Admin action',
        {
          eventType: 'admin_audit',
          action: 'customer.update',
          actorID: 2,
          targetID: 1,
          outcome: 'denied',
        },
      ],
      [
        'Admin action',
        {
          eventType: 'admin_audit',
          action: 'customer.delete',
          actorID: 1,
          targetID: 2,
          outcome: 'failure',
        },
      ],
      [
        'Admin action',
        {
          eventType: 'admin_audit',
          action: 'customer.create',
          actorID: 1,
          targetID: 3,
          outcome: 'success',
        },
      ],
    ]);
  } finally {
    audit.mockRestore();
  }
});
