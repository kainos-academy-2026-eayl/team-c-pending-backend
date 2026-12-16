import { compare } from 'bcryptjs';
import jwt from 'jsonwebtoken';
import type { CustomerRepository } from '../prisma_repo/customer_repository';
import prisma from '../prismaClient';
import type BasketService from './basket_service';

export class LoginService {
  constructor(
    private customerRepository: CustomerRepository,
    private jwtSecret: string,
  ) {}

  async getCustomerDetailsFromToken(
    token: string,
    basketService: BasketService,
  ): Promise<{
    firstName: string;
    lastName: string;
    email: string;
    customerId: number;
    role: string;
    basketCount: number;
  } | null> {
    let payload: string | jwt.JwtPayload;

    try {
      payload = jwt.verify(token, this.jwtSecret, { algorithms: ['HS256'] });
    } catch (error) {
      if (error instanceof jwt.JsonWebTokenError) {
        return null;
      }
      throw error;
    }

    if (
      typeof payload === 'string' ||
      typeof payload.sub !== 'string' ||
      !/^[1-9]\d*$/.test(payload.sub)
    ) {
      return null;
    }

    const customerID = Number(payload.sub);
    if (!Number.isSafeInteger(customerID)) {
      return null;
    }

    const customer = await this.customerRepository.findByID(customerID);
    if (!customer) {
      return null;
    }

    let basketCount = 0;
    for (const entry of await basketService.getBasket(customerID)) {
      basketCount += entry.quantity;
    }

    return {
      firstName: customer.firstName,
      lastName: customer.lastName,
      email: customer.email,
      customerId: customerID,
      role: customer.role,
      basketCount: basketCount,
    };
  }

  async login(
    email: string,
    password: string,
    ip: string,
  ): Promise<
    { success: true; token: string } | { success: false; message: string }
  > {
    const customer = await this.customerRepository.findByEmail(email);

    const passwordAttempts = await prisma.passwordAttempts.findUnique({
      where: {
        ip_email: {
          ip: ip,
          email: email,
        },
      },
    });

    const now = new Date();
    if (passwordAttempts) {
      if (
        !passwordAttempts.firstAttempt ||
        now.getTime() - passwordAttempts.firstAttempt.getTime() >=
          60 * 60 * 1000
      ) {
        await prisma.passwordAttempts.update({
          where: {
            ip_email: {
              ip: ip,
              email: email,
            },
          },
          data: { attempts: 0, firstAttempt: now },
        });
      } else if (passwordAttempts.attempts >= 10) {
        return {
          success: false,
          message:
            'Your account has been locked because of multiple failed login attempts. Please contact support.',
        };
      }
    }

    await prisma.passwordAttempts.upsert({
      where: {
        ip_email: {
          ip: ip,
          email,
        },
      },
      update: {
        attempts: { increment: 1 },
      },
      create: {
        ip: ip,
        email,
        attempts: 1,
        firstAttempt: now,
      },
    });

    const passwordMatches = customer?.password
      ? await compare(password, customer.password)
      : false;

    if (!passwordMatches || !customer) {
      return { success: false, message: 'Incorrect username or password' };
    } else {
      await prisma.passwordAttempts.deleteMany({
        where: {
          ip,
          email,
        },
      });
    }

    return { success: true, token: this.issueToken(customer.customerID) };
  }

  async reauthenticate(
    customerID: number,
    password: string,
    ip: string,
  ): Promise<boolean> {
    const customer = await this.customerRepository.findByID(customerID);
    if (!customer?.password) {
      return false;
    }

    const result = await this.login(customer.email, password, ip);
    return (
      result.success &&
      (await this.getCustomerIDFromToken(result.token)) === customerID
    );
  }

  issueToken(customerID: number | string): string {
    return jwt.sign({}, this.jwtSecret, {
      algorithm: 'HS256',
      subject: String(customerID),
      expiresIn: '1h',
    });
  }

  async getCustomerIDFromToken(token: string) {
    let payload: string | jwt.JwtPayload;
    //catching the token errors in case of any issues
    try {
      payload = jwt.verify(token, this.jwtSecret, { algorithms: ['HS256'] });
    } catch (error) {
      if (error instanceof jwt.JsonWebTokenError) {
        return null;
      }
      throw error;
    }
    //seeing if the recieved ID is actually valid :)
    if (
      typeof payload === 'string' ||
      typeof payload.sub !== 'string' ||
      !/^[1-9]\d*$/.test(payload.sub)
    ) {
      return null;
    }
    // changing the ID into a proper number we can search with
    const customerID = Number(payload.sub);
    if (!Number.isSafeInteger(customerID)) {
      return null;
    }
    const customer = await this.customerRepository.findByID(customerID);
    return customer ? customerID : null;
  }
}
