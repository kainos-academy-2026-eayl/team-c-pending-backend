import { hash } from 'bcryptjs';
import type { Customer } from '../generated/prisma/client';
import { type AuditEvent, auditAdminAction } from '../lib/audit';
import type { CustomerRepository } from '../prisma_repo/customer_repository';
import { AuthorizationService } from './authorization_service';

export class CustomerService {
  private authorization: AuthorizationService;

  constructor(private CustomerRepository: CustomerRepository) {
    this.authorization = new AuthorizationService(CustomerRepository);
  }

  async findAll(actorID: number): Promise<Customer[]> {
    return auditAdminAction({ action: 'customer.list', actorID }, async () => {
      await this.authorization.requireAdmin(actorID);
      return this.CustomerRepository.findMany();
    });
  }

  async delete(customerID: number, actorID: number): Promise<Customer> {
    return auditAdminAction(
      { action: 'customer.delete', actorID, targetID: customerID },
      async () => {
        await this.authorization.requireAdmin(actorID);
        return this.CustomerRepository.delete(customerID);
      },
    );
  }

  async findByID(
    customerID: number,
    actorID: number,
  ): Promise<Customer | null> {
    const operation = async () => {
      await this.authorization.requireOwnerOrAdmin(actorID, customerID);
      return this.CustomerRepository.findByID(customerID);
    };
    return actorID === customerID
      ? operation()
      : auditAdminAction(
          { action: 'customer.read', actorID, targetID: customerID },
          operation,
        );
  }

  async update(
    customerID: number,
    data: Partial<Pick<Customer, 'firstName' | 'lastName' | 'email'>>,
    actorID: number,
  ): Promise<Customer> {
    const operation = async () => {
      await this.authorization.requireOwnerOrAdmin(actorID, customerID);
      return this.CustomerRepository.update(customerID, data);
    };
    return actorID === customerID
      ? operation()
      : auditAdminAction(
          { action: 'customer.update', actorID, targetID: customerID },
          operation,
        );
  }

  async createForAdmin(
    data: {
      firstName: string;
      lastName: string;
      email: string;
      password: string;
    },
    actorID: number,
  ): Promise<Customer> {
    const event: AuditEvent = { action: 'customer.create', actorID };
    return auditAdminAction(event, async () => {
      await this.authorization.requireAdmin(actorID);
      const customer = await this.create(data);
      event.targetID = customer.customerID;
      return customer;
    });
  }

  async create(data: {
    firstName: string;
    lastName: string;
    email: string;
    password: string;
  }): Promise<Customer> {
    const hashedPassword = await hash(data.password, 12);

    return this.CustomerRepository.create({
      ...data,
      role: 'customer',
      password: hashedPassword,
    });
  }
}
