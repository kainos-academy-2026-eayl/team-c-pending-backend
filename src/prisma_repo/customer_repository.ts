import { hash } from 'bcryptjs';
import type { Customer, GoogleIdentity } from '../generated/prisma/client';
import prisma from '../prismaClient';

export class CustomerHasActiveStripeCheckoutError extends Error {
  constructor() {
    super('Cancel active Stripe checkouts before deleting this customer');
    this.name = 'CustomerHasActiveStripeCheckoutError';
  }
}

export class CustomerRepository {
  // gets all customers from database
  findMany(): Promise<Customer[]> {
    return prisma.customer.findMany();
  }
  //finds specific customers with emails
  findByEmail(email: string): Promise<Customer | null> {
    return prisma.customer.findUnique({ where: { email } });
  }
  findByEmailInsensitive(email: string): Promise<Customer | null> {
    return prisma.customer.findFirst({
      where: { email: { equals: email, mode: 'insensitive' } },
    });
  }
  async findByGoogleSubject(subject: string): Promise<Customer | null> {
    const identity = await prisma.googleIdentity.findUnique({
      where: { subject },
      include: { customer: true },
    });
    return identity?.customer ?? null;
  }
  async findGoogleSubjectForCustomer(
    customerID: number,
  ): Promise<string | null> {
    const identity = await prisma.googleIdentity.findUnique({
      where: { customerID },
      select: { subject: true },
    });
    return identity?.subject ?? null;
  }
  linkGoogleIdentity(
    customerID: number,
    subject: string,
  ): Promise<GoogleIdentity> {
    return prisma.googleIdentity.create({
      data: { customerID, subject },
    });
  }
  createWithGoogleIdentity(data: {
    firstName: string;
    lastName: string;
    email: string;
    subject: string;
  }): Promise<Customer> {
    return prisma.customer.create({
      data: {
        firstName: data.firstName,
        lastName: data.lastName,
        email: data.email,
        password: null,
        role: 'customer',
        googleIdentities: { create: { subject: data.subject } },
      },
    });
  }
  //finds specific customers with IDs
  findByID(customerID: number): Promise<Customer | null> {
    return prisma.customer.findUnique({ where: { customerID } });
  }

  // creates new customer in database
  create(data: {
    firstName: string;
    lastName: string;
    email: string;
    password: string;
    role: string;
  }): Promise<Customer> {
    return prisma.customer.create({ data });
  }
  // updates customer in database
  async update(
    customerID: number,
    data: Partial<{
      firstName: string;
      lastName: string;
      email: string;
      password: string;
      role: string;
    }>,
    // hashes passsword being updated
  ): Promise<Customer> {
    const updateData =
      data.password === undefined
        ? data
        : { ...data, password: await hash(data.password, 12) };

    return prisma.customer.update({ where: { customerID }, data: updateData });
  }
  // deletes customer from database
  delete(customerID: number): Promise<Customer> {
    return prisma.$transaction(async (transaction) => {
      const activeCheckout = await transaction.stripeCheckout.findFirst({
        where: {
          order: { customerID },
          state: { in: ['creating', 'open', 'processing'] },
        },
        select: { id: true },
      });
      if (activeCheckout) {
        throw new CustomerHasActiveStripeCheckoutError();
      }

      await transaction.stripeCheckout.deleteMany({
        where: { order: { customerID } },
      });
      await transaction.orderItem.deleteMany({
        where: { order: { customerID } },
      });
      await transaction.order.deleteMany({ where: { customerID } });
      await transaction.basketEntry.deleteMany({ where: { customerID } });
      return transaction.customer.delete({ where: { customerID } });
    });
  }
}
