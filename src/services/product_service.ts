import type { Product } from '../generated/prisma/client';
import { type AuditEvent, auditAdminAction } from '../lib/audit';
import {
  type ProductRepository,
  ProductVisibilityBlockedError,
} from '../prisma_repo/product_repository';
import type { AuthorizationService } from './authorization_service';
import type { StripeCheckoutService } from './stripe_checkout_service';

type ProductChanges = Partial<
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
>;

export class ProductService {
  constructor(
    private productRepository: ProductRepository,
    private checkoutService: StripeCheckoutService | undefined,
    private authorization: AuthorizationService,
  ) {}

  findAll(): Promise<Product[]> {
    return this.productRepository.findMany();
  }

  findBestSellers(): Promise<Product[]> {
    return this.productRepository.findBestSellers();
  }

  async requireAdmin(actorID: number): Promise<void> {
    await this.authorization.requireAdmin(actorID);
  }

  async findAllForAdmin(actorID: number): Promise<Product[]> {
    return auditAdminAction({ action: 'product.list', actorID }, async () => {
      await this.requireAdmin(actorID);
      return this.productRepository.findManyForAdmin();
    });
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
    actorID: number,
  ): Promise<Product> {
    const event: AuditEvent = { action: 'product.create', actorID };
    return auditAdminAction(event, async () => {
      await this.requireAdmin(actorID);
      const product = await this.productRepository.create({ ...data });
      event.targetID = product.productID;
      return product;
    });
  }

  async update(
    productID: number,
    data: ProductChanges,
    actorID: number,
  ): Promise<Product> {
    return auditAdminAction(
      { action: 'product.update', actorID, targetID: productID },
      async () => {
        await this.requireAdmin(actorID);
        return this.updateProduct(productID, data);
      },
    );
  }

  private async updateProduct(
    productID: number,
    data: ProductChanges,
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
