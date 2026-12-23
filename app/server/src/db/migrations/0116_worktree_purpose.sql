-- Why a spawned worktree was created (`WorktreePurpose`): a JSON object
-- `{kind, source, pullRequest?}` written once at creation. NULL on every row
-- created before it was recorded, which reads as an UNKNOWN purpose; nothing
-- backfills it, because no older evidence can tell a review checkout from a
-- feature tree with certainty.
ALTER TABLE worktrees ADD COLUMN purpose_json TEXT;
