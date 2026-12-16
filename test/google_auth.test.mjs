import { once } from 'node:events';
import express from 'express';
import { OAuth2Client } from 'google-auth-library';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import googleAuthRouter from '../src/controllers/google_auth_controller.ts';
import { Prisma } from '../src/generated/prisma/client.ts';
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

function uniqueConstraintError() {
  return new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
    code: 'P2002',
    clientVersion: 'test',
  });
}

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

async function withGoogleAuthServer(
  googleAuthService,
  loginService,
  run,
  omitRequestIp = false,
) {
  const app = express();
  app.use(express.json());
  if (omitRequestIp) {
    app.use((req, _res, next) => {
      Object.defineProperty(req, 'ip', { value: undefined });
      next();
    });
  }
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
  ['missing subject', { ...verifiedClaims, sub: undefined }],
  ['missing email', { ...verifiedClaims, email: undefined }],
  ['missing claims', null],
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

test('Google OAuth rejects a token response without an ID token', async () => {
  const { provider, client } = createProvider();
  client.getToken.mockResolvedValue({ tokens: {} });

  await expect(
    provider.verifyAuthorizationCode(
      'authorization-code',
      'a'.repeat(43),
      'expected-nonce',
    ),
  ).resolves.toBeNull();
  expect(client.verifyIdToken).not.toHaveBeenCalled();
});

test('Google OAuth rejects an expired, replayed, or PKCE-invalid authorization code', async () => {
  const { provider, client } = createProvider();
  client.getToken.mockRejectedValue({
    response: { status: 400, data: { error: 'invalid_grant' } },
  });

  await expect(
    provider.verifyAuthorizationCode('code', 'a'.repeat(43), 'expected-nonce'),
  ).resolves.toBeNull();
  expect(client.verifyIdToken).not.toHaveBeenCalled();
});

test('Google OAuth rejects an invalid ID token from the real verifier', async () => {
  const client = new OAuth2Client('google-client-id');
  vi.spyOn(client, 'getToken').mockResolvedValue({
    tokens: { id_token: 'invalid-token' },
  });
  vi.spyOn(client, 'getFederatedSignonCertsAsync').mockResolvedValue({
    certs: {},
  });
  const provider = new GoogleOAuthProvider(client, 'google-client-id');

  await expect(
    provider.verifyAuthorizationCode('code', 'a'.repeat(43), 'expected-nonce'),
  ).resolves.toBeNull();
});

test.each([
  ['getToken', { response: { status: 503, data: { error: 'invalid_grant' } } }],
  [
    'getToken',
    { response: { status: 400, data: { error: 'invalid_client' } } },
  ],
  ['getToken', new Error('network unavailable')],
  [
    'verifyIdToken',
    new Error(
      'Failed to retrieve verification certificates: network unavailable',
    ),
  ],
  ['verifyIdToken', new Error('unexpected verification failure')],
])(
  'Google OAuth preserves infrastructure errors from %s',
  async (method, error) => {
    const { provider, client } = createProvider();
    client[method].mockRejectedValue(error);

    await expect(
      provider.verifyAuthorizationCode(
        'code',
        'a'.repeat(43),
        'expected-nonce',
      ),
    ).rejects.toBe(error);
  },
);

test.each([
  [
    {
      ...verifiedClaims,
      given_name: undefined,
      family_name: undefined,
      name: 'Ada Augusta Lovelace',
    },
    { firstName: 'Ada', lastName: 'Augusta Lovelace' },
  ],
  [
    {
      ...verifiedClaims,
      given_name: ' ',
      family_name: ' ',
      name: 'Ada Lovelace',
    },
    { firstName: 'Ada', lastName: 'Lovelace' },
  ],
  [
    {
      ...verifiedClaims,
      given_name: undefined,
      family_name: undefined,
      name: undefined,
    },
    { firstName: 'person', lastName: '' },
  ],
])(
  'Google OAuth derives profile names when Google omits them',
  async (claims, names) => {
    const { provider } = createProvider(claims);

    await expect(
      provider.verifyAuthorizationCode(
        'authorization-code',
        'a'.repeat(43),
        'expected-nonce',
      ),
    ).resolves.toMatchObject(names);
  },
);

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

  test('recovers a concurrent account creation for the same Google identity', async () => {
    repository.findByGoogleSubject
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ customerID: 73 });
    repository.createWithGoogleIdentity.mockRejectedValue(
      uniqueConstraintError(),
    );

    await expect(
      service.authenticate('code', 'verifier', 'nonce'),
    ).resolves.toEqual({ success: true, token: 'app-token' });
    expect(loginService.issueToken).toHaveBeenCalledWith(73);
  });

  test('reports an email conflict when a concurrent account creation wins by email', async () => {
    repository.createWithGoogleIdentity.mockRejectedValue(
      uniqueConstraintError(),
    );

    await expect(
      service.authenticate('code', 'verifier', 'nonce'),
    ).resolves.toEqual({ success: false, reason: 'email_exists' });
  });

  test('propagates unexpected account creation failures', async () => {
    const error = new Error('Database unavailable');
    repository.createWithGoogleIdentity.mockRejectedValue(error);

    await expect(
      service.authenticate('code', 'verifier', 'nonce'),
    ).rejects.toBe(error);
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

  test('treats linking the same identity to the same account as success', async () => {
    repository.findByGoogleSubject.mockResolvedValue({ customerID: 12 });

    await expect(
      service.link(12, 'code', 'verifier', 'nonce'),
    ).resolves.toEqual({ success: true });
    expect(repository.linkGoogleIdentity).not.toHaveBeenCalled();
    expect(repository.findGoogleSubjectForCustomer).not.toHaveBeenCalled();
  });

  test('refuses to take an identity already linked to a different account', async () => {
    repository.findByGoogleSubject.mockResolvedValue({ customerID: 7 });

    await expect(
      service.link(12, 'code', 'verifier', 'nonce'),
    ).resolves.toEqual({ success: false, reason: 'identity_in_use' });
    expect(repository.linkGoogleIdentity).not.toHaveBeenCalled();
  });

  test('does not link a second Google identity to an already linked account', async () => {
    repository.findGoogleSubjectForCustomer.mockResolvedValue(
      'existing-subject',
    );

    await expect(
      service.link(12, 'code', 'verifier', 'nonce'),
    ).resolves.toEqual({
      success: false,
      reason: 'account_already_linked',
    });
    expect(repository.linkGoogleIdentity).not.toHaveBeenCalled();
  });

  test('rejects linking when Google identity verification fails', async () => {
    provider.verifyAuthorizationCode.mockResolvedValue(null);

    await expect(
      service.link(12, 'code', 'verifier', 'nonce'),
    ).resolves.toEqual({ success: false, reason: 'invalid_identity' });
    expect(repository.findByGoogleSubject).not.toHaveBeenCalled();
  });

  test.each([
    ['same account identity race', { customerID: 12 }, null, { success: true }],
    [
      'identity linked elsewhere',
      { customerID: 99 },
      null,
      { success: false, reason: 'identity_in_use' },
    ],
    [
      'another identity linked to this account',
      null,
      'existing-subject',
      { success: false, reason: 'account_already_linked' },
    ],
    [
      'identity race without a visible winner',
      null,
      null,
      { success: false, reason: 'identity_in_use' },
    ],
  ])(
    'resolves a concurrent identity link: %s',
    async (_label, linked, subject, expected) => {
      repository.linkGoogleIdentity.mockRejectedValue(uniqueConstraintError());
      repository.findByGoogleSubject
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(linked);
      repository.findGoogleSubjectForCustomer
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(subject);

      await expect(
        service.link(12, 'code', 'verifier', 'nonce'),
      ).resolves.toEqual(expected);
    },
  );

  test('propagates unexpected identity link failures', async () => {
    const error = new Error('Database unavailable');
    repository.linkGoogleIdentity.mockRejectedValue(error);

    await expect(service.link(12, 'code', 'verifier', 'nonce')).rejects.toBe(
      error,
    );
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
        password: 'account-password',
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

const validAuthorization = {
  code: 'authorization-code',
  codeVerifier: 'a'.repeat(43),
  nonce: 'b'.repeat(43),
};

const validLink = { ...validAuthorization, password: 'account-password' };

async function postJson(url, path, body, headers = {}) {
  return fetch(`${url}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

test.each([
  [
    '/auth/google',
    'getToken',
    { response: { status: 400, data: { error: 'invalid_grant' } } },
  ],
  [
    '/auth/google/link',
    'getToken',
    { response: { status: 400, data: { error: 'invalid_grant' } } },
  ],
  [
    '/auth/google',
    'verifyIdToken',
    new Error('Invalid token signature: token'),
  ],
  [
    '/auth/google/link',
    'verifyIdToken',
    new Error('Token used too late, expired'),
  ],
])(
  'Google auth returns 401 for rejected credentials: %s (%s)',
  async (path, method, error) => {
    const { provider, client } = createProvider();
    client[method].mockRejectedValue(error);
    const loginService = {
      getCustomerIDFromToken: vi.fn().mockResolvedValue(24),
      reauthenticate: vi.fn().mockResolvedValue(true),
    };
    const service = new GoogleAuthService({}, provider, loginService);

    await withGoogleAuthServer(service, loginService, async (url) => {
      const response = await postJson(
        url,
        path,
        path === '/auth/google/link' ? validLink : validAuthorization,
        { Authorization: ['Bearer', 'website-token'].join(' ') },
      );

      expect(response.status).toBe(401);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({
        error: 'Google could not verify this account',
      });
    });
  },
);

test.each([
  ['/auth/google', { ...validAuthorization, code: '' }],
  ['/auth/google/link', { ...validLink, nonce: 'invalid' }],
  ['/auth/google/link', validAuthorization],
  ['/auth/google/link', { ...validLink, password: '' }],
])('Google auth route rejects invalid input: %s', async (path, body) => {
  await withGoogleAuthServer({}, {}, async (url) => {
    const response = await postJson(url, path, body);

    expect(response.status).toBe(400);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      error: 'Invalid Google authorization response',
    });
  });
});

test.each(['/auth/google', '/auth/google/link'])(
  'Google auth route reports missing configuration: %s',
  async (path) => {
    await withGoogleAuthServer(undefined, {}, async (url) => {
      const response = await postJson(
        url,
        path,
        path === '/auth/google/link' ? validLink : validAuthorization,
      );

      expect(response.status).toBe(503);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({
        error: 'Google sign-in is not configured',
      });
    });
  },
);

test.each([
  [
    { success: false, reason: 'email_exists' },
    409,
    'An account with this email already exists. Sign in with your password first.',
  ],
  [
    { success: false, reason: 'invalid_identity' },
    401,
    'Google could not verify this account',
  ],
])(
  'Google sign-in maps service failures to HTTP responses',
  async (result, status, error) => {
    const googleAuthService = {
      authenticate: vi.fn().mockResolvedValue(result),
    };

    await withGoogleAuthServer(googleAuthService, {}, async (url) => {
      const response = await postJson(url, '/auth/google', validAuthorization);

      expect(response.status).toBe(status);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({ error });
      expect(googleAuthService.authenticate).toHaveBeenCalledWith(
        validAuthorization.code,
        validAuthorization.codeVerifier,
        validAuthorization.nonce,
      );
    });
  },
);

test('Google sign-in returns the website session token', async () => {
  const googleAuthService = {
    authenticate: vi.fn().mockResolvedValue({
      success: true,
      token: 'website-token',
    }),
  };

  await withGoogleAuthServer(googleAuthService, {}, async (url) => {
    const response = await postJson(url, '/auth/google', validAuthorization);

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      success: true,
      token: 'website-token',
    });
  });
});

test.each([
  [undefined, false],
  ['Basic invalid-token', false],
  ['Bearer invalid-token', true],
])(
  'Google linking requires a bearer token (%s)',
  async (authorization, checked) => {
    const googleAuthService = { link: vi.fn() };
    const loginService = {
      getCustomerIDFromToken: vi.fn().mockResolvedValue(null),
    };

    await withGoogleAuthServer(googleAuthService, loginService, async (url) => {
      const headers = authorization ? { Authorization: authorization } : {};
      const response = await postJson(
        url,
        '/auth/google/link',
        validLink,
        headers,
      );

      expect(response.status).toBe(401);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({
        error: 'Sign in again before linking Google',
      });
      expect(loginService.getCustomerIDFromToken).toHaveBeenCalledTimes(
        checked ? 1 : 0,
      );
      expect(googleAuthService.link).not.toHaveBeenCalled();
    });
  },
);

test.each([
  [
    { success: false, reason: 'invalid_identity' },
    401,
    'Google could not verify this account',
  ],
  [
    { success: false, reason: 'identity_in_use' },
    409,
    'This Google account is already linked to another account',
  ],
  [
    { success: false, reason: 'account_already_linked' },
    409,
    'A Google account is already linked to this account',
  ],
])(
  'Google linking maps service failures to HTTP responses',
  async (result, status, error) => {
    const googleAuthService = { link: vi.fn().mockResolvedValue(result) };
    const loginService = {
      getCustomerIDFromToken: vi.fn().mockResolvedValue(24),
      reauthenticate: vi.fn().mockResolvedValue(true),
    };

    await withGoogleAuthServer(googleAuthService, loginService, async (url) => {
      const response = await postJson(url, '/auth/google/link', validLink, {
        Authorization: 'Bearer website-token',
      });

      expect(response.status).toBe(status);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({ error });
      expect(googleAuthService.link).toHaveBeenCalledWith(
        24,
        validAuthorization.code,
        validAuthorization.codeVerifier,
        validAuthorization.nonce,
      );
      expect(loginService.reauthenticate).toHaveBeenCalledWith(
        24,
        validLink.password,
        expect.any(String),
      );
    });
  },
);

test('Google linking reports success after linking the verified identity', async () => {
  const googleAuthService = {
    link: vi.fn().mockResolvedValue({ success: true }),
  };
  const loginService = {
    getCustomerIDFromToken: vi.fn().mockResolvedValue(24),
    reauthenticate: vi.fn().mockResolvedValue(true),
  };

  await withGoogleAuthServer(googleAuthService, loginService, async (url) => {
    const response = await postJson(url, '/auth/google/link', validLink, {
      Authorization: 'Bearer website-token',
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ success: true });
  });
});

test('Google linking uses the fallback client IP when the request IP is unavailable', async () => {
  const googleAuthService = {
    link: vi.fn().mockResolvedValue({ success: true }),
  };
  const loginService = {
    getCustomerIDFromToken: vi.fn().mockResolvedValue(24),
    reauthenticate: vi.fn().mockResolvedValue(true),
  };

  await withGoogleAuthServer(
    googleAuthService,
    loginService,
    async (url) => {
      const response = await postJson(url, '/auth/google/link', validLink, {
        Authorization: 'Bearer website-token',
      });

      expect(response.status).toBe(200);
      expect(loginService.reauthenticate).toHaveBeenCalledWith(
        24,
        validLink.password,
        'unknown',
      );
    },
    true,
  );
});

test('Google linking rejects an incorrect password before verifying Google identity', async () => {
  const googleAuthService = { link: vi.fn() };
  const loginService = {
    getCustomerIDFromToken: vi.fn().mockResolvedValue(24),
    reauthenticate: vi.fn().mockResolvedValue(false),
  };

  await withGoogleAuthServer(googleAuthService, loginService, async (url) => {
    const response = await postJson(url, '/auth/google/link', validLink, {
      Authorization: ['Bearer', 'website-token'].join(' '),
    });

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      error: 'Password confirmation failed',
    });
    expect(loginService.reauthenticate).toHaveBeenCalledWith(
      24,
      validLink.password,
      expect.any(String),
    );
    expect(googleAuthService.link).not.toHaveBeenCalled();
  });
});
