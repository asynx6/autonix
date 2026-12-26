CREATE TABLE agent_tasks (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workflow_id uuid,
  title text NOT NULL,
  task text NOT NULL,
  agent_id text NOT NULL,
  agent_name text NOT NULL DEFAULT '',
  request text NOT NULL,           -- encrypted JSON of the run request (holds the provider key)
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','needs_you','done','failed','skipped')),
  outcome text CHECK (outcome IN ('pass','fail')),
  priority smallint NOT NULL DEFAULT 2 CHECK (priority BETWEEN 1 AND 3),
  depends_on uuid[] NOT NULL DEFAULT '{}',
  when_step uuid,
  when_outcome text CHECK (when_outcome IN ('pass','fail')),
  run_id uuid,
  review_agent_id text,
  review_run_id uuid,
  review_rounds smallint NOT NULL DEFAULT 0,
  max_rounds smallint NOT NULL DEFAULT 1,
  result text,
  review_notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX agent_tasks_user_idx ON agent_tasks(user_id, status, priority, created_at);
CREATE INDEX agent_tasks_run_idx ON agent_tasks(run_id);
CREATE INDEX agent_tasks_review_idx ON agent_tasks(review_run_id);

CREATE TABLE agent_workflows (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL,
  steps jsonb NOT NULL DEFAULT '[]',
  request text NOT NULL,           -- encrypted JSON of the run request template
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX agent_workflows_user_idx ON agent_workflows(user_id, created_at DESC);
