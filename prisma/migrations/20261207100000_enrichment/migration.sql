-- Clay enrichment: searches and their review list. New tables only; nothing existing is changed.

CREATE TABLE "enrichment_search" (
    "id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "query" TEXT NOT NULL DEFAULT '',
    "input" JSONB NOT NULL DEFAULT '{}',
    "clay_id" TEXT,
    "status" TEXT NOT NULL,
    "error" TEXT,
    "found" INTEGER NOT NULL DEFAULT 0,
    "has_more" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_by_id" UUID,
    "created_by_label" TEXT NOT NULL,

    CONSTRAINT "enrichment_search_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "enrichment_result" (
    "id" UUID NOT NULL,
    "search_id" UUID NOT NULL,
    "full_name" TEXT NOT NULL,
    "first_name" TEXT NOT NULL DEFAULT '',
    "last_name" TEXT NOT NULL DEFAULT '',
    "title" TEXT NOT NULL DEFAULT '',
    "company_name" TEXT NOT NULL DEFAULT '',
    "company_domain" TEXT,
    "linkedin_url" TEXT,
    "location" TEXT NOT NULL DEFAULT '',
    "email" TEXT,
    "email_state" TEXT NOT NULL DEFAULT 'none',
    "email_note" TEXT,
    "run_id" TEXT,
    "status" TEXT NOT NULL DEFAULT 'new',
    "person_id" UUID,
    "brand_id" UUID,
    "added_at" TIMESTAMP(3),
    "added_by_label" TEXT,
    "raw" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "enrichment_result_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "enrichment_search_created_at_idx" ON "enrichment_search"("created_at");
CREATE INDEX "enrichment_result_search_id_idx" ON "enrichment_result"("search_id");
CREATE INDEX "enrichment_result_run_id_idx" ON "enrichment_result"("run_id");

ALTER TABLE "enrichment_result" ADD CONSTRAINT "enrichment_result_search_id_fkey" FOREIGN KEY ("search_id") REFERENCES "enrichment_search"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
