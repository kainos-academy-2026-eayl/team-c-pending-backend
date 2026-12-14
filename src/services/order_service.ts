import { auditAdminAction } from '../lib/audit';
import type {
  AdminOrderWithItems,
  OrderRepository,
  OrderWithItems,
  UpdateOrderData,
} from '../prisma_repo/order_repository.ts';
import type { AuthorizationService } from './authorization_service';

export {
  OrderBasketEmptyError,
  OrderInsufficientStockError,
  OrderProductsNotFoundError,
} from '../prisma_repo/order_repository';

export default class OrderService {
  constructor(
    private orderRepository: OrderRepository,
    private authorization: AuthorizationService,
  ) {}

  async findAllForAdmin(actorID: number): Promise<AdminOrderWithItems[]> {
    return auditAdminAction({ action: 'order.list', actorID }, async () => {
      await this.authorization.requireAdmin(actorID);
      return this.orderRepository.findAllForAdmin();
    });
  }

  findOrdersByCustomerID(customerID: number): Promise<OrderWithItems[]> {
    return this.orderRepository.findOrdersByCustomerID(customerID);
  }

  findOrderByID(
    orderID: number,
    customerID: number,
  ): Promise<OrderWithItems | null> {
    return this.orderRepository.findOrderByID(orderID, customerID);
  }

  createOrder(
    data: { type: string },
    actorID: number,
  ): Promise<OrderWithItems> {
    return this.orderRepository.createOrder({ ...data, customerID: actorID });
  }

  updateOrder(
    orderID: number,
    updateData: UpdateOrderData,
    customerID: number,
  ): Promise<OrderWithItems> {
    return this.orderRepository.updateOrder(orderID, updateData, customerID);
  }

  delete(orderID: number, customerID: number): Promise<OrderWithItems> {
    return this.orderRepository.delete(orderID, customerID);
  }
}
