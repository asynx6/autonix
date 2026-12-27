-- Control and safety: workspace checkpoints, audit log, secret vault, per-day usage.
CREATE TABLE run_checkpoints (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  run_id uuid REFERENCES agent_runs(id) ON DELETE CASCADE,
  label text NOT NULL DEFAULT '',
  files int NOT NULL DEFAULT 0,
  bytes bigint NOT NULL DEFAULT 0,
  diff jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  rolled_back_at timestamptz
);
CREATE INDEX run_checkpoints_run_idx ON run_checkpoints(run_id);
CREATE INDEX run_checkpoints_user_idx ON run_checkpoints(user_id, created_at DESC);

CREATE TABLE audit_entries (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  action text NOT NULL,
  detail text NOT NULL DEFAULT '',     -- encrypted
  run_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_entries_user_idx ON audit_entries(user_id, created_at DESC);

CREATE TABLE vault_secrets (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL,
  value text NOT NULL,                 -- encrypted
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, name)
);
