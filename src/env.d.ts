import type BasketService from './services/basket_service';
import type { CustomerService } from './services/customer_service';
import type { GoogleAuthService } from './services/google_auth_service';
import type { LoginService } from './services/login_service';
import type { ProductService } from './services/product_service';
import type ReviewService from './services/review_service';

declare global {
  namespace Express {
    interface Locals {
      loginService: LoginService;
      googleAuthService: GoogleAuthService | undefined;
      customerService: CustomerService;
      productService: ProductService;
      basketService: BasketService;
      reviewService: ReviewService;
    }
  }
}
