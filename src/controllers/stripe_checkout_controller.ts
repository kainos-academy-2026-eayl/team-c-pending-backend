import { type Request, type Response, Router } from 'express';
import type Stripe from 'stripe';
import { z } from 'zod';
import { Prisma } from '../generated/prisma/client';
import logger from '../lib/logger';
import {
  OrderBasketEmptyError,
  OrderInsufficientStockError,
  OrderProductsNotFoundError,
} from '../prisma_repo/order_repository';
import type { LoginService } from '../services/login_service';
import type { StripeCheckoutService } from '../services/stripe_checkout_service';

const checkoutID = z.uuid();

export function createStripeWebhook(
  stripe: Stripe,
  webhookSecret: string,
  service: StripeCheckoutService,
) {
  return async (req: Request, res: Response): Promise<void> => {
    const signature = req.get('stripe-signature');
    if (!signature) {
      res.status(400).send('Missing Stripe signature');
      return;
    }
    let event: Stripe.Event;
    try {
      event = stripe.webhooks.constructEvent(
        req.body,
        signature,
        webhookSecret,
      );
    } catch {
      res.status(400).send('Invalid Stripe signature');
      return;
    }
    await service.processEvent(event);
    res.sendStatus(200);
  };
}

export function createStripeCheckoutRouter(
  service: StripeCheckoutService,
): Router {
  const router = Router();
  router.use(async (req, res, next) => {
    const token = req.get('Authorization')?.match(/^Bearer\s+(\S+)$/i)?.[1];
    if (!token) {
      res.status(401).json({ error: 'A Bearer token is required' });
      return;
    }
    const loginService: LoginService = req.app.locals.loginService;
    const customerID = await loginService.getCustomerIDFromToken(token);
    if (!customerID) {
      res.status(401).json({ error: 'Invalid or expired token' });
      return;
    }
    res.locals.customerID = customerID;
    next();
  });

  router.post('/', async (_req, res) => {
    try {
      const checkout = await service.create(res.locals.customerID);
      res.status(201).json(checkout);
    } catch (error) {
      if (error instanceof OrderBasketEmptyError) {
        res.status(400).json({ error: error.message });
      } else if (error instanceof OrderInsufficientStockError) {
        res.status(409).json({
          error: 'Insufficient stock',
          productIDs: error.productIDs,
        });
      } else if (error instanceof OrderProductsNotFoundError) {
        res.status(400).json({ error: 'Order contains unknown products' });
      } else if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2034'
      ) {
        res.status(409).json({ error: 'Checkout conflicted; please retry' });
      } else {
        logger.error('Failed to create Stripe checkout', {
          error: error instanceof Error ? error.message : String(error),
        });
        res
          .status(503)
          .json({ error: 'Unable to start checkout; please retry' });
      }
    }
  });

  router.get('/:id', async (req, res) => {
    const id = checkoutID.safeParse(req.params.id);
    if (!id.success) {
      res.status(400).json({ error: 'Invalid checkout ID' });
      return;
    }
    const checkout = await service.getForCustomer(
      id.data,
      res.locals.customerID,
    );
    if (!checkout) {
      res.status(404).json({ error: 'Checkout not found' });
      return;
    }
    res.json({
      state: checkout.state,
      orderID: checkout.orderID,
      cancelToken: service.cancellationToken(id.data),
      unavailableItems:
        checkout.state === 'cancelled' &&
        checkout.order.orderItems.some(({ product }) => product.hide),
    });
  });

  router.post('/:id/cancel', async (req, res) => {
    const id = checkoutID.safeParse(req.params.id);
    if (!id.success) {
      res.status(400).json({ error: 'Invalid checkout ID' });
      return;
    }
    const checkout = await service.getForCustomer(
      id.data,
      res.locals.customerID,
    );
    if (!checkout) {
      res.status(404).json({ error: 'Checkout not found' });
      return;
    }
    if (checkout.state !== 'open' && checkout.state !== 'cancelled') {
      res
        .status(409)
        .json({ error: 'This checkout can no longer be cancelled' });
      return;
    }
    const state = await service.cancel(id.data, res.locals.customerID);
    if (state !== 'cancelled') {
      res
        .status(409)
        .json({ error: 'Payment is already complete or processing', state });
      return;
    }
    res.sendStatus(204);
  });

  router.post('/:id/resume', async (req, res) => {
    const id = checkoutID.safeParse(req.params.id);
    if (!id.success) {
      res.status(400).json({ error: 'Invalid checkout ID' });
      return;
    }
    const checkout = await service.getForCustomer(
      id.data,
      res.locals.customerID,
    );
    if (!checkout) {
      res.status(404).json({ error: 'Checkout not found' });
      return;
    }
    try {
      res.json(await service.resume(id.data, res.locals.customerID));
    } catch (error) {
      logger.error('Failed to resume Stripe checkout', {
        error: error instanceof Error ? error.message : String(error),
      });
      res
        .status(503)
        .json({ error: 'Unable to resume checkout; please retry' });
    }
  });
  return router;
}
