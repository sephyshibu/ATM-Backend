-- A contact's own time zone (set by hand), so outreach goes in their working hours. Empty for everyone: the
-- country's time zone is used until someone sets one. Nothing existing is changed.

ALTER TABLE "person" ADD COLUMN "timezone" TEXT;
