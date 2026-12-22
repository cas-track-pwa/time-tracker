-- Migration 009: Add token_version to users so password changes invalidate
-- previously issued tokens. Tokens carry the version they were issued with;
-- password changes increment it and issue a fresh token for the current session.
--
-- Apply to remote: npx wrangler d1 execute time-tracker --remote --file migrations/009_add_token_version.sql
-- Apply locally:   npx wrangler d1 execute time-tracker --local --file migrations/009_add_token_version.sql

ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0;
