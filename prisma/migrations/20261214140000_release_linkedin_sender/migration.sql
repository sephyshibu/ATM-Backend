-- The LinkedIn account (a lemlist team member, usr_…) that does a reviewed sequence's LinkedIn steps. Empty: the
-- default from Settings → Outreach. One new column; nothing existing is changed.

ALTER TABLE "outreach_release" ADD COLUMN "linkedin_sender_id" TEXT;
