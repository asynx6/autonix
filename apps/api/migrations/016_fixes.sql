-- Fixes: webhook delivery ids (so the same delivery cannot start two runs) and API token scopes.
ALTER TABLE triggers ADD COLUMN IF NOT EXISTS deliveries jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE api_tokens ADD COLUMN IF NOT EXISTS scope text NOT NULL DEFAULT 'full';
