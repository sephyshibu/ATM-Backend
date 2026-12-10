-- Review & launch for every email sequence: the outreach, the booking emails, the nurture emails and a pipeline
-- step's emails. Existing reviews are the outreach ("sequence"). Two new columns with defaults; nothing else changes.

ALTER TABLE "outreach_release" ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'sequence';
ALTER TABLE "outreach_release" ADD COLUMN "stage_id" UUID;
CREATE INDEX "outreach_release_lead_id_kind_idx" ON "outreach_release"("lead_id", "kind");
