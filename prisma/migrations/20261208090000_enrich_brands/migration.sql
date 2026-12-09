-- Enrich brands with Clay: which brand a found person is for, what a batch asked for, and company details
-- waiting for verification. New columns and a new table only; nothing existing is changed.

ALTER TABLE "enrichment_search" ADD COLUMN "options" JSONB NOT NULL DEFAULT '{}';
ALTER TABLE "enrichment_result" ADD COLUMN "for_brand_id" UUID;
CREATE INDEX "enrichment_result_for_brand_id_idx" ON "enrichment_result"("for_brand_id");

CREATE TABLE "enrichment_company" (
    "id" UUID NOT NULL,
    "search_id" UUID NOT NULL,
    "brand_id" UUID NOT NULL,
    "run_id" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "note" TEXT,
    "fields" JSONB NOT NULL DEFAULT '{}',
    "raw" JSONB NOT NULL DEFAULT '{}',
    "applied_at" TIMESTAMP(3),
    "applied_by_label" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "enrichment_company_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "enrichment_company_brand_id_idx" ON "enrichment_company"("brand_id");
CREATE INDEX "enrichment_company_run_id_idx" ON "enrichment_company"("run_id");
ALTER TABLE "enrichment_company" ADD CONSTRAINT "enrichment_company_search_id_fkey" FOREIGN KEY ("search_id") REFERENCES "enrichment_search"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
