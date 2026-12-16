import type { PrismaClient } from '../generated/prisma/client';

export class BasketProductUnavailableError extends Error {
  constructor() {
    super('This product is no longer available');
  }
}

export default class BasketRepository {
  constructor(private prisma: PrismaClient) {}

  async updateQuantity(
    customerID: number,
    productID: number,
    quantity: number,
  ) {
    if (quantity <= 0) {
      return this.prisma.basketEntry.delete({
        where: {
          customerID_productID: {
            customerID,
            productID,
          },
        },
      });
    }

    return this.prisma.$transaction(async (transaction) => {
      const products = await transaction.$queryRaw<{ hide: boolean }[]>`
        SELECT "hide" FROM "Product" WHERE "productID" = ${productID} FOR UPDATE
      `;
      if (!products[0] || products[0].hide) {
        throw new BasketProductUnavailableError();
      }
      return transaction.basketEntry.upsert({
        where: {
          customerID_productID: {
            customerID,
            productID,
          },
        },
        update: { quantity },
        create: { customerID, productID, quantity },
      });
    });
  }

  async getBasket(customerID: number) {
    return this.prisma.basketEntry.findMany({
      where: {
        customerID,
      },
      include: {
        product: { omit: { seedKey: true } },
      },
      omit: {
        customerID: true,
      },
    });
  }
}
