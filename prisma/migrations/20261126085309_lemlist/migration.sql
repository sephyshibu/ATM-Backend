-- AlterTable
ALTER TABLE "organisation" ADD COLUMN     "outreach_stopped_at" TIMESTAMP(3),
ADD COLUMN     "outreach_stopped_by_id" UUID,
ADD COLUMN     "outreach_stopped_reason" TEXT;

-- CreateTable
CREATE TABLE "integration_state" (
    "key" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "updated_by" TEXT,

    CONSTRAINT "integration_state_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "lemlist_campaign" (
    "id" UUID NOT NULL,
    "template_version_id" UUID NOT NULL,
    "lemlist_campaign_id" TEXT NOT NULL,
    "sequence_id" TEXT,
    "name" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'creating',
    "steps_added" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "lemlist_campaign_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "outreach_send" (
    "id" UUID NOT NULL,
    "lead_id" UUID NOT NULL,
    "brand_id" UUID NOT NULL,
    "person_id" UUID,
    "email" TEXT NOT NULL,
    "template_version_id" UUID NOT NULL,
    "template_name" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "variables" JSONB NOT NULL DEFAULT '{}',
    "status" TEXT NOT NULL DEFAULT 'queued',
    "error" TEXT,
    "lemlist_campaign_id" TEXT,
    "lemlist_lead_id" TEXT,
    "pushed_at" TIMESTAMP(3),
    "paused_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_by_id" UUID,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "outreach_send_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "lemlist_event" (
    "id" UUID NOT NULL,
    "activity_id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "campaign_id" TEXT,
    "lead_email" TEXT,
    "sequence_step" INTEGER,
    "occurred_at" TIMESTAMP(3),
    "payload" JSONB NOT NULL,
    "received_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "status" TEXT NOT NULL DEFAULT 'received',
    "outcome" TEXT,
    "send_id" UUID,
    "lead_id" UUID,
    "brand_id" UUID,
    "processed_at" TIMESTAMP(3),

    CONSTRAINT "lemlist_event_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "lemlist_campaign_template_version_id_key" ON "lemlist_campaign"("template_version_id");

-- CreateIndex
CREATE UNIQUE INDEX "lemlist_campaign_lemlist_campaign_id_key" ON "lemlist_campaign"("lemlist_campaign_id");

-- CreateIndex
CREATE UNIQUE INDEX "outreach_send_lead_id_key" ON "outreach_send"("lead_id");

-- CreateIndex
CREATE INDEX "outreach_send_brand_id_idx" ON "outreach_send"("brand_id");

-- CreateIndex
CREATE INDEX "outreach_send_lemlist_campaign_id_email_idx" ON "outreach_send"("lemlist_campaign_id", "email");

-- CreateIndex
CREATE UNIQUE INDEX "lemlist_event_activity_id_key" ON "lemlist_event"("activity_id");

-- CreateIndex
CREATE INDEX "lemlist_event_brand_id_received_at_idx" ON "lemlist_event"("brand_id", "received_at");

-- CreateIndex
CREATE INDEX "lemlist_event_status_idx" ON "lemlist_event"("status");
