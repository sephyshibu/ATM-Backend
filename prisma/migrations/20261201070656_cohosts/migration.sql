-- AlterTable
ALTER TABLE "event_type" ADD COLUMN     "co_host_ids" UUID[] DEFAULT ARRAY[]::UUID[];
