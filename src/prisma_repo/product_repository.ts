import type { PrismaClient, Product } from '../generated/prisma/client';
import prisma from '../prismaClient';

export class ProductVisibilityBlockedError extends Error {
  constructor() {
    super(
      'The product cannot be hidden while a checkout is being prepared or a payment is processing. Please retry.',
    );
  }
}

export class ProductRepository {
  constructor(private client: PrismaClient = prisma) {}
  async findBestSellers(): Promise<Product[]> {
    const rankings = await this.client.orderItem.groupBy({
      by: ['productID'],
      where: {
        quantity: { gt: 0 },
        itemStatus: { equals: 'active', mode: 'insensitive' },
        product: { hide: false },
        order: {
          status: {
            notIn: ['cancelled', 'canceled', 'refunded', 'awaiting_payment'],
            mode: 'insensitive',
          },
        },
      },
      _sum: { quantity: true },
      orderBy: [{ _sum: { quantity: 'desc' } }, { productID: 'asc' }],
      take: 12,
    });

    if (rankings.length === 0) {
      return [];
    }

    const products = await this.client.product.findMany({
      where: { productID: { in: rankings.map(({ productID }) => productID) } },
    });
    const productsByID = new Map(
      products.map((product) => [product.productID, product]),
    );
    return rankings
      .map(({ productID }) => {
        const product = productsByID.get(productID);
        if (!product) {
          throw new Error(`Ranked product ${productID} no longer exists`);
        }
        return product;
      })
      .filter((product) => !product.hide);
  }

  // gets visible products for customer browsing
  findMany(): Promise<Product[]> {
    return this.client.product.findMany({ where: { hide: false } });
  }

  findManyForAdmin(): Promise<Product[]> {
    return this.client.product.findMany();
  }

  findByCategory(category: string): Promise<Product[]> {
    return this.client.product.findMany({ where: { category, hide: false } });
  }
  //finds specific products with IDs
  findByID(productID: number) {
    return this.client.product.findUnique({
      where: { productID, hide: false },
      include: {
        reviews: {
          include: {
            customer: {
              select: { customerID: true, firstName: true, lastName: true },
            },
          },
        },
      },
    });
  }
  //finds specific products with categories
  // creates new product in database
  create(data: {
    name: string;
    price: number;
    description: string;
    category: string;
    quantity: number;
    image: string | null;
  }): Promise<Product> {
    return this.client.product.create({ data });
  }

  // updates product in database
  async update(
    productID: number,
    data: Partial<{
      name: string;
      price: number;
      description: string;
      category: string;
      quantity: number;
      image?: string | null;
      hide: boolean;
    }>,
    prepareHide?: (
      checkouts: { id: string; sessionID: string | null; state: string }[],
    ) => Promise<void>,
  ): Promise<Product> {
    if (data.hide !== true) {
      return this.client.product.update({ where: { productID }, data });
    }

    return this.client.$transaction(
      async (transaction) => {
        const product = await transaction.product.update({
          where: { productID },
          data: { ...data, basketEntries: { deleteMany: {} } },
        });
        const checkouts = await transaction.stripeCheckout.findMany({
          where: {
            state: { in: ['creating', 'open', 'processing'] },
            order: { orderItems: { some: { productID } } },
          },
          select: { id: true, sessionID: true, state: true },
        });
        if (checkouts.length > 0) {
          if (!prepareHide) throw new ProductVisibilityBlockedError();
          await prepareHide(checkouts);
        }
        return product;
      },
      { timeout: 120000 },
    );
  }

  async getProductCategories() {
    const categories = await this.client.product.findMany({
      where: { hide: false },
      distinct: ['category'],
      select: { category: true },
    });
    return categories.map((c) => c.category);
  }
}
