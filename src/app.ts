/// <reference path="env.d.ts" />

import express, { type Express } from 'express';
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
import logger from './lib/logger';
import { logRequest } from './monitoring/requestLogged';
import BasketRepository from './prisma_repo/basket_repository';
import { CustomerRepository } from './prisma_repo/customer_repository';
import { OrderRepository } from './prisma_repo/order_repository';
import { ProductRepository } from './prisma_repo/product_repository';
import ReviewRepository from './prisma_repo/review_repository';
import prisma from './prismaClient';
import BasketService from './services/basket_service';
import { CustomerService } from './services/customer_service';
import { LoginService } from './services/login_service';
import OrderService from './services/order_service';
import { ProductService } from './services/product_service';
import ReviewService from './services/review_service';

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
  app.use(express.json({ limit: '100kb' }));

  app.use(express.json({ limit: '100kb' }));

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
  app.use('/orders', createOrderRouter(orderService));
  app.use('/admin', requireAdmin);

  return app;
}
