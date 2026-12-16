import { Prisma } from '../generated/prisma/client';
import type { CustomerRepository } from '../prisma_repo/customer_repository';
import type { GoogleOAuthProvider } from './google_oauth_provider';
import type { LoginService } from './login_service';

export type GoogleAuthResult =
  | { success: true; token: string }
  | { success: false; reason: 'invalid_identity' | 'email_exists' };

export type GoogleLinkResult =
  | { success: true }
  | {
      success: false;
      reason: 'invalid_identity' | 'identity_in_use' | 'account_already_linked';
    };

export class GoogleAuthService {
  constructor(
    private customerRepository: CustomerRepository,
    private googleProvider: GoogleOAuthProvider,
    private loginService: LoginService,
  ) {}

  async authenticate(
    code: string,
    codeVerifier: string,
    nonce: string,
  ): Promise<GoogleAuthResult> {
    const profile = await this.googleProvider.verifyAuthorizationCode(
      code,
      codeVerifier,
      nonce,
    );
    if (!profile) {
      return { success: false, reason: 'invalid_identity' };
    }

    const linkedCustomer = await this.customerRepository.findByGoogleSubject(
      profile.subject,
    );
    if (linkedCustomer) {
      return {
        success: true,
        token: this.loginService.issueToken(linkedCustomer.customerID),
      };
    }

    if (await this.customerRepository.findByEmailInsensitive(profile.email)) {
      return { success: false, reason: 'email_exists' };
    }

    try {
      const customer =
        await this.customerRepository.createWithGoogleIdentity(profile);
      return {
        success: true,
        token: this.loginService.issueToken(customer.customerID),
      };
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const concurrentCustomer =
          await this.customerRepository.findByGoogleSubject(profile.subject);
        if (concurrentCustomer) {
          return {
            success: true,
            token: this.loginService.issueToken(concurrentCustomer.customerID),
          };
        }
        return { success: false, reason: 'email_exists' };
      }

      throw error;
    }
  }

  async link(
    customerID: number,
    code: string,
    codeVerifier: string,
    nonce: string,
  ): Promise<GoogleLinkResult> {
    const profile = await this.googleProvider.verifyAuthorizationCode(
      code,
      codeVerifier,
      nonce,
    );
    if (!profile) {
      return { success: false, reason: 'invalid_identity' };
    }

    const linkedCustomer = await this.customerRepository.findByGoogleSubject(
      profile.subject,
    );
    if (linkedCustomer) {
      return linkedCustomer.customerID === customerID
        ? { success: true }
        : { success: false, reason: 'identity_in_use' };
    }

    if (
      await this.customerRepository.findGoogleSubjectForCustomer(customerID)
    ) {
      return { success: false, reason: 'account_already_linked' };
    }

    try {
      await this.customerRepository.linkGoogleIdentity(
        customerID,
        profile.subject,
      );
      return { success: true };
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const [customerForIdentity, subjectForCustomer] = await Promise.all([
          this.customerRepository.findByGoogleSubject(profile.subject),
          this.customerRepository.findGoogleSubjectForCustomer(customerID),
        ]);
        if (customerForIdentity?.customerID === customerID) {
          return { success: true };
        }
        return customerForIdentity
          ? { success: false, reason: 'identity_in_use' }
          : subjectForCustomer
            ? { success: false, reason: 'account_already_linked' }
            : { success: false, reason: 'identity_in_use' };
      }

      throw error;
    }
  }
}
