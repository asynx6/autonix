-- Knowledge: per-agent notes with citations, proposed skills, and the agents' research queue.
CREATE TABLE knowledge_notes (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  agent_id text NOT NULL,
  title text NOT NULL,
  body text NOT NULL,              -- encrypted
  source_url text,                 -- where it came from, if anywhere
  source_title text,
  research_id uuid REFERENCES research_runs(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX knowledge_notes_agent_idx ON knowledge_notes(user_id, agent_id, updated_at DESC);

CREATE TABLE skill_proposals (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  agent_id text NOT NULL,
  name text NOT NULL,
  description text NOT NULL,       -- encrypted
  body text NOT NULL,              -- encrypted SKILL.md
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','rejected')),
  pack_id text,                    -- set when accepted
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz
);
CREATE INDEX skill_proposals_user_idx ON skill_proposals(user_id, status, created_at DESC);
