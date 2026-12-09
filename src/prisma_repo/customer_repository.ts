import { hash } from 'bcryptjs';
import type { Customer } from '../generated/prisma/client';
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
  //finds specific customers with IDs
  findByID(customerID: number): Promise<Customer | null> {
    return prisma.customer.findUnique({ where: { customerID } });
  }

  //finds specific customers with IDs;
  async CheckRole(customerID: number): Promise<Customer> {
    const customer = await prisma.customer.findUnique({
      where: { customerID },
    });

    if (!customer) {
      throw new Error('Customer not found');
    }

    if (customer.role === 'customer') {
      throw new Error('Customers cannot perform this action');
    }

    return customer;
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
