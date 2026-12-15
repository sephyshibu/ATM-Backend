-- Replies, tasks and notifications: tasks found in a brand's replies (who does it, by when, when it was done),
-- reply drafts that an approver sends in the lemlist thread, and each person's notifications.
-- Three new tables; nothing existing is changed.

CREATE TABLE "work_task" (
    "id" UUID NOT NULL,
    "lead_id" UUID,
    "brand_id" UUID,
    "title" TEXT NOT NULL,
    "details" TEXT NOT NULL DEFAULT '',
    "status" TEXT NOT NULL DEFAULT 'open',
    "due_date" TEXT,
    "assignee_id" UUID,
    "source_activity_id" TEXT,
    "source_excerpt" TEXT,
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "done_at" TIMESTAMP(3),
    "done_by_id" UUID,
    "done_note" TEXT,
    CONSTRAINT "work_task_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "work_task_assignee_id_status_idx" ON "work_task"("assignee_id", "status");
CREATE INDEX "work_task_brand_id_idx" ON "work_task"("brand_id");

CREATE TABLE "reply_draft" (
    "id" UUID NOT NULL,
    "task_id" UUID,
    "lead_id" UUID,
    "brand_id" UUID NOT NULL,
    "reply_to_activity_id" TEXT,
    "message" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'draft',
    "author_id" UUID NOT NULL,
    "submitted_at" TIMESTAMP(3),
    "reviewed_by_id" UUID,
    "reviewed_at" TIMESTAMP(3),
    "review_note" TEXT,
    "sent_at" TIMESTAMP(3),
    "sent_to" TEXT,
    "error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "reply_draft_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "reply_draft_brand_id_idx" ON "reply_draft"("brand_id");
CREATE INDEX "reply_draft_status_idx" ON "reply_draft"("status");
CREATE INDEX "reply_draft_author_id_idx" ON "reply_draft"("author_id");

CREATE TABLE "notification" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL DEFAULT '',
    "link" TEXT,
    "read_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "notification_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "notification_user_id_read_at_idx" ON "notification"("user_id", "read_at");
