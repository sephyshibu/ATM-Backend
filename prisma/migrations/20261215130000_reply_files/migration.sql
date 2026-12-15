-- A reply can carry files from its task. lemlist's inbox can't attach files, so when the reply is approved each file
-- goes in the email as a private download link (a random token, kept here only as its SHA-256 hash; 30 days; stops
-- working if the file is removed). Additive only: one new column, one new table.

ALTER TABLE "reply_draft" ADD COLUMN "file_ids" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

CREATE TABLE "work_file_share" (
  "id" UUID NOT NULL,
  "token_hash" TEXT NOT NULL,
  "file_id" UUID NOT NULL,
  "draft_id" UUID NOT NULL,
  "expires_at" TIMESTAMP(3) NOT NULL,
  "revoked_at" TIMESTAMP(3),
  "downloads" INTEGER NOT NULL DEFAULT 0,
  "last_download_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "work_file_share_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "work_file_share_file_id_fkey" FOREIGN KEY ("file_id") REFERENCES "work_task_file"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "work_file_share_token_hash_key" ON "work_file_share"("token_hash");
CREATE INDEX "work_file_share_file_id_idx" ON "work_file_share"("file_id");
