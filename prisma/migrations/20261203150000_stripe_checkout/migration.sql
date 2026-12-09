CREATE TABLE "StripeCheckout" (
    "id" TEXT NOT NULL,
    "orderID" INTEGER NOT NULL,
    "sessionID" TEXT,
    "state" TEXT NOT NULL DEFAULT 'creating',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "StripeCheckout_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "StripeCheckout_orderID_key" ON "StripeCheckout"("orderID");
CREATE UNIQUE INDEX "StripeCheckout_sessionID_key" ON "StripeCheckout"("sessionID");
ALTER TABLE "StripeCheckout" ADD CONSTRAINT "StripeCheckout_orderID_fkey"
    FOREIGN KEY ("orderID") REFERENCES "Order"("orderID") ON DELETE RESTRICT ON UPDATE CASCADE;
