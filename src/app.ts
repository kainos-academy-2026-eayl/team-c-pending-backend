/// <reference path="env.d.ts" />

import express, { type Express } from 'express';
import { OAuth2Client } from 'google-auth-library';
import Stripe from 'stripe';
import { correlationIdMiddleware } from './middleware/correlation_id';
import 'dotenv/config';
import basketController from './controllers/basket_controller';
import { createCustomerRouter } from './controllers/customer_controller';
import googleAuthRouter from './controllers/google_auth_controller';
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
import { AuthorizationService } from './services/authorization_service';
import BasketService from './services/basket_service';
import { CustomerService } from './services/customer_service';
import { GoogleAuthService } from './services/google_auth_service';
import { GoogleOAuthProvider } from './services/google_oauth_provider';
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
  const authorizationService = new AuthorizationService(customerRepository);
  const customerService = new CustomerService(customerRepository);
  const loginService = new LoginService(
    customerRepository,
    process.env.JWT_SECRET ?? '',
  );
  const googleClientId = process.env.GOOGLE_CLIENT_ID;
  const googleClientSecret = process.env.GOOGLE_CLIENT_SECRET;
  const googleRedirectUri = process.env.GOOGLE_REDIRECT_URI;
  const googleAuthConfigured = Boolean(
    googleClientId && googleClientSecret && googleRedirectUri,
  );
  if (
    (googleClientId || googleClientSecret || googleRedirectUri) &&
    !googleAuthConfigured
  ) {
    throw new Error(
      'Google sign-in requires GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, and GOOGLE_REDIRECT_URI',
    );
  }
  const googleAuthService =
    googleClientId && googleClientSecret && googleRedirectUri
      ? new GoogleAuthService(
          customerRepository,
          new GoogleOAuthProvider(
            new OAuth2Client(
              googleClientId,
              googleClientSecret,
              googleRedirectUri,
            ),
            googleClientId,
          ),
          loginService,
        )
      : undefined;
  const productRepository = new ProductRepository();
  const orderRepository = new OrderRepository();
  const orderService = new OrderService(orderRepository, authorizationService);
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
    if (!URL.canParse(frontendOrigin) || !URL.canParse(databaseURL)) {
      throw new Error('Stripe test checkout URLs are invalid');
    }
    const origin = new URL(frontendOrigin);
    const database = new URL(databaseURL);
    const mode = process.env.STRIPE_CHECKOUT_MODE ?? 'local';
    const local =
      mode === 'local' &&
      isLocalHost(origin.hostname) &&
      isLocalHost(database.hostname);
    const hostedDev =
      mode === 'dev' &&
      origin.protocol === 'https:' &&
      !isLocalHost(origin.hostname) &&
      database.hostname === process.env.STRIPE_DEV_DATABASE_HOST &&
      !isLocalHost(database.hostname) &&
      database.searchParams.getAll('sslmode').length === 1 &&
      database.searchParams.get('sslmode') === 'verify-full';
    if (
      (!local && !hostedDev) ||
      origin.origin !== frontendOrigin ||
      !['http:', 'https:'].includes(origin.protocol) ||
      !['postgres:', 'postgresql:'].includes(database.protocol) ||
      database.searchParams.has('host') ||
      database.searchParams.has('hostaddr')
    ) {
      throw new Error(
        'Stripe test checkout requires local URLs or explicit HTTPS dev configuration with a pinned database host and sslmode=verify-full',
      );
    }
    const stripe = new Stripe(key, { timeout: 30000, maxNetworkRetries: 1 });
    checkoutService = new StripeCheckoutService(
      stripe,
      orderRepository,
      new StripeCheckoutRepository(),
      frontendOrigin,
      webhookSecret,
    );
    app.post(
      '/stripe/webhook',
      express.raw({ type: 'application/json', limit: '100kb' }),
      createStripeWebhook(stripe, webhookSecret, checkoutService),
    );
    app.locals.stripeCheckoutService = checkoutService;
  }
  const productService = new ProductService(
    productRepository,
    checkoutService,
    authorizationService,
  );
  app.use(express.json({ limit: '100kb' }));

  app.locals.basketService = new BasketService(new BasketRepository(prisma));
  app.locals.reviewService = new ReviewService(new ReviewRepository());
  app.locals.customerService = customerService;
  app.locals.loginService = loginService;
  app.locals.googleAuthService = googleAuthService;
  app.locals.logger = logger;

  app.use('/', registrationRouter);
  app.use('/', loginRouter);
  app.use('/', googleAuthRouter);
  app.use('/products', createProductRouter(productService));
  app.use('/customers', createCustomerRouter(customerService));
  app.use('/basket', basketController);
  app.use('/orders', createOrderRouter(orderService, stripeEnabled));
  if (checkoutService) {
    app.use('/stripe/checkout', createStripeCheckoutRouter(checkoutService));
  }
  return app;
}
