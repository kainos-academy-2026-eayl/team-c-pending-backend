import { createHmac, randomUUID } from 'node:crypto';
import Stripe from 'stripe';
import type { Prisma } from '../generated/prisma/client';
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
    private cancellationSecret: string,
  ) {}

  async create(
    customerID: number,
  ): Promise<{ url: string; checkoutID: string }> {
    const id = randomUUID();
    const order = await this.orders.createOrder(
      { customerID, type: 'delivery' },
      id,
    );
    let params: Stripe.Checkout.SessionCreateParams;
    try {
      params = this.sessionCreationParams(id, order);
    } catch (error) {
      await this.checkouts.finish(id, null, 'cancelled');
      throw error;
    }
    const saved = await this.checkouts.saveCreationParams(
      id,
      params as unknown as Prisma.InputJsonValue,
    );
    if (saved.count !== 1) {
      throw new Error('Checkout reservation is no longer available');
    }
    const session = await this.createStripeSession(id, params);

    const url = session.url;
    if (!url || session.livemode) {
      throw new Error('Stripe returned an invalid test checkout session');
    }
    const attached = await this.checkouts.attachSession(id, session.id);
    if (attached.count !== 1) {
      const current = await this.checkouts.find(id);
      if (current?.state === 'open' && current.sessionID === session.id) {
        return { url, checkoutID: id };
      }
      throw new Error('Checkout reservation is no longer available');
    }
    return { url, checkoutID: id };
  }

  private sessionCreationParams(
    id: string,
    order: Pick<
      Awaited<ReturnType<OrderRepository['createOrder']>>,
      'date' | 'orderItems'
    >,
  ): Stripe.Checkout.SessionCreateParams {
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
    return {
      mode: 'payment',
      line_items: lineItems,
      adaptive_pricing: { enabled: false },
      custom_text: {
        submit: {
          message:
            'Demo checkout - test cards only. No real payments are taken. Use 4242 4242 4242 4242 with a future expiry and any three-digit CVC. Never enter real card details.',
        },
      },
      metadata: { checkoutID: id },
      integration_identifier: integrationIdentifier(id),
      success_url: `${this.frontendOrigin}/confirmation?checkout=${id}`,
      cancel_url: `${this.frontendOrigin}/checkout/cancel?checkout=${id}&token=${this.cancellationToken(id)}`,
      expires_at: Math.floor(order.date.getTime() / 1000) + 35 * 60,
    };
  }

  private createStripeSession(
    id: string,
    params: Stripe.Checkout.SessionCreateParams,
  ): Promise<Stripe.Checkout.Session> {
    return this.stripe.checkout.sessions.create(params, {
      idempotencyKey: `checkout-${id}`,
    });
  }

  private async findExistingSession(
    id: string,
  ): Promise<Stripe.Checkout.Session> {
    let match: Stripe.Checkout.Session | undefined;
    for await (const session of this.stripe.checkout.sessions.list({
      limit: 100,
    })) {
      if (session.metadata?.checkoutID !== id || session.livemode) continue;
      if (match) throw new Error('Multiple Stripe sessions match the checkout');
      match = session;
    }
    if (!match) {
      throw new Error(
        'No matching Stripe session; manual investigation required',
      );
    }
    return match;
  }

  async getForCustomer(id: string, customerID: number) {
    return this.checkouts.findForCustomer(id, customerID);
  }

  cancellationToken(id: string): string {
    return createHmac('sha256', this.cancellationSecret)
      .update(`stripe-checkout-cancel:${id}`)
      .digest('hex');
  }

  async expireForProduct(
    id: string,
    sessionID: string,
  ): Promise<Stripe.Checkout.Session | 'paid' | 'processing'> {
    let session = await this.stripe.checkout.sessions.retrieve(sessionID);
    const validate = () => {
      if (
        session.livemode ||
        session.id !== sessionID ||
        session.metadata?.checkoutID !== id
      ) {
        throw new Error('Stripe session does not match the checkout');
      }
    };
    validate();
    if (session.status === 'open') {
      try {
        session = await this.stripe.checkout.sessions.expire(sessionID);
      } catch (error) {
        if (!(error instanceof Stripe.errors.StripeInvalidRequestError))
          throw error;
        session = await this.stripe.checkout.sessions.retrieve(sessionID);
      }
      validate();
    }
    if (session.status === 'expired') return session;
    if (session.status === 'complete') {
      return session.payment_status === 'paid' ? 'paid' : 'processing';
    }
    throw new Error('Unable to expire the Stripe checkout');
  }

  async settleExpiredSession(session: Stripe.Checkout.Session): Promise<void> {
    await this.processSession(session, 'checkout.session.expired');
  }

  async resume(
    id: string,
    customerID: number,
  ): Promise<{ url: string } | { state: string }> {
    const checkout = await this.checkouts.findForCustomer(id, customerID);
    if (!checkout) throw new Error('Checkout not found');
    if (checkout.state !== 'open' || !checkout.sessionID) {
      return { state: checkout.state };
    }
    const session = await this.stripe.checkout.sessions.retrieve(
      checkout.sessionID,
      { expand: ['payment_intent'] },
    );
    if (session.livemode)
      throw new Error('Live Stripe sessions are not accepted');
    if (session.status === 'expired') {
      await this.processSession(session, 'checkout.session.expired');
      return { state: 'cancelled' };
    }
    if (session.status === 'complete') {
      return { state: await this.settleCompletedSession(session) };
    }
    if (!session.url) throw new Error('Stripe checkout URL is unavailable');
    return { url: session.url };
  }

  async cancel(id: string, customerID: number): Promise<string> {
    const checkout = await this.checkouts.findForCustomer(id, customerID);
    if (!checkout) throw new Error('Checkout not found');
    if (checkout.state === 'cancelled') return 'cancelled';
    if (checkout.state !== 'open' || !checkout.sessionID) {
      throw new Error('This checkout can no longer be cancelled');
    }
    const current = await this.stripe.checkout.sessions.retrieve(
      checkout.sessionID,
      { expand: ['payment_intent'] },
    );
    if (current.livemode)
      throw new Error('Live Stripe sessions are not accepted');
    if (current.status === 'complete') {
      return this.settleCompletedSession(current);
    }
    let session = current;
    if (session.status !== 'expired') {
      try {
        session = await this.stripe.checkout.sessions.expire(
          checkout.sessionID,
        );
      } catch (error) {
        if (!(error instanceof Stripe.errors.StripeInvalidRequestError)) {
          throw error;
        }
        session = await this.stripe.checkout.sessions.retrieve(
          checkout.sessionID,
          { expand: ['payment_intent'] },
        );
        if (session.livemode)
          throw new Error('Live Stripe sessions are not accepted');
        if (session.status === 'complete') {
          return this.settleCompletedSession(session);
        }
        if (session.status !== 'expired') throw error;
      }
    }
    await this.processSession(session, 'checkout.session.expired');
    return 'cancelled';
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

  private isFailedPayment(session: Stripe.Checkout.Session): boolean {
    return (
      session.payment_status === 'unpaid' &&
      !!session.payment_intent &&
      typeof session.payment_intent !== 'string' &&
      ['requires_payment_method', 'canceled'].includes(
        session.payment_intent.status,
      )
    );
  }

  private async settleCompletedSession(
    session: Stripe.Checkout.Session,
  ): Promise<'paid' | 'cancelled' | 'processing'> {
    const failed = this.isFailedPayment(session);
    await this.processSession(
      session,
      failed
        ? 'checkout.session.async_payment_failed'
        : 'checkout.session.completed',
    );
    return failed
      ? 'cancelled'
      : session.payment_status === 'paid'
        ? 'paid'
        : 'processing';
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
          const canRetry =
            checkout.creationParams &&
            Date.now() - checkout.order.date.getTime() < 23 * 60 * 60 * 1000;
          const session = canRetry
            ? await this.createStripeSession(
                checkout.id,
                checkout.creationParams as unknown as Stripe.Checkout.SessionCreateParams,
              )
            : await this.findExistingSession(checkout.id);
          if (session.livemode) {
            throw new Error('Stripe session does not match the checkout');
          }
          if (session.metadata?.checkoutID !== checkout.id) {
            throw new Error('Stripe session does not match the checkout');
          }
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
            this.isFailedPayment(session)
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
