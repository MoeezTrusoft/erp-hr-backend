-- HR-REC-POST — "where to post" per requisition, and one JobPosting row per
-- channel (website | linkedin | indeed). Additive only; existing rows are the
-- website listing.

ALTER TABLE "JobRequisition" ADD COLUMN "postingChannels" TEXT[] NOT NULL DEFAULT ARRAY['website']::TEXT[];
ALTER TABLE "JobRequisition" ADD CONSTRAINT "JobRequisition_postingChannels_known"
  CHECK ("postingChannels" <@ ARRAY['website', 'linkedin', 'indeed']::TEXT[]);

ALTER TABLE "JobPosting" ADD COLUMN "channel" TEXT NOT NULL DEFAULT 'website';
ALTER TABLE "JobPosting" ADD COLUMN "postedById" INTEGER;
ALTER TABLE "JobPosting" ADD COLUMN "postedByName" TEXT;
ALTER TABLE "JobPosting" ADD COLUMN "closedAt" TIMESTAMP(3);
ALTER TABLE "JobPosting" ADD CONSTRAINT "JobPosting_channel_known"
  CHECK ("channel" IN ('website', 'linkedin', 'indeed'));
CREATE INDEX "JobPosting_requisitionId_channel_idx" ON "JobPosting"("requisitionId", "channel");
