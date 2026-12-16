ALTER TABLE "Product" ADD COLUMN "seedKey" TEXT;

CREATE UNIQUE INDEX "Product_seedKey_key" ON "Product"("seedKey");
