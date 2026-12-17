-- HR-REC-POST — the company's LinkedIn page connection (one per company) for
-- publishing job posts from the ERP, and the LinkedIn post id on a posting.
-- Tokens are app-encrypted (c4.v1 envelopes). Additive.

CREATE TABLE "LinkedInConnection" (
  "id" SERIAL PRIMARY KEY,
  "tenantId" UUID NOT NULL,
  "organizationUrn" TEXT,
  "organizationName" TEXT,
  "organizations" JSONB,
  "accessTokenEnc" TEXT,
  "refreshTokenEnc" TEXT,
  "expiresAt" TIMESTAMP(3),
  "refreshExpiresAt" TIMESTAMP(3),
  "scopes" TEXT,
  "connectedById" INTEGER,
  "connectedByName" TEXT,
  "connectedAt" TIMESTAMP(3),
  "pendingState" TEXT,
  "pendingStateAt" TIMESTAMP(3),
  "pendingById" INTEGER,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "LinkedInConnection_organizationUrn_shape"
    CHECK ("organizationUrn" IS NULL OR "organizationUrn" ~ '^urn:li:organization:[0-9]+$'),
  CONSTRAINT "LinkedInConnection_token_encrypted"
    CHECK (("accessTokenEnc" IS NULL OR "accessTokenEnc" LIKE 'c4.v%')
       AND ("refreshTokenEnc" IS NULL OR "refreshTokenEnc" LIKE 'c4.v%'))
);
CREATE UNIQUE INDEX "LinkedInConnection_tenantId_key" ON "LinkedInConnection"("tenantId");

ALTER TABLE "JobPosting" ADD COLUMN "externalId" TEXT;
