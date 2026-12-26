# Implementation status

| Area | Status |
| --- | --- |
| Chat: streaming, stop, regenerate, edit, rename, pin, delete, search, export, feedback, attachments | Working. Images are sent to the model for the message they are attached to, until the page is reloaded; PDF and Office files up to 5 MB are converted to text |
| Projects: instructions, colour, star, attached files | Working; attached text files are included in the prompt |
| Skills | Ten built-in packs, loaded on demand. Loading and two of their scripts/CLIs are tested; how well a real model follows them is not |
| Agents and activity | Working with a connected model: progress, events, cancel, history; the report is saved as a file. Runs are background jobs on the server, stored encrypted per user, replayable after a reload, and survive a closed tab; a pending approval waits up to ten minutes. A run left running by a restart is marked interrupted. |
| Agent templates | Five ready agents - Programmer, Reviewer, Researcher, Writer, Web tester - each with specific instructions: what it does, how it works, rules, output format, and where it writes its files. "Improve instructions" asks the user's model to turn a one-line description into full instructions; the user edits them before saving. "New team" adds a lead, a builder, a reviewer and a web tester at once. |
| Schedules | Per agent: once, daily, weekly, or cron in the user's timezone; pause, edit, run now, delete. No overlap: a schedule skipped while its earlier run is still going. A firing missed while the server was down runs once. The run request (including the provider key) is encrypted per user and deleted with the schedule. Scheduled runs never ask for approval: only the permissions allowed on the schedule work, the rest are refused; terminal and file writes are off by default. Runs they start are marked "New" in the activity log until opened. |
| Limits and agent memory | Settings > Limits sets steps (max 50), parallel subagents (6), subagents per run (20), agent chain (4), delegations (20), tokens and seconds per run, runs at once per user (8). The server clamps to these ceilings whatever is saved and reads the limits on every run. A run over its token or time budget stops with a clear message; rate limits are retried with backoff. Long conversations are summarized by the model instead of failing. Each agent has agents/<id>/MEMORY.md (max 20,000 characters), read at the start of a run and updated at the end, with a view and clear button on the agent page. Optional "plan, work, then check" mode adds those instructions to the agent. |
| Orchestration | Task board with queued, running, needs you, and done; tasks have a priority, a dependency list, a review agent with a round limit, and an optional branch that runs only when a step passes or fails. A task runs as its own agent run; a failing dependency skips its dependants. The manager (Plan a goal) asks the model to split a goal into tasks for your agents. Workflows save an ordered set of steps and run them; a loop between steps is refused. A review gate sends the work back with the reviewer's notes until it says VERDICT: PASS or the round limit is reached, then the task waits under Needs you. An agent can ask the user a question mid-run (ask_user) and continue with the answer; the user can steer a running run from its card. Questions and steering are both limited to the owner of the run. |
| Terminal | Sandboxed shell, one command at a time |
| Files | Upload, preview, download, rename, delete |
| Research | Uses the server's own browser; automated tests use a local stand-in search page. Public search engines may block automated visits |
| Settings | All sections saved per account |

## Verification limits

- Model calls are tested against a local stand-in for the OpenAI wire format. No live provider has been called.
- The Docker image and Compose stack are exercised by CI.
- Accessibility has not been audited.
