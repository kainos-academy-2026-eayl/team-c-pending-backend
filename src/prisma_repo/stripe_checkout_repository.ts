import { Prisma, type PrismaClient } from '../generated/prisma/client';
import prisma from '../prismaClient';

const checkoutInclude = {
  order: { include: { orderItems: { include: { product: true } } } },
} satisfies Prisma.StripeCheckoutInclude;

export class StripeCheckoutRepository {
  constructor(private client: PrismaClient = prisma) {}

  find(id: string) {
    return this.client.stripeCheckout.findUnique({
      where: { id },
      include: checkoutInclude,
    });
  }

  findForCustomer(id: string, customerID: number) {
    return this.client.stripeCheckout.findFirst({
      where: { id, order: { customerID } },
      include: checkoutInclude,
    });
  }

  attachSession(id: string, sessionID: string) {
    return this.client.stripeCheckout.updateMany({
      where: { id, state: 'creating', sessionID: null },
      data: { sessionID, state: 'open' },
    });
  }

  saveCreationParams(id: string, params: Prisma.InputJsonValue) {
    return this.client.stripeCheckout.updateMany({
      where: {
        id,
        state: 'creating',
        sessionID: null,
        creationParams: { equals: Prisma.DbNull },
      },
      data: { creationParams: params },
    });
  }

  findUnfinished() {
    return this.client.stripeCheckout.findMany({
      where: { state: { in: ['creating', 'open', 'processing'] } },
      include: checkoutInclude,
    });
  }

  markProcessing(id: string, sessionID: string) {
    return this.client.stripeCheckout.updateMany({
      where: { id, sessionID, state: 'open' },
      data: { state: 'processing' },
    });
  }

  async finish(
    id: string,
    sessionID: string | null,
    outcome: 'paid' | 'cancelled',
  ): Promise<boolean> {
    return this.client.$transaction(async (transaction) => {
      const checkout = await transaction.stripeCheckout.findUniqueOrThrow({
        where: { id },
        include: checkoutInclude,
      });
      const updated = await transaction.stripeCheckout.updateMany({
        where: {
          id,
          sessionID,
          state: { in: sessionID ? ['open', 'processing'] : ['creating'] },
        },
        data: { state: outcome },
      });
      if (updated.count === 0) return false;

      await transaction.order.update({
        where: { orderID: checkout.orderID },
        data: { status: outcome },
      });
      if (outcome === 'cancelled') {
        for (const item of checkout.order.orderItems) {
          const product = await transaction.product.update({
            where: { productID: item.productID },
            data: { quantity: { increment: item.quantity } },
          });
          if (product.hide) continue;
          await transaction.basketEntry.upsert({
            where: {
              customerID_productID: {
                customerID: checkout.order.customerID,
                productID: item.productID,
              },
            },
            create: {
              customerID: checkout.order.customerID,
              productID: item.productID,
              quantity: item.quantity,
            },
            update: { quantity: { increment: item.quantity } },
          });
        }
      }
      return true;
    });
  }
}
