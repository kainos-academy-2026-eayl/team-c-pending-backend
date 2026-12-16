import type { OAuth2Client } from 'google-auth-library';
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
    const { tokens } = await this.client.getToken({ code, codeVerifier });
    if (!tokens.id_token) {
      return null;
    }

    const ticket = await this.client.verifyIdToken({
      idToken: tokens.id_token,
      audience: this.clientId,
    });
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
