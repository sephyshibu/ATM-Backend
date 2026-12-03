-- Lead history: the pipeline stage's own name before and after a move (additive; old rows keep null).
ALTER TABLE "lead_move" ADD COLUMN "from_step" TEXT,
ADD COLUMN "to_step" TEXT;
