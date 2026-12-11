import { once } from 'node:events';
import { hash } from 'bcryptjs';
import express from 'express';
import { expect, test, vi } from 'vitest';

vi.mock('../src/prismaClient.ts', () => ({
  default: {
    passwordAttempts: {
      findUnique: vi.fn(),
      upsert: vi.fn(),
      deleteMany: vi.fn(),
    },
  },
}));

import loginRouter from '../src/controllers/login_controller.ts';
import prisma from '../src/prismaClient.ts';
import { LoginService } from '../src/services/login_service.ts';

test('locks out a login after ten failed attempts, even with the correct password', async () => {
  const email = 'user@example.com';
  const originalIp = '192.0.2.1';
  const customerRepository = {
    findByEmail: vi.fn().mockResolvedValue({
      customerID: 1,
      password: await hash('correct-password', 4),
    }),
  };
  let attempts = null;
  prisma.passwordAttempts.findUnique.mockImplementation(async () => attempts);
  prisma.passwordAttempts.upsert.mockImplementation(
    async ({ create, update }) => {
      attempts = attempts
        ? {
            ...attempts,
            attempts: attempts.attempts + update.attempts.increment,
            lastAttempt: update.lastAttempt,
          }
        : { ...create };
      return attempts;
    },
  );

  const app = express();
  app.use(express.json());
  app.locals.loginService = new LoginService(customerRepository, 'test-secret');
  app.use(loginRouter);
  const server = app.listen(0, '127.0.0.1');

  try {
    await once(server, 'listening');
    const url = `http://127.0.0.1:${server.address().port}/login`;
    const login = (password) =>
      fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password, originalIp }),
      });

    for (let i = 0; i < 10; i++) {
      const response = await login('wrong-password');
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({
        error: 'Incorrect username or password',
      });
    }

    const lockedResponse = await login('correct-password');
    expect(lockedResponse.status).toBe(401);
    expect(await lockedResponse.json()).toEqual({
      error:
        'Your account has been locked because of multiple failed login attempts. Please contact support.',
    });
    expect(prisma.passwordAttempts.deleteMany).not.toHaveBeenCalled();
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});
