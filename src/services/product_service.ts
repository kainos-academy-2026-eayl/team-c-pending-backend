import type { Product } from '../generated/prisma/client';
import {
  type ProductRepository,
  ProductVisibilityBlockedError,
} from '../prisma_repo/product_repository';
import type { StripeCheckoutService } from './stripe_checkout_service';

export class ProductService {
  constructor(
    private productRepository: ProductRepository,
    private checkoutService?: StripeCheckoutService,
  ) {}

  findAll(): Promise<Product[]> {
    return this.productRepository.findMany();
  }

  findBestSellers(): Promise<Product[]> {
    return this.productRepository.findBestSellers();
  }

  findAllForAdmin(): Promise<Product[]> {
    return this.productRepository.findManyForAdmin();
  }

  findByID(productID: number): Promise<Product | null> {
    return this.productRepository.findByID(productID);
  }

  async findByCategory(category: string): Promise<Product[]> {
    return this.productRepository.findByCategory(category);
  }

  async create(
    data: Pick<
      Product,
      'name' | 'price' | 'description' | 'category' | 'quantity' | 'image'
    >,
  ): Promise<Product> {
    return this.productRepository.create({
      ...data,
    });
  }

  async update(
    productID: number,
    data: Partial<
      Pick<
        Product,
        | 'name'
        | 'price'
        | 'description'
        | 'category'
        | 'quantity'
        | 'image'
        | 'hide'
      >
    >,
  ): Promise<Product> {
    if (data.hide !== true)
      return this.productRepository.update(productID, data);

    const expired: Exclude<
      Awaited<ReturnType<StripeCheckoutService['expireForProduct']>>,
      'paid' | 'processing'
    >[] = [];
    try {
      return await this.productRepository.update(
        productID,
        data,
        async (checkouts) => {
          if (
            !this.checkoutService ||
            !checkouts.every(
              (checkout): checkout is typeof checkout & { sessionID: string } =>
                checkout.state === 'open' && !!checkout.sessionID,
            )
          ) {
            throw new ProductVisibilityBlockedError();
          }
          for (const checkout of checkouts) {
            const result = await this.checkoutService.expireForProduct(
              checkout.id,
              checkout.sessionID,
            );
            if (result === 'processing')
              throw new ProductVisibilityBlockedError();
            if (result !== 'paid') expired.push(result);
          }
        },
      );
    } finally {
      if (this.checkoutService) {
        for (const session of expired) {
          await this.checkoutService.settleExpiredSession(session);
        }
      }
    }
  }

  async getProductCategories(): Promise<string[]> {
    return this.productRepository.getProductCategories();
  }
}
