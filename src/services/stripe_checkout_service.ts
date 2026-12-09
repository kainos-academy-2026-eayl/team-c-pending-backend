import { randomUUID } from 'node:crypto';
import Stripe from 'stripe';
import logger from '../lib/logger';
import type { OrderRepository } from '../prisma_repo/order_repository';
import type { StripeCheckoutRepository } from '../prisma_repo/stripe_checkout_repository';

function integrationIdentifier(id: string): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz';
  const suffix = id
    .replaceAll('-', '')
    .slice(0, 8)
    .split('')
    .map((digit) => alphabet[Number.parseInt(digit, 16)]);
  return `pending-checkout-${suffix.join('')}`;
}

export class StripeCheckoutService {
  constructor(
    private stripe: Stripe,
    private orders: OrderRepository,
    private checkouts: StripeCheckoutRepository,
    private frontendOrigin: string,
  ) {}

  async create(customerID: number): Promise<string> {
    const id = randomUUID();
    const order = await this.orders.createOrder(
      { customerID, type: 'delivery' },
      id,
    );
    let session: Stripe.Checkout.Session;
    try {
      session = await this.createStripeSession(id, order);
    } catch (error) {
      if (!this.isUncertainStripeFailure(error)) {
        await this.checkouts.finish(id, null, 'cancelled');
      } else {
        logger.warn(
          'Stripe checkout result is uncertain; keeping stock reserved',
          {
            checkoutID: id,
          },
        );
      }
      throw error;
    }

    const url = session.url;
    if (!url || session.livemode) {
      throw new Error('Stripe returned an invalid test checkout session');
    }
    const attached = await this.checkouts.attachSession(id, session.id);
    if (attached.count !== 1) {
      const current = await this.checkouts.find(id);
      if (current?.state === 'open' && current.sessionID === session.id) {
        return url;
      }
      throw new Error('Checkout reservation is no longer available');
    }
    return url;
  }

  private createStripeSession(
    id: string,
    order: Awaited<ReturnType<OrderRepository['createOrder']>>,
  ): Promise<Stripe.Checkout.Session> {
    const lineItems = order.orderItems.map((item) => {
      const unitAmount = Math.round(item.unitPrice * 100);
      if (
        !Number.isSafeInteger(unitAmount) ||
        unitAmount <= 0 ||
        Math.abs(item.unitPrice * 100 - unitAmount) > 0.000001
      ) {
        throw new Error('A product has an invalid price for checkout');
      }
      return {
        price_data: {
          currency: 'gbp',
          unit_amount: unitAmount,
          product_data: { name: item.product.name },
        },
        quantity: item.quantity,
      };
    });
    return this.stripe.checkout.sessions.create(
      {
        mode: 'payment',
        line_items: lineItems,
        adaptive_pricing: { enabled: false },
        metadata: { checkoutID: id },
        integration_identifier: integrationIdentifier(id),
        success_url: `${this.frontendOrigin}/confirmation?checkout=${id}`,
        cancel_url: `${this.frontendOrigin}/checkout/cancel?checkout=${id}`,
        expires_at: Math.floor(order.date.getTime() / 1000) + 35 * 60,
      },
      { idempotencyKey: `checkout-${id}` },
    );
  }

  private isUncertainStripeFailure(error: unknown): boolean {
    return (
      error instanceof Stripe.errors.StripeConnectionError ||
      (error instanceof Stripe.errors.StripeAPIError &&
        (error.statusCode === undefined || error.statusCode >= 500))
    );
  }

  async getForCustomer(id: string, customerID: number) {
    return this.checkouts.findForCustomer(id, customerID);
  }

  async cancel(id: string, customerID: number): Promise<void> {
    const checkout = await this.checkouts.findForCustomer(id, customerID);
    if (!checkout) throw new Error('Checkout not found');
    if (checkout.state === 'cancelled') return;
    if (checkout.state !== 'open' || !checkout.sessionID) {
      throw new Error('This checkout can no longer be cancelled');
    }
    const session = await this.stripe.checkout.sessions.expire(
      checkout.sessionID,
    );
    await this.processSession(session, 'checkout.session.expired');
  }

  async processEvent(event: Stripe.Event): Promise<void> {
    if (event.livemode) throw new Error('Live Stripe events are not accepted');
    if (
      event.type === 'checkout.session.completed' ||
      event.type === 'checkout.session.async_payment_succeeded' ||
      event.type === 'checkout.session.async_payment_failed' ||
      event.type === 'checkout.session.expired'
    ) {
      await this.processSession(event.data.object, event.type);
    }
  }

  private async processSession(
    session: Stripe.Checkout.Session,
    eventType: string,
  ): Promise<void> {
    const id = session.metadata?.checkoutID;
    if (!id || session.livemode) throw new Error('Invalid checkout session');
    const checkout = await this.checkouts.find(id);
    if (!checkout || checkout.sessionID !== session.id) {
      throw new Error('Checkout session does not match a reservation');
    }
    if (
      (eventType === 'checkout.session.completed' ||
        eventType === 'checkout.session.async_payment_succeeded') &&
      session.payment_status === 'paid'
    ) {
      const expectedTotal = checkout.order.orderItems.reduce(
        (sum, item) => sum + Math.round(item.unitPrice * 100) * item.quantity,
        0,
      );
      if (
        session.currency !== 'gbp' ||
        session.amount_total !== expectedTotal
      ) {
        throw new Error('Stripe payment total does not match the order');
      }
      await this.finish(id, session.id, 'paid');
    } else if (
      eventType === 'checkout.session.expired' ||
      eventType === 'checkout.session.async_payment_failed'
    ) {
      await this.finish(id, session.id, 'cancelled');
    } else if (eventType === 'checkout.session.completed') {
      await this.checkouts.markProcessing(id, session.id);
    }
  }

  private async finish(
    id: string,
    sessionID: string,
    outcome: 'paid' | 'cancelled',
  ): Promise<void> {
    if (await this.checkouts.finish(id, sessionID, outcome)) return;
    const checkout = await this.checkouts.find(id);
    if (checkout?.state !== outcome) {
      throw new Error('Conflicting Stripe checkout outcome');
    }
  }

  async reconcile(): Promise<void> {
    const unfinished = await this.checkouts.findUnfinished();
    for (const checkout of unfinished) {
      try {
        if (checkout.state === 'creating') {
          const session = await this.createStripeSession(
            checkout.id,
            checkout.order,
          );
          const attached = await this.checkouts.attachSession(
            checkout.id,
            session.id,
          );
          if (attached.count === 0) {
            const current = await this.checkouts.find(checkout.id);
            if (
              !current ||
              current.sessionID !== session.id ||
              current.state !== 'open'
            ) {
              throw new Error('Could not recover the Stripe checkout session');
            }
          }
          if (session.status === 'expired') {
            await this.processSession(session, 'checkout.session.expired');
          } else if (session.status === 'complete') {
            await this.processSession(session, 'checkout.session.completed');
          }
        } else if (checkout.sessionID) {
          const session = await this.stripe.checkout.sessions.retrieve(
            checkout.sessionID,
            { expand: ['payment_intent'] },
          );
          if (session.status === 'expired') {
            await this.processSession(session, 'checkout.session.expired');
          } else if (
            session.status === 'complete' &&
            session.payment_status === 'paid'
          ) {
            await this.processSession(session, 'checkout.session.completed');
          } else if (
            session.status === 'complete' &&
            session.payment_status === 'unpaid' &&
            session.payment_intent &&
            typeof session.payment_intent !== 'string' &&
            ['requires_payment_method', 'canceled'].includes(
              session.payment_intent.status,
            )
          ) {
            await this.processSession(
              session,
              'checkout.session.async_payment_failed',
            );
          }
        }
      } catch (error) {
        logger.error('Failed to reconcile Stripe checkout', {
          checkoutID: checkout.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
}
