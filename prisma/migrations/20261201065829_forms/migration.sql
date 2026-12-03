-- CreateTable
CREATE TABLE "form" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'draft',
    "fields" JSONB NOT NULL DEFAULT '[]',
    "intro" TEXT,
    "thank_you" TEXT,
    "invite_subject" TEXT,
    "invite_message" TEXT,
    "pipeline_id" UUID,
    "published_at" TIMESTAMP(3),
    "archived_at" TIMESTAMP(3),
    "created_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "form_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "form_submission" (
    "id" UUID NOT NULL,
    "form_id" UUID NOT NULL,
    "fields_snapshot" JSONB NOT NULL,
    "answers" JSONB NOT NULL,
    "score" INTEGER,
    "max_score" INTEGER,
    "status" TEXT NOT NULL,
    "triage_code" TEXT,
    "triage_note" TEXT,
    "triaged_at" TIMESTAMP(3),
    "triaged_by_id" UUID,
    "triaged_by_label" TEXT,
    "invite_id" UUID,
    "lead_id" UUID,
    "brand_id" UUID,
    "person_id" UUID,
    "ip" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "form_submission_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "form_invite" (
    "id" UUID NOT NULL,
    "form_id" UUID NOT NULL,
    "lead_id" UUID NOT NULL,
    "stage_id" UUID,
    "token" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "sent_at" TIMESTAMP(3),
    "answered_at" TIMESTAMP(3),
    "sent_by_id" UUID,
    "sent_by_label" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "form_invite_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "form_slug_key" ON "form"("slug");

-- CreateIndex
CREATE INDEX "form_submission_form_id_status_idx" ON "form_submission"("form_id", "status");

-- CreateIndex
CREATE INDEX "form_submission_lead_id_idx" ON "form_submission"("lead_id");

-- CreateIndex
CREATE UNIQUE INDEX "form_invite_token_key" ON "form_invite"("token");

-- CreateIndex
CREATE INDEX "form_invite_lead_id_idx" ON "form_invite"("lead_id");

-- AddForeignKey
ALTER TABLE "form_submission" ADD CONSTRAINT "form_submission_form_id_fkey" FOREIGN KEY ("form_id") REFERENCES "form"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
