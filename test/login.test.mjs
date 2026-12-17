import { once } from 'node:events';
import express from 'express';
import { beforeEach, expect, test, vi } from 'vitest';

vi.mock('bcryptjs', () => ({ compare: vi.fn() }));
vi.mock('jsonwebtoken', () => ({ default: { sign: vi.fn() } }));
vi.mock('../src/prismaClient.ts', () => ({
  default: {
    passwordAttempts: {
      findUnique: vi.fn(),
      update: vi.fn(),
      upsert: vi.fn(),
      deleteMany: vi.fn(),
    },
  },
}));

import { compare } from 'bcryptjs';
import jwt from 'jsonwebtoken';
import loginRouter from '../src/controllers/login_controller.ts';
import prisma from '../src/prismaClient.ts';
import { LoginService } from '../src/services/login_service.ts';

const ip = '192.0.2.1';

async function withLoginServer(loginService, run) {
  const app = express();
  app.use(express.json());
  app.locals.loginService = loginService;
  app.use(loginRouter);
  const server = app.listen(0, '127.0.0.1');

  try {
    await once(server, 'listening');
    await run(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

beforeEach(() => {
  vi.resetAllMocks();
  prisma.passwordAttempts.findUnique.mockResolvedValue(null);
});

test('login rejects invalid request bodies', async () => {
  const loginService = { login: vi.fn() };

  await withLoginServer(loginService, async (url) => {
    const response = await fetch(`${url}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'invalid', password: '' }),
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: 'Invalid login request',
    });
    expect(loginService.login).not.toHaveBeenCalled();
  });
});

test('login rejects requests without an original IP', async () => {
  const loginService = { login: vi.fn() };

  await withLoginServer(loginService, async (url) => {
    const response = await fetch(`${url}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'user@example.com', password: 'password' }),
    });

    expect(response.status).toBe(400);
    expect(loginService.login).not.toHaveBeenCalled();
  });
});

test('login rejects invalid credentials', async () => {
  const loginService = {
    login: vi.fn().mockResolvedValue({
      success: false,
      message: 'Incorrect username or password',
    }),
  };

  await withLoginServer(loginService, async (url) => {
    const response = await fetch(`${url}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'user@example.com',
        password: 'wrong-password',
        originalIp: ip,
      }),
    });

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      error: 'Incorrect username or password',
    });
    expect(loginService.login).toHaveBeenCalledExactlyOnceWith(
      'user@example.com',
      'wrong-password',
      ip,
    );
  });
});

test('login returns a bearer token when credentials are valid', async () => {
  const loginService = {
    login: vi.fn().mockResolvedValue({ success: true, token: 'signed-token' }),
  };

  await withLoginServer(loginService, async (url) => {
    const response = await fetch(`${url}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'user@example.com',
        password: 'correct-password',
        originalIp: ip,
      }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      success: true,
      token: 'signed-token',
    });
  });
});

test('login rejects and records attempts when the customer does not exist', async () => {
  const customerRepository = { findByEmail: vi.fn().mockResolvedValue(null) };
  const service = new LoginService(customerRepository, 'secret');

  await expect(
    service.login('user@example.com', 'password', ip),
  ).resolves.toEqual({
    success: false,
    message: 'Incorrect username or password',
  });
  expect(customerRepository.findByEmail).toHaveBeenCalledWith(
    'user@example.com',
  );
  expect(compare).not.toHaveBeenCalled();
  expect(prisma.passwordAttempts.upsert).toHaveBeenCalledWith(
    expect.objectContaining({
      where: { ip_email: { ip, email: 'user@example.com' } },
      create: expect.objectContaining({
        ip,
        email: 'user@example.com',
        attempts: 1,
      }),
    }),
  );
});

test('login rejects and records attempts when the password does not match', async () => {
  const customerRepository = {
    findByEmail: vi
      .fn()
      .mockResolvedValue({ customerID: 1, password: 'stored-hash' }),
  };
  compare.mockResolvedValue(false);
  const service = new LoginService(customerRepository, 'secret');

  await expect(service.login('user@example.com', 'wrong', ip)).resolves.toEqual(
    {
      success: false,
      message: 'Incorrect username or password',
    },
  );
  expect(compare).toHaveBeenCalledWith('wrong', 'stored-hash');
  expect(prisma.passwordAttempts.upsert).toHaveBeenCalledOnce();
  expect(jwt.sign).not.toHaveBeenCalled();
});

test('resets an expired lockout before recording a new failed attempt', async () => {
  const email = 'user@example.com';
  const customerRepository = { findByEmail: vi.fn().mockResolvedValue(null) };
  prisma.passwordAttempts.findUnique.mockResolvedValue({
    ip,
    email,
    attempts: 10,
    firstAttempt: new Date(Date.now() - 61 * 60 * 1000),
  });
  const service = new LoginService(customerRepository, 'secret');

  await expect(service.login(email, 'wrong', ip)).resolves.toEqual({
    success: false,
    message: 'Incorrect username or password',
  });
  expect(prisma.passwordAttempts.update).toHaveBeenCalledWith({
    where: { ip_email: { ip, email } },
    data: { attempts: 0, firstAttempt: expect.any(Date) },
  });
  expect(prisma.passwordAttempts.upsert).toHaveBeenCalledWith(
    expect.objectContaining({
      where: { ip_email: { ip, email } },
      update: expect.objectContaining({ attempts: { increment: 1 } }),
    }),
  );
  expect(
    prisma.passwordAttempts.update.mock.invocationCallOrder[0],
  ).toBeLessThan(prisma.passwordAttempts.upsert.mock.invocationCallOrder[0]);
});

test('expires each lockout one hour after the first failed attempt', async () => {
  vi.useFakeTimers();
  try {
    const start = new Date('2026-01-01T00:00:00Z').getTime();
    vi.setSystemTime(start);
    const email = 'user@example.com';
    const customerRepository = {
      findByEmail: vi
        .fn()
        .mockResolvedValue({ customerID: 1, password: 'stored-hash' }),
    };
    let attempts = null;
    prisma.passwordAttempts.findUnique.mockImplementation(async () => attempts);
    prisma.passwordAttempts.update.mockImplementation(async ({ data }) => {
      attempts = { ...attempts, ...data };
      return attempts;
    });
    prisma.passwordAttempts.upsert.mockImplementation(
      async ({ create, update }) => {
        attempts = attempts
          ? {
              ...attempts,
              attempts: attempts.attempts + update.attempts.increment,
            }
          : { ...create };
        return attempts;
      },
    );
    prisma.passwordAttempts.deleteMany.mockImplementation(async () => {
      attempts = null;
    });
    compare.mockImplementation(async (password) => password === 'correct');
    jwt.sign.mockReturnValue('signed-token');
    const service = new LoginService(customerRepository, 'secret');

    await service.login(email, 'wrong', ip);
    vi.setSystemTime(start + 59 * 60 * 1000);
    for (let i = 0; i < 9; i++) {
      await service.login(email, 'wrong', ip);
    }
    expect(attempts.firstAttempt.getTime()).toBe(start);
    await expect(service.login(email, 'correct', ip)).resolves.toMatchObject({
      success: false,
      message: expect.stringContaining('locked'),
    });

    vi.setSystemTime(start + 60 * 60 * 1000);
    await expect(service.login(email, 'wrong', ip)).resolves.toEqual({
      success: false,
      message: 'Incorrect username or password',
    });
    expect(attempts.attempts).toBe(1);
    expect(attempts.firstAttempt.getTime()).toBe(start + 60 * 60 * 1000);

    vi.setSystemTime(start + 119 * 60 * 1000);
    for (let i = 0; i < 9; i++) {
      await service.login(email, 'wrong', ip);
    }
    await expect(service.login(email, 'correct', ip)).resolves.toMatchObject({
      success: false,
      message: expect.stringContaining('locked'),
    });
    vi.setSystemTime(start + 120 * 60 * 1000);
    await expect(service.login(email, 'correct', ip)).resolves.toEqual({
      success: true,
      token: 'signed-token',
    });
    expect(attempts).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

test('login signs a token after the password matches', async () => {
  const customerRepository = {
    findByEmail: vi
      .fn()
      .mockResolvedValue({ customerID: 42, password: 'stored-hash' }),
  };
  compare.mockResolvedValue(true);
  jwt.sign.mockReturnValue('signed-token');
  const service = new LoginService(customerRepository, 'secret');

  await expect(
    service.login('user@example.com', 'correct', ip),
  ).resolves.toEqual({
    success: true,
    token: 'signed-token',
  });

  expect(prisma.passwordAttempts.deleteMany).toHaveBeenCalledWith({
    where: { ip, email: 'user@example.com' },
  });
  expect(jwt.sign).toHaveBeenCalledWith({}, 'secret', {
    algorithm: 'HS256',
    subject: '42',
    expiresIn: '1h',
  });
});

test('reauthentication uses the session customer and existing login lockout', async () => {
  const customerRepository = {
    findByID: vi.fn().mockResolvedValue({
      customerID: 42,
      email: 'user@example.com',
      password: 'stored-hash',
    }),
  };
  const service = new LoginService(customerRepository, 'secret');
  const login = vi.spyOn(service, 'login');
  const getCustomerID = vi.spyOn(service, 'getCustomerIDFromToken');

  login.mockResolvedValueOnce({ success: false, message: 'locked' });
  await expect(service.reauthenticate(42, 'wrong', ip)).resolves.toBe(false);
  expect(login).toHaveBeenCalledWith('user@example.com', 'wrong', ip);
  expect(getCustomerID).not.toHaveBeenCalled();

  login.mockResolvedValue({ success: true, token: 'signed-token' });
  getCustomerID.mockResolvedValueOnce(99).mockResolvedValueOnce(42);
  await expect(service.reauthenticate(42, 'correct', ip)).resolves.toBe(false);
  await expect(service.reauthenticate(42, 'correct', ip)).resolves.toBe(true);
});

test('reauthentication verifies the password and respects login lockout', async () => {
  const customer = {
    customerID: 42,
    email: 'user@example.com',
    password: 'stored-hash',
  };
  const service = new LoginService(
    {
      findByID: vi.fn().mockResolvedValue(customer),
      findByEmail: vi.fn().mockResolvedValue(customer),
    },
    'secret',
  );
  vi.spyOn(service, 'getCustomerIDFromToken').mockResolvedValue(42);
  compare.mockImplementation(async (password) => password === 'correct');
  jwt.sign.mockReturnValue('signed-token');

  await expect(service.reauthenticate(42, 'wrong', ip)).resolves.toBe(false);
  expect(prisma.passwordAttempts.upsert).toHaveBeenCalledOnce();
  await expect(service.reauthenticate(42, 'correct', ip)).resolves.toBe(true);
  prisma.passwordAttempts.findUnique.mockResolvedValue({
    attempts: 10,
    firstAttempt: new Date(),
  });
  await expect(service.reauthenticate(42, 'correct', ip)).resolves.toBe(false);
});

test.each([null, { password: null }])(
  'reauthentication rejects missing customers and accounts without passwords',
  async (customer) => {
    const service = new LoginService(
      { findByID: vi.fn().mockResolvedValue(customer) },
      'secret',
    );
    const login = vi.spyOn(service, 'login');

    await expect(service.reauthenticate(42, 'password', ip)).resolves.toBe(
      false,
    );
    expect(login).not.toHaveBeenCalled();
  },
);
