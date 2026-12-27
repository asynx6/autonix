-- Agent quality: instruction versions, scored test runs, and a fallback model per run.
CREATE TABLE agent_versions (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  agent_id text NOT NULL,
  version int NOT NULL,
  name text NOT NULL DEFAULT '',
  description text NOT NULL DEFAULT '',
  instructions text NOT NULL DEFAULT '',
  tools jsonb NOT NULL DEFAULT '[]',
  model text NOT NULL DEFAULT '',
  fallback_model text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, agent_id, version)
);
CREATE INDEX agent_versions_agent_idx ON agent_versions(user_id, agent_id, version DESC);

CREATE TABLE agent_evals (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  agent_id text NOT NULL,
  version int NOT NULL DEFAULT 0,
  model text NOT NULL DEFAULT '',
  task text NOT NULL,
  rubric text NOT NULL DEFAULT '',
  answer text NOT NULL DEFAULT '',
  score int NOT NULL DEFAULT 0,
  notes text NOT NULL DEFAULT '',
  input_tokens int NOT NULL DEFAULT 0,
  output_tokens int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX agent_evals_agent_idx ON agent_evals(user_id, agent_id, created_at DESC);
