-- Agent runs: background jobs stored with their events, files and token use.
CREATE TABLE agent_runs (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  agent_id text,
  agent_name text NOT NULL DEFAULT '',
  task text NOT NULL DEFAULT '',           -- encrypted
  request text NOT NULL,                   -- encrypted JSON of the run request
  status text NOT NULL CHECK (status IN ('running','done','failed','cancelled','interrupted')),
  error text,                               -- encrypted
  input_tokens int NOT NULL DEFAULT 0,
  output_tokens int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE INDEX agent_runs_user_idx ON agent_runs(user_id, created_at DESC);

CREATE TABLE agent_run_events (
  run_id uuid NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  seq int NOT NULL,
  event text NOT NULL,                      -- encrypted JSON
  PRIMARY KEY (run_id, seq)
);

CREATE TABLE agent_run_files (
  run_id uuid NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  name text NOT NULL,
  size int NOT NULL DEFAULT 0,
  PRIMARY KEY (run_id, name)
);
