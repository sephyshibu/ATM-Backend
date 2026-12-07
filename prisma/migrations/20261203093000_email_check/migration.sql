-- lemlist's email address check on people (additive; existing people start unchecked).
ALTER TABLE "person" ADD COLUMN "email_check" TEXT,
ADD COLUMN "email_checked_at" TIMESTAMP(3);
