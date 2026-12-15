-- Files attached to a task (a quotation, a profile, a screenshot). The file itself is in S3 (private bucket,
-- encrypted); this row says which task, who, and how to find it. A removed file is hidden, never deleted.
-- A new table only: nothing existing is changed.

CREATE TABLE "work_task_file" (
  "id" UUID NOT NULL,
  "task_id" UUID NOT NULL,
  "file_name" TEXT NOT NULL,
  "file_type" TEXT NOT NULL,
  "content_type" TEXT NOT NULL,
  "size_bytes" INTEGER NOT NULL,
  "sha256" TEXT NOT NULL,
  "file_key" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'uploading',
  "uploaded_by_id" UUID NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "removed_at" TIMESTAMP(3),
  "removed_by_id" UUID,
  CONSTRAINT "work_task_file_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "work_task_file_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "work_task"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "work_task_file_task_id_idx" ON "work_task_file"("task_id");
