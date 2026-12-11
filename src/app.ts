/// <reference path="env.d.ts" />

import express, { type Express } from 'express';
import Stripe from 'stripe';
import { correlationIdMiddleware } from './middleware/correlation_id';
import { requireAdmin } from './middleware/require_admin';
import 'dotenv/config';
import basketController from './controllers/basket_controller';
import { createCustomerRouter } from './controllers/customer_controller';
import utilityRouter from './controllers/health_controller';
import loginRouter from './controllers/login_controller';
import { createOrderRouter } from './controllers/order_controller';
import { createProductRouter } from './controllers/product_controller';
import registrationRouter from './controllers/registration_controller';
import {
  createStripeCheckoutRouter,
  createStripeWebhook,
} from './controllers/stripe_checkout_controller';
import logger from './lib/logger';
import { logRequest } from './monitoring/requestLogged';
import BasketRepository from './prisma_repo/basket_repository';
import { CustomerRepository } from './prisma_repo/customer_repository';
import { OrderRepository } from './prisma_repo/order_repository';
import { ProductRepository } from './prisma_repo/product_repository';
import ReviewRepository from './prisma_repo/review_repository';
import { StripeCheckoutRepository } from './prisma_repo/stripe_checkout_repository';
import prisma from './prismaClient';
import BasketService from './services/basket_service';
import { CustomerService } from './services/customer_service';
import { LoginService } from './services/login_service';
import OrderService from './services/order_service';
import { ProductService } from './services/product_service';
import ReviewService from './services/review_service';
import { StripeCheckoutService } from './services/stripe_checkout_service';

function isLocalHost(hostname: string): boolean {
  return ['localhost', '127.0.0.1', '[::1]'].includes(hostname);
}

export function createApp(): Express {
  const app = express();
  // Leave HSTS off until HTTPS is verified. The value is seconds of HTTPS-only browser access
  const hstsMaxAge = process.env.HSTS_MAX_AGE;
  if (hstsMaxAge !== undefined) {
    // Reject invalid durations, zero tells browsers to clear a saved policy
    if (
      !/^\d+$/.test(hstsMaxAge) ||
      !Number.isSafeInteger(Number(hstsMaxAge))
    ) {
      throw new Error(
        'HSTS_MAX_AGE must be a non-negative safe integer in seconds',
      );
    }
    // Cover every route, including health checks and errors, before they can send a response
    // HTTPS may end at a proxy, so Express does not need to see a secure connection itself
    app.use((_req, res, next) => {
      // Browsers only accept this over HTTPS, unverified subdomains are deliberately excluded
      res.setHeader(
        'Strict-Transport-Security',
        `max-age=${Number(hstsMaxAge)}`,
      );
      next();
    });
  }

  app.use(correlationIdMiddleware);
  app.use((_req, res, next) => {
    res.on('close', () => {
      logRequest(res.statusCode);
    });
    next();
  });
  app.use('/', utilityRouter);

  // initialize repositories and services
  const customerRepository = new CustomerRepository();
  const customerService = new CustomerService(customerRepository);
  const loginService = new LoginService(
    customerRepository,
    process.env.JWT_SECRET ?? '',
  );
  const productRepository = new ProductRepository();
  const productService = new ProductService(productRepository);
  const orderRepository = new OrderRepository();
  const orderService = new OrderService(orderRepository);
  const stripeEnabled = process.env.STRIPE_CHECKOUT_ENABLED === 'true';
  let checkoutService: StripeCheckoutService | undefined;
  if (stripeEnabled) {
    const key = process.env.STRIPE_SECRET_KEY;
    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
    const frontendOrigin = process.env.STRIPE_FRONTEND_ORIGIN;
    const databaseURL = process.env.DATABASE_URL;
    if (
      !key ||
      !(key.startsWith('sk_test_') || key.startsWith('rk_test_')) ||
      !webhookSecret?.startsWith('whsec_') ||
      !frontendOrigin ||
      !databaseURL
    ) {
      throw new Error('Stripe test checkout configuration is incomplete');
    }
    const origin = new URL(frontendOrigin);
    const database = new URL(databaseURL);
    if (
      !isLocalHost(origin.hostname) ||
      origin.origin !== frontendOrigin ||
      !isLocalHost(database.hostname) ||
      database.searchParams.has('host')
    ) {
      throw new Error(
        'Stripe test checkout requires local frontend and database URLs',
      );
    }
    const stripe = new Stripe(key, { timeout: 30000, maxNetworkRetries: 1 });
    checkoutService = new StripeCheckoutService(
      stripe,
      orderRepository,
      new StripeCheckoutRepository(),
      frontendOrigin,
    );
    app.post(
      '/stripe/webhook',
      express.raw({ type: 'application/json', limit: '100kb' }),
      createStripeWebhook(stripe, webhookSecret, checkoutService),
    );
    app.locals.stripeCheckoutService = checkoutService;
  }
  app.use(express.json({ limit: '100kb' }));

  app.locals.basketService = new BasketService(new BasketRepository(prisma));
  app.locals.reviewService = new ReviewService(new ReviewRepository());
  app.locals.customerService = customerService;
  app.locals.loginService = loginService;
  app.locals.logger = logger;

  app.use('/', registrationRouter);
  app.use('/', loginRouter);
  app.use('/products', createProductRouter(productService));
  app.use('/customers', createCustomerRouter(customerService));
  app.use('/basket', basketController);
  app.use('/orders', createOrderRouter(orderService, stripeEnabled));
  if (checkoutService) {
    app.use('/stripe/checkout', createStripeCheckoutRouter(checkoutService));
  }
  app.use('/admin', requireAdmin);

  return app;
}
