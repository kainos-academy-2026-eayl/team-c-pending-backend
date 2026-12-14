import type { CustomerRepository } from '../prisma_repo/customer_repository';

export class AuthorizationError extends Error {
  constructor() {
    super('You are not authorized to perform this action');
    this.name = 'AuthorizationError';
  }
}

export class AuthorizationService {
  constructor(private customers: CustomerRepository) {}

  async requireAdmin(customerID: number): Promise<void> {
    const customer = await this.customers.findByID(customerID);
    if (customer?.role.toLowerCase() !== 'admin') {
      throw new AuthorizationError();
    }
  }

  async requireOwnerOrAdmin(
    actorID: number,
    customerID: number,
  ): Promise<void> {
    const actor = await this.customers.findByID(actorID);
    if (
      !actor ||
      (actorID !== customerID && actor.role.toLowerCase() !== 'admin')
    ) {
      throw new AuthorizationError();
    }
  }
}
