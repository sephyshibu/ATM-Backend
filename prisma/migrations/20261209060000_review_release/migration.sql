-- Review before sending: a lead reaching Target waits here until someone with "Approve the weekly batch" reviews
-- its emails, picks the launch date and approves. New table only; nothing existing is changed.

CREATE TABLE "outreach_release" (
    "id" UUID NOT NULL,
    "lead_id" UUID NOT NULL,
    "brand_id" UUID NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'review',
    "template_id" UUID,
    "extra_steps" JSONB NOT NULL DEFAULT '[]',
    "launch_date" TEXT,
    "token" INTEGER NOT NULL DEFAULT 0,
    "note" TEXT,
    "error" TEXT,
    "approved_by_id" UUID,
    "approved_by_label" TEXT,
    "approved_at" TIMESTAMP(3),
    "released_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "outreach_release_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "outreach_release_lead_id_idx" ON "outreach_release"("lead_id");
CREATE INDEX "outreach_release_status_idx" ON "outreach_release"("status");
