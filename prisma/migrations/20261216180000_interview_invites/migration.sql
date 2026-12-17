-- HR-REC-INVITE: interview invitations the candidate answers by picking a slot.
-- HR offers a few free slots (found from the interviewers' real availability);
-- the candidate opens a private link, picks one, and the interview is booked.
-- Only an HMAC of the link token is stored.
CREATE TABLE "interview_invites" (
    "id" SERIAL NOT NULL,
    "tenantId" UUID,
    "applicationId" INTEGER NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "interviewType" "InterviewType" NOT NULL DEFAULT 'PANEL',
    "durationMinutes" INTEGER NOT NULL DEFAULT 60,
    "location" TEXT,
    "interviewerIds" INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[],
    "slots" JSONB NOT NULL,
    "message" TEXT,
    "status" TEXT NOT NULL DEFAULT 'SENT',
    "emailStatus" TEXT,
    "emailError" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "bookedStart" TIMESTAMP(3),
    "bookedAt" TIMESTAMP(3),
    "interviewId" INTEGER,
    "createdById" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "interview_invites_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "interview_invites_status_check" CHECK ("status" IN ('SENT', 'BOOKED', 'CANCELLED', 'EXPIRED')),
    CONSTRAINT "interview_invites_duration_check" CHECK ("durationMinutes" BETWEEN 15 AND 480)
);

CREATE UNIQUE INDEX "interview_invites_tokenHash_key" ON "interview_invites"("tokenHash");
CREATE INDEX "interview_invites_tenantId_status_idx" ON "interview_invites"("tenantId", "status");
CREATE INDEX "interview_invites_applicationId_idx" ON "interview_invites"("applicationId");

ALTER TABLE "interview_invites" ADD CONSTRAINT "interview_invites_applicationId_fkey"
    FOREIGN KEY ("applicationId") REFERENCES "Application"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Same tenant isolation as the other recruitment tables.
ALTER TABLE "interview_invites" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "interview_invites" FORCE ROW LEVEL SECURITY;
CREATE POLICY interview_invites_tenant ON "interview_invites" USING ("tenantId" = public.hr_current_tenant() OR current_setting('app.tenant_bypass', true) = 'on') WITH CHECK ("tenantId" = public.hr_current_tenant() OR current_setting('app.tenant_bypass', true) = 'on');
