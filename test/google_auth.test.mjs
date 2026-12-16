import { once } from 'node:events';
import express from 'express';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import googleAuthRouter from '../src/controllers/google_auth_controller.ts';
import { GoogleAuthService } from '../src/services/google_auth_service.ts';
import { GoogleOAuthProvider } from '../src/services/google_oauth_provider.ts';

const verifiedClaims = {
  sub: 'google-subject',
  email: 'person@example.com',
  email_verified: true,
  given_name: 'Ada',
  family_name: 'Lovelace',
  nonce: 'expected-nonce',
};

function createProvider(claims = verifiedClaims) {
  const client = {
    getToken: vi
      .fn()
      .mockResolvedValue({ tokens: { id_token: 'google-id-token' } }),
    verifyIdToken: vi.fn().mockResolvedValue({
      getPayload: () => claims,
    }),
  };
  return {
    provider: new GoogleOAuthProvider(client, 'google-client-id'),
    client,
  };
}

async function withGoogleAuthServer(googleAuthService, loginService, run) {
  const app = express();
  app.use(express.json());
  app.locals.googleAuthService = googleAuthService;
  app.locals.loginService = loginService;
  app.use(googleAuthRouter);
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

test('Google OAuth exchanges a code and accepts only a verified email with the expected nonce', async () => {
  const { provider, client } = createProvider({
    ...verifiedClaims,
    email: 'Person@Example.com',
  });

  await expect(
    provider.verifyAuthorizationCode(
      'authorization-code',
      'a'.repeat(43),
      'expected-nonce',
    ),
  ).resolves.toEqual({
    subject: 'google-subject',
    email: 'person@example.com',
    firstName: 'Ada',
    lastName: 'Lovelace',
  });
  expect(client.getToken).toHaveBeenCalledWith({
    code: 'authorization-code',
    codeVerifier: 'a'.repeat(43),
  });
  expect(client.verifyIdToken).toHaveBeenCalledWith({
    idToken: 'google-id-token',
    audience: 'google-client-id',
  });
});

test.each([
  ['wrong nonce', { ...verifiedClaims, nonce: 'different-nonce' }],
  ['unverified email', { ...verifiedClaims, email_verified: false }],
  ['invalid email', { ...verifiedClaims, email: 'not-an-email' }],
])('Google OAuth rejects a %s', async (_label, claims) => {
  const { provider } = createProvider(claims);

  await expect(
    provider.verifyAuthorizationCode(
      'authorization-code',
      'a'.repeat(43),
      'expected-nonce',
    ),
  ).resolves.toBeNull();
});

describe('Google account sign-in', () => {
  let repository;
  let provider;
  let loginService;
  let service;

  beforeEach(() => {
    repository = {
      findByGoogleSubject: vi.fn().mockResolvedValue(null),
      findByEmailInsensitive: vi.fn().mockResolvedValue(null),
      createWithGoogleIdentity: vi.fn().mockResolvedValue({ customerID: 42 }),
      findGoogleSubjectForCustomer: vi.fn().mockResolvedValue(null),
      linkGoogleIdentity: vi.fn().mockResolvedValue({}),
    };
    provider = {
      verifyAuthorizationCode: vi.fn().mockResolvedValue({
        subject: 'google-subject',
        email: 'person@example.com',
        firstName: 'Ada',
        lastName: 'Lovelace',
      }),
    };
    loginService = { issueToken: vi.fn().mockReturnValue('app-token') };
    service = new GoogleAuthService(repository, provider, loginService);
  });

  test('creates a new account and returns the website session token', async () => {
    await expect(
      service.authenticate('code', 'verifier', 'nonce'),
    ).resolves.toEqual({ success: true, token: 'app-token' });
    expect(repository.createWithGoogleIdentity).toHaveBeenCalledWith({
      subject: 'google-subject',
      email: 'person@example.com',
      firstName: 'Ada',
      lastName: 'Lovelace',
    });
    expect(loginService.issueToken).toHaveBeenCalledWith(42);
  });

  test('signs in an already linked Google identity without creating an account', async () => {
    repository.findByGoogleSubject.mockResolvedValue({ customerID: 7 });

    await expect(
      service.authenticate('code', 'verifier', 'nonce'),
    ).resolves.toEqual({ success: true, token: 'app-token' });
    expect(repository.createWithGoogleIdentity).not.toHaveBeenCalled();
    expect(repository.findByEmailInsensitive).not.toHaveBeenCalled();
    expect(loginService.issueToken).toHaveBeenCalledWith(7);
  });

  test('does not silently link a Google identity to an existing email account', async () => {
    repository.findByEmailInsensitive.mockResolvedValue({ customerID: 12 });

    await expect(
      service.authenticate('code', 'verifier', 'nonce'),
    ).resolves.toEqual({ success: false, reason: 'email_exists' });
    expect(repository.createWithGoogleIdentity).not.toHaveBeenCalled();
    expect(loginService.issueToken).not.toHaveBeenCalled();
  });

  test('does not create an account when Google identity verification fails', async () => {
    provider.verifyAuthorizationCode.mockResolvedValue(null);

    await expect(
      service.authenticate('code', 'verifier', 'nonce'),
    ).resolves.toEqual({ success: false, reason: 'invalid_identity' });
    expect(repository.findByGoogleSubject).not.toHaveBeenCalled();
    expect(repository.createWithGoogleIdentity).not.toHaveBeenCalled();
  });

  test('links a Google identity only to the explicitly authenticated account', async () => {
    await expect(
      service.link(12, 'code', 'verifier', 'nonce'),
    ).resolves.toEqual({ success: true });
    expect(repository.linkGoogleIdentity).toHaveBeenCalledWith(
      12,
      'google-subject',
    );
  });

  test('refuses to take an identity already linked to a different account', async () => {
    repository.findByGoogleSubject.mockResolvedValue({ customerID: 7 });

    await expect(
      service.link(12, 'code', 'verifier', 'nonce'),
    ).resolves.toEqual({ success: false, reason: 'identity_in_use' });
    expect(repository.linkGoogleIdentity).not.toHaveBeenCalled();
  });
});

test('Google identity linking requires a valid existing account session', async () => {
  const googleAuthService = { link: vi.fn() };
  const loginService = {
    getCustomerIDFromToken: vi.fn().mockResolvedValue(null),
  };

  await withGoogleAuthServer(googleAuthService, loginService, async (url) => {
    const response = await fetch(`${url}/auth/google/link`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer invalid-token',
      },
      body: JSON.stringify({
        code: 'authorization-code',
        codeVerifier: 'a'.repeat(43),
        nonce: 'b'.repeat(43),
      }),
    });

    expect(response.status).toBe(401);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      error: 'Sign in again before linking Google',
    });
    expect(loginService.getCustomerIDFromToken).toHaveBeenCalledWith(
      'invalid-token',
    );
    expect(googleAuthService.link).not.toHaveBeenCalled();
  });
});
