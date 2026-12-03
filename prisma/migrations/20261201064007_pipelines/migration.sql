/*
  Warnings:

  - A unique constraint covering the columns `[template_version_id,variant]` on the table `lemlist_campaign` will be added. If there are existing duplicate values, this will fail.

*/
-- DropIndex
DROP INDEX "lemlist_campaign_template_version_id_key";

-- AlterTable
ALTER TABLE "lead" ADD COLUMN     "pipeline_id" UUID,
ADD COLUMN     "pipeline_stage_id" UUID;

-- AlterTable
ALTER TABLE "lemlist_campaign" ADD COLUMN     "variant" TEXT NOT NULL DEFAULT '';

-- AlterTable
ALTER TABLE "outreach_send" ADD COLUMN     "variant" TEXT NOT NULL DEFAULT '';

-- CreateTable
CREATE TABLE "pipeline" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "status" TEXT NOT NULL DEFAULT 'draft',
    "is_default" BOOLEAN NOT NULL DEFAULT false,
    "published_at" TIMESTAMP(3),
    "archived_at" TIMESTAMP(3),
    "created_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "pipeline_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pipeline_stage" (
    "id" UUID NOT NULL,
    "pipeline_id" UUID NOT NULL,
    "type" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "position" INTEGER NOT NULL,
    "actions" JSONB NOT NULL DEFAULT '[]',
    "removed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "pipeline_stage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "lead_checklist_tick" (
    "id" UUID NOT NULL,
    "lead_id" UUID NOT NULL,
    "stage_id" UUID NOT NULL,
    "item" TEXT NOT NULL,
    "done_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "done_by_id" UUID,
    "done_by_label" TEXT NOT NULL,
    "undone_at" TIMESTAMP(3),

    CONSTRAINT "lead_checklist_tick_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "pipeline_stage_pipeline_id_idx" ON "pipeline_stage"("pipeline_id");

-- CreateIndex
CREATE INDEX "lead_checklist_tick_lead_id_stage_id_idx" ON "lead_checklist_tick"("lead_id", "stage_id");

-- CreateIndex
CREATE INDEX "lead_pipeline_id_idx" ON "lead"("pipeline_id");

-- CreateIndex
CREATE UNIQUE INDEX "lemlist_campaign_template_version_id_variant_key" ON "lemlist_campaign"("template_version_id", "variant");

-- AddForeignKey
ALTER TABLE "pipeline_stage" ADD CONSTRAINT "pipeline_stage_pipeline_id_fkey" FOREIGN KEY ("pipeline_id") REFERENCES "pipeline"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
