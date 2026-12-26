CREATE TABLE agent_schedules (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  agent_id text NOT NULL,
  agent_name text NOT NULL DEFAULT '',
  name text NOT NULL DEFAULT '',
  kind text NOT NULL CHECK (kind IN ('once','daily','weekly','cron')),
  at timestamptz,
  time_of_day text,
  weekday smallint,
  cron text,
  timezone text NOT NULL,
  task text NOT NULL,                -- encrypted
  request text NOT NULL,             -- encrypted JSON of the run request (holds the provider key)
  permissions jsonb NOT NULL DEFAULT '{}',
  enabled boolean NOT NULL DEFAULT true,
  next_run_at timestamptz,
  last_run_at timestamptz,
  last_run_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX agent_schedules_user_idx ON agent_schedules(user_id, created_at DESC);
CREATE INDEX agent_schedules_due_idx ON agent_schedules(enabled, next_run_at);

ALTER TABLE agent_runs ADD COLUMN schedule_id uuid REFERENCES agent_schedules(id) ON DELETE SET NULL;
ALTER TABLE agent_runs ADD COLUMN seen boolean NOT NULL DEFAULT true;
CREATE INDEX agent_runs_schedule_idx ON agent_runs(schedule_id);
