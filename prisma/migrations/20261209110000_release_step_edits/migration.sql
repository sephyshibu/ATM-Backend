-- Review & launch: this brand's own wording for the template's emails (the template itself is never changed).
-- One new column with an empty default; nothing existing is changed.

ALTER TABLE "outreach_release" ADD COLUMN "step_edits" JSONB NOT NULL DEFAULT '[]';
