-- Integrations: API tokens, triggers (webhook and file change), and notification channels.
CREATE TABLE api_tokens (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL DEFAULT '',
  prefix text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);
CREATE INDEX api_tokens_user_idx ON api_tokens(user_id, created_at DESC);

CREATE TABLE triggers (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('webhook','file')),
  name text NOT NULL DEFAULT '',
  secret text,                -- encrypted; webhook signing key
  path text,                  -- file-relative path for kind = file
  agent_id text NOT NULL,
  agent_name text NOT NULL DEFAULT '',
  task text NOT NULL,         -- encrypted
  request text NOT NULL,      -- encrypted JSON of the run request
  permissions jsonb NOT NULL DEFAULT '{}',
  enabled boolean NOT NULL DEFAULT true,
  last_hash text,
  last_triggered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX triggers_user_idx ON triggers(user_id, created_at DESC);
CREATE INDEX triggers_kind_idx ON triggers(kind, enabled);

CREATE TABLE integrations (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('discord','telegram','github')),
  config text NOT NULL,       -- encrypted JSON
  linked_chat text,           -- chat/channel whose replies count as the owner's
  last_update bigint,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, kind)
);
