/*
  Warnings:

  - A unique constraint covering the columns `[lead_id,kind]` on the table `outreach_send` will be added. If there are existing duplicate values, this will fail.

*/
-- DropIndex
DROP INDEX "outreach_send_lead_id_key";

-- AlterTable
ALTER TABLE "outreach_send" ADD COLUMN     "kind" TEXT NOT NULL DEFAULT 'sequence';

-- CreateIndex
CREATE UNIQUE INDEX "outreach_send_lead_id_kind_key" ON "outreach_send"("lead_id", "kind");
