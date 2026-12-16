import type {
  Credentials,
  LoginTicket,
  OAuth2Client,
} from 'google-auth-library';
import { z } from 'zod';

type GooglePayload = {
  sub?: string;
  email?: string;
  email_verified?: boolean;
  given_name?: string;
  family_name?: string;
  name?: string;
  nonce?: string;
};

type GoogleOAuthClient = Pick<OAuth2Client, 'getToken' | 'verifyIdToken'>;

const invalidTokenErrors = [
  'Wrong number of segments in token:',
  "Can't parse token envelope",
  "Can't parse token payload",
  'No pem found for envelope:',
  'Invalid token signature:',
  'No issue time in token:',
  'No expiration time in token:',
  'iat field using invalid format',
  'exp field using invalid format',
  'Expiration time too far in future:',
  'Token used too early,',
  'Token used too late,',
  'Invalid issuer,',
  'Wrong recipient, payload audience != requiredAudience',
  '"ES256" signatures must be',
];

export type GoogleProfile = {
  subject: string;
  email: string;
  firstName: string;
  lastName: string;
};

export class GoogleOAuthProvider {
  constructor(
    private client: GoogleOAuthClient,
    private clientId: string,
  ) {}

  async verifyAuthorizationCode(
    code: string,
    codeVerifier: string,
    expectedNonce: string,
  ): Promise<GoogleProfile | null> {
    let tokens: Credentials;
    try {
      ({ tokens } = await this.client.getToken({ code, codeVerifier }));
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'response' in error &&
        typeof error.response === 'object' &&
        error.response !== null &&
        'status' in error.response &&
        error.response.status === 400 &&
        'data' in error.response &&
        typeof error.response.data === 'object' &&
        error.response.data !== null &&
        'error' in error.response.data &&
        error.response.data.error === 'invalid_grant'
      ) {
        return null;
      }
      throw error;
    }
    if (!tokens.id_token) {
      return null;
    }

    let ticket: LoginTicket;
    try {
      ticket = await this.client.verifyIdToken({
        idToken: tokens.id_token,
        audience: this.clientId,
      });
    } catch (error) {
      if (
        error instanceof Error &&
        invalidTokenErrors.some((prefix) => error.message.startsWith(prefix))
      ) {
        return null;
      }
      throw error;
    }
    const payload = ticket.getPayload() as GooglePayload | undefined;
    if (
      !payload?.sub ||
      !payload.email ||
      payload.email_verified !== true ||
      payload.nonce !== expectedNonce
    ) {
      return null;
    }

    const email = payload.email.trim().toLowerCase();
    if (!z.email().safeParse(email).success) {
      return null;
    }
    const nameParts = (payload.name ?? '').trim().split(/\s+/).filter(Boolean);

    return {
      subject: payload.sub,
      email,
      firstName:
        payload.given_name?.trim() ||
        nameParts[0] ||
        email.slice(0, email.indexOf('@')),
      lastName: payload.family_name?.trim() || nameParts.slice(1).join(' '),
    };
  }
}
