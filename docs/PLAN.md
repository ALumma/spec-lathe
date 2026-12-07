# Spec Lathe v1 Project Plan

This is the working roadmap from the current planner-ready foundation to a complete, durable execution platform.

## Current state

### Working

- Project intake from Markdown PRDs
- Markdown agent templates with a locked, mandatory planner
- Roster construction with an eight-agent ceiling
- SQLite persistence for projects, runs, agents, plans, planner messages, and events
- Plan validation, traceability, dependency checks, and approval gate
- Stop/resume lifecycle
- Deterministic in-memory scheduler
- TensorFold adapter:
  - health checks
  - model discovery
  - chat
  - tool calls
  - token-usage accounting
  - typed errors
- Persisted freeform planner chat
- Separate plan synthesis
- Native structured-output preference with prompt-validated JSON fallback
- Bounded JSON repair attempts and fail-closed behavior
- Planner chat and plan review UI
- Live planner E2E test against `DeepSeek-V4.1-Flash-1017`
- TensorFold benchmark: 6/7 checks pass

### Not wired yet

- `startExecution()` only changes the run status. It does not start agents.
- The scheduler exists but is not connected to persistence or agents.
- There is no target repository path on a project.
- There are no persisted tasks, attempts, sessions, worktrees, or usage records.
- There is no agent runtime or tool execution loop.
- There is no reviewer/tester completion workflow.
- The UI explicitly says the execution loop is not connected.
- Native structured output remains unsupported by the served model; the prompt fallback is the normal path.

---

## v1 definition of done

Spec Lathe v1 is complete when the user can:

1. Create a project from a PRD and a target Git repository.
2. Chat with the planner and approve a validated design.
3. Start execution with up to eight agents, including the locked planner.
4. Run task DAGs in parallel with separate worktrees and branches.
5. Survive crashes, inference outages, and restarts without duplicate side effects.
6. Stop and resume execution safely.
7. Inspect task status, logs, diffs, tests, and token usage.
8. Require tester/reviewer evidence before completion.
9. Review the final branch and merge it manually.
10. Complete a run only after explicit user acceptance.

No automatic push, merge, or branch deletion.

---

## 1. Target repository and durable execution schema

### Project repository

Add to each project:

- `repoPath` — local Git repository path
- `baseBranch` — branch to start from, default `main`
- Snapshot both values into the run configuration

Validate on project/run creation:

- path exists
- path is a Git repository
- base branch exists
- repository is not in an unsupported dirty state
- no unsupported submodule/worktree state

### Schema migrations

The database currently uses `CREATE TABLE IF NOT EXISTS` only. Add:

- `schema_migrations` table
- forward migrations
- migration tests from an empty database and from the current schema

### New tables

- `tasks`
  - id, run_id, plan_version
  - title, description, role
  - status, assigned_agent_id
  - dependency IDs
  - requirement IDs
  - acceptance criteria
  - file scopes
  - attempt count, max attempts
  - branch/worktree/base commit
  - timestamps and error
- `task_attempts`
  - task ID, attempt number, agent ID
  - status, start/end time
  - inference usage
  - result summary and evidence
- `agent_sessions`
  - agent ID, task ID, session status
  - started/stopped timestamps
  - last activity
- `usage_ledger`
  - run, agent, task, model
  - input/output/reasoning/cached tokens
  - request duration
- `task_evidence`
  - test output, commands, diffs, commit IDs, summaries
- `run_worktrees`
  - worktree path, branch, base commit, status
- `confirmations`
  - pending user approval for destructive actions

### Concurrency and correctness

- Add a database-level constraint preventing two active runs.
- Use atomic compare-and-set transitions for start, approve, execute, stop, and complete.
- Add idempotency keys for execution actions.
- Ensure every side effect is recorded before or immediately after it occurs.

**Done when:** an approved plan produces persisted task rows and a restart can reconstruct the complete run state.

---

## 2. Worktree and branch manager

Recommended model:

- One **run integration branch** and integration worktree.
- One **task worktree/branch** per task, based on the current integration commit.
- Agent worktrees are isolated from each other.
- Successful task diffs are applied to the integration worktree.
- The final integration branch is presented to the user for manual merge.

Required operations:

- create/remove worktrees
- create branches
- capture base/head commits
- capture `git status` and `git diff`
- commit task changes
- prevent push, merge, rebase, reset-hard, and branch deletion by agents
- preserve worktrees after failure for inspection
- clean up only after explicit confirmation

Also:

- enforce file-scope conflicts in scheduling
- detect overlapping task scopes and avoid running them concurrently
- handle merge/patch conflicts by failing the task or creating remediation work

**Done when:** two agents can work on separate branches in separate worktrees without interfering, and no agent can push or merge.

---

## 3. Agent runtime and tool loop

Build the actual execution engine.

### Session setup

Each agent receives:

- snapshotted system prompt
- PRD
- approved plan
- task description
- dependency results
- acceptance criteria
- file scopes
- worktree path and branch
- relevant project context

### Tools

Minimum tool set:

- `repo.list`
- `repo.read`
- `repo.search`
- `repo.write`
- `repo.patch`
- `shell.run`
- `test.run`
- `git.status`
- `git.diff`
- `git.commit`
- `task.complete`
- `task.request_help`

Not allowed without confirmation:

- `git push`
- `git merge`
- branch deletion
- destructive shell commands
- deleting files outside the task worktree

### Agent loop

- call TensorFold
- parse tool calls
- validate arguments
- execute tool
- persist tool result
- append result to conversation
- repeat until task completion or stop condition
- persist a checkpoint after every tool call
- check the stop signal between turns
- detect repeated identical failures
- use template `maxTurns` plus wall-clock and token budgets
- do not impose a low fixed tool-call cap
- pause for user confirmation on risky actions

### Completion contract

The agent must return structured data:

- task summary
- files changed
- commands run
- tests run and results
- commit IDs
- acceptance-criteria evidence
- unresolved issues
- whether help is needed

**Done when:** a fake inference client can drive a real tool loop against a temporary Git repository and complete one task.

---

## 4. Scheduler and orchestrator integration

Replace the in-memory scheduler usage with a persisted orchestrator.

### Scheduling

- materialize plan tasks when execution starts
- dispatch only dependency-ready tasks
- match task role to an available agent
- enforce max concurrency
- enforce file-scope conflict locks
- keep the planner out of task execution
- persist assignments before starting work

### Retry policy

- transient inference errors: retry with backoff
- validation/tool-policy errors: no blind retry
- task failure: bounded retries, then `waiting_for_user`
- dependent tasks become blocked after upstream failure
- reviewer-requested changes: bounded remediation loop

### Stop and resume

- stop dispatching new tasks
- signal running agents
- persist interrupted attempts
- preserve worktrees
- on resume, reconcile running tasks and either continue or retry from a known commit
- start recovery scan on server boot

### Run completion

- all tasks succeeded
- tests passed
- reviewer signed off
- final report generated
- run enters `waiting_for_user`
- user explicitly completes the run

**Done when:** a run can be stopped mid-task, the server restarted, and execution resumed without duplicate commits.

---

## 5. Reviewer, tester, and evidence gates

- Tester tasks capture actual command output.
- Reviewer tasks inspect diffs, tests, and acceptance criteria.
- Reviewer returns structured pass/fail plus required changes.
- Failed review creates a bounded remediation task or pauses for the user.
- A run cannot complete without reviewer evidence.
- Acceptance criteria must map to objective evidence.
- Add validation that a plan includes reviewer coverage.

**Done when:** an intentionally failing test prevents task completion and triggers a visible remediation path.

---

## 6. Planner hardening

- Decide and implement whether blocking questions transition the run to `awaiting_answers`.
- Prevent plan drafting while a blocking question is unanswered, or make the override explicit.
- Add plan-version history and diff review.
- Require re-approval after meaningful plan changes.
- Add token-based context budgeting instead of character caps.
- Summarize old chat when context is large.
- Show degraded-mode status when native structured output is unavailable.
- Add progress/cancel handling for long plan synthesis.
- Keep the JSON plan-import bridge.

**Done when:** planner conversations, plan revisions, and fallback mode are visible and deterministic.

---

## 7. API and UI

### API

Add endpoints for:

- tasks and task attempts
- agent sessions and logs
- worktrees and branches
- diffs and evidence
- usage and budgets
- pending confirmations
- inference health
- run completion
- SSE or WebSocket event stream

### UI

- Project repository path and base branch
- Execution start/stop/resume controls
- Live task board
- Agent status and current task
- Task logs and tool calls
- Test/diff/evidence viewer
- Token usage and budget
- Waiting-for-user panel with required action
- Plan history and diff
- Inference/degraded-mode status
- Final run report and merge instructions
- Confirmation dialogs for destructive actions

**Done when:** the user can follow an entire run without reading server logs.

---

## 8. Reliability and safety

- Database backups and restore procedure
- Graceful shutdown
- Startup reconciliation
- Inference outage backoff
- Timeout and output-limit handling
- Secret redaction in logs and events
- Tool path confinement
- Destructive-command detection
- Explicit confirmation for push/merge/delete
- Usage budgets and pause thresholds
- Worktree retention policy
- No automatic external Git writes

**Done when:** crash, outage, duplicate request, and destructive-command tests pass.

---

## 9. Testing and verification

Add:

- migration tests
- worktree manager tests
- tool validation tests
- fake agent runtime tests
- scheduler integration tests
- file-scope conflict tests
- retry/backoff tests
- stop/resume/crash-recovery tests
- idempotency tests
- reviewer failure/remediation tests
- API integration tests
- UI execution tests
- live TensorFold single-task smoke test
- full end-to-end test with a temporary Git repository
- eight-session concurrency test
- secret-leak and path-escape tests

Final acceptance test:

1. Create a project with a temp repo.
2. Generate and approve a plan.
3. Run two workers, a tester, and a reviewer.
4. Stop during execution.
5. Restart the server.
6. Resume and complete.
7. Verify branches, commits, tests, evidence, and no duplicates.
8. Merge the final branch manually.

---

## 10. Deployment and documentation

- Tailscale-only serving
- macOS `launchd` service
- data directory and backup layout
- upgrade/migration runbook
- recovery runbook
- architecture document
- security-model document
- known limitations:
  - native structured output unavailable
  - tool choice `auto` only
  - permissions are advisory
  - single-user, no authentication
  - no automatic push/merge

---

## Milestone order

1. **Repository and schema** — target repo, migrations, task/attempt/usage tables
2. **Worktree manager** — isolated branches and worktrees
3. **One-task agent runtime** — fake model first, then real TensorFold
4. **Persisted orchestrator** — dispatch, retries, file-scope locks
5. **Stop/resume/recovery** — crash-safe execution
6. **Reviewer/tester gates** — evidence and completion
7. **Execution UI and streaming** — task board, logs, diffs, usage
8. **Hardening and live E2E** — security, outages, final acceptance
9. **Deployment/docs** — Tailscale, launchd, runbooks

Critical path: **target repo + schema → worktree manager → agent tool loop → orchestrator → recovery → review gates → UI**.

---

## Immediate next tasks

1. Add `repoPath` and `baseBranch` to projects and run snapshots.
2. Add schema migrations and execution tables.
3. Materialize approved plan tasks into `tasks`.
4. Implement the worktree/branch manager.
5. Implement tool execution with path and command guardrails.
6. Implement a fake agent session that completes one task.
7. Run one real TensorFold task against a temp repository.
8. Build the persisted orchestrator loop.
9. Add stop/resume and startup reconciliation.
10. Add the execution task board and logs UI.

---

## Decisions needed before implementation

1. **Target repo:** local path only, or clone/pull from a remote URL?
2. **Integration strategy:** patch-apply task diffs onto a run branch, or merge task branches internally?
3. **Merge confirmation:** are internal run-branch integrations allowed automatically, with only final `main` merges requiring confirmation?
4. **Worktree granularity:** per task or per agent? Recommended: per task, with a run integration branch.
5. **Review remediation:** automatic remediation tasks, or always pause for the user after a failed review?
6. **Completion:** should the user explicitly mark the run complete after reviewing the final branch?
7. **Planner questions:** should blocking questions set `awaiting_answers`, or remain chat-only?
8. **Budgets:** per-run and per-task token/time limits.
9. **Worktree retention:** keep failed worktrees indefinitely, or require confirmation before cleanup?

The first blocker is decision 1: without a configured target repository, execution cannot start.
