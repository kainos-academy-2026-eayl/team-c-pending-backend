ALTER TABLE "Customer"
ALTER COLUMN "password" DROP NOT NULL;

CREATE TABLE "GoogleIdentity" (
    "subject" TEXT NOT NULL,
    "customerID" INTEGER NOT NULL,

    CONSTRAINT "GoogleIdentity_pkey" PRIMARY KEY ("subject")
);

CREATE UNIQUE INDEX "GoogleIdentity_customerID_key"
ON "GoogleIdentity"("customerID");

ALTER TABLE "GoogleIdentity"
ADD CONSTRAINT "GoogleIdentity_customerID_fkey"
FOREIGN KEY ("customerID") REFERENCES "Customer"("customerID")
ON DELETE CASCADE ON UPDATE CASCADE;
