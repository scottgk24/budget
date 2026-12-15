-- Bookkeeping for cheaper Plaid sync. Nullable / defaulted columns only; existing rows stay put.

ALTER TABLE "PlaidItem" ADD COLUMN "investmentsSyncedAt" TIMESTAMP(3),
ADD COLUMN "syncingAt" TIMESTAMP(3),
ADD COLUMN "syncRequested" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "syncForce" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "Workspace" ADD COLUMN "lastReclassifyAt" TIMESTAMP(3);
