# Spec Lathe v1 Project Plan

This is the working roadmap from the current planner-ready foundation to a complete, durable execution platform.

## Confirmed product decisions

- Target repositories are existing GitHub remotes. Spec Lathe does not create GitHub repositories.
- The shared macOS VM runs locally on the Mac Studio. Tart is the VM provider.
- Spec Lathe programmatically starts and stops the Tart VM. Users do not start it manually.
- Agents get a clone in the VM, not a host-local working copy.
- Project repository access is explicitly granted as read-only or read-write.
- Spec Lathe may push and merge automatically. Automatic pushes and merges are performed by the deterministic orchestrator, not by individual task agents.
- The PRD may require a separate integration branch off the base branch so the result can be reviewed before merging. The planner records that choice in the plan artifact, and the user approves it with the design.
- Force-pushes and automatic branch deletion remain prohibited.
- The user remains the final authority on run completion.

## Current state

### Working

- Project intake from Markdown PRDs
- Markdown agent templates with a locked, mandatory planner
- Roster construction with an eight-agent ceiling
- SQLite persistence for projects, runs, agents, plans, planner messages, and events
- Forward-only schema migrations with a `schema_migrations` ledger
- Durable execution tables for tasks, attempts, sessions, usage, evidence, VM instances, workspaces, worktrees, credentials, Git operations, and confirmations
- Approved plan tasks materialized into `tasks` at execution start with plan-version guards and idempotent stop/resume
- Worktree/branch manager with a run integration worktree and isolated per-task worktrees from the integration head at creation, including adoption after interrupted creates and monotonic ready status
- Execution start creates the integration worktree before flipping the run to `executing`, leaving the run approved on failure
- One-task agent runtime with a fake inference client, real tool loop, worktree confinement, command guardrails, acceptance evidence, bounded text-only nudges, atomic task/agent claims, and persisted attempts/sessions/usage
- Agent stop handling at turn boundaries records stopped attempts/sessions, returns tasks to queued without consuming failed-attempt retry budget, and avoids dispatch-failure events
- Persisted execution scheduler with dependency dispatch, eight-agent concurrency, conservative file-scope conflict checks (unscoped tasks serialize against any running task), role availability, bounded retries, compare-and-set run status transitions, and `waiting_for_user` completion/pause states
- Deterministic task-branch integration with per-run serialized `--no-ff` merges into the integration worktree, clean-worktree enforcement, idempotent re-merge, evidence/events, bounded retries for transient merge failures, and conflict/dirty-worktree abort/block handling; dependents wait while an upstream task is still integrating
- Role-aware tester/reviewer completion contracts and a run completion gate: plan validation requires at least one reviewer task before approval, tester tasks require passing recorded test evidence, reviewer tasks require a structured pass/fail verdict, and `run.completion_blocked` pauses on missing or failed evidence
- Live TensorFold/Tart validation with `DeepSeek-V4.1-Flash-1214`: planner repository inspection and plan synthesis, then worker/tester/reviewer execution through persisted dispatch, evidence, reviewer pass, integration merge, completion gate, and usage accounting; inference tool names use underscore form because TensorFold rejects dotted function names
- Startup reconciliation that resets interrupted tasks/attempts/sessions/agents and returns interrupted runs to `approved` without auto-resuming paid inference
- Project repository metadata (`repoUrl`, `baseBranch`, `repoAccess`, `credentialRef`) with GitHub remote validation and per-run snapshots
- SSH deploy-key generation inside the VM with `repo_credentials` metadata, public-key display, and `git ls-remote` access/branch verification
- Repository URL, base branch, and access-level editing after project creation, with credential re-verification
- Run workspace provisioning with target-repository cloning, base-commit capture, idempotent reuse, and preserved failures
- Read-only planner repository inspection with branch, status, log, diff stat, bounded file list, tests, manifests, and README in planner context
- Integration policy (`auto-merge` or `review`) in the plan artifact and plan-review UI
- Tart VM lifecycle adapter with typed config, programmatic start/stop, IP wait, SSH health checks, `vm_instances` persistence, and startup reconciliation
- Fake-runner VM tests plus a Mac Studio `vm:smoke` CLI
- Plan validation, traceability, dependency checks, and approval gate
- Stop/resume lifecycle
- Execution start/stop/resume controls in the operator UI
- Deterministic scheduler domain model plus the persisted execution scheduler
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

- `startExecution()` creates the integration worktree, materializes tasks, and starts persisted dispatch when a VM is configured. Stop handling is cooperative and checked between agent turns, not during an in-flight inference or VM command, which can remain active until the request times out (up to the configured 300s inference timeout).
- The scheduler is connected to persisted tasks/agents and the runtime; live TensorFold execution is validated for one small plan, but real-model edge cases, larger plans, and UI observability remain.
- Repository metadata, deploy-key provisioning, access verification, run-workspace cloning, bounded planner repository inspection, the worktree manager, the agent runtime, persisted dispatch, task-branch integration, and reviewer/tester completion gates exist; tool-driven inspection, automatic remediation, and base-branch merge/push integration remain.
- The Tart VM lifecycle, SSH path, repository credential flow, and run-workspace clone have been smoke-tested on the Mac Studio; startup reconciliation is unit-tested, but no live crash/restart test has been run.
- Tool guardrails are advisory and cover only the implemented tool set; shell and test commands are not a security boundary.
- Planner inspection remains bounded/read-only; there is no tool-driven planner inspection loop yet.
- There is no push/merge integration path.
- Failed review or missing tester/reviewer evidence pauses the run at `waiting_for_user` with `run.completion_blocked`; automatic remediation tasks are not implemented yet.
- The UI exposes execution start/stop/resume but has no task board, evidence, usage, or log views.
- Native structured output remains unsupported by the served model; the prompt fallback is the normal path.

---

## v1 definition of done

Spec Lathe v1 is complete when the user can:

1. Create a project from a PRD, an existing GitHub repository, and a local Tart VM.
2. Chat with the planner and approve a validated design.
3. Start execution with up to eight agents, including the locked planner.
4. Run task DAGs in parallel with separate worktrees and branches.
5. Survive crashes, inference outages, and restarts without duplicate side effects.
6. Stop and resume execution safely.
7. Inspect task status, logs, diffs, tests, and token usage.
8. Require tester/reviewer evidence before completion.
9. Push and merge the approved integration result automatically, or stop at a review branch when the PRD requires review before merging.
10. Complete a run only after explicit user acceptance.

Force-pushes and automatic branch deletion are prohibited. Git writes follow the approved integration policy.

---

## 1. Target repository and durable execution schema

### VM lifecycle

Spec Lathe owns the local Tart VM lifecycle:

- start the VM before the first VM command for a run
- wait for SSH and a basic tool/health check before provisioning a workspace
- stop the VM only after execution is quiescent and no VM command is in flight
- stop on server shutdown, explicit user action, or a configured idle policy
- preserve the VM disk, run workspaces, and worktrees across stops
- reconcile database state against `tart list` and the VM IP on server boot
- never delete the VM or workspaces automatically
- record start, stop, health, and reconciliation outcomes in the event log

Add a `vm_instances` table for provider, VM name, status, IP address, last start/stop times, and error.

Configuration must include the Tart VM name, SSH user, SSH key, and VM workspace root. The host server must not depend on a manually started VM.

### Project repository

Add to each project:

- `repoUrl` — GitHub remote URL
- `baseBranch` — branch to start from, default `main`
- `repoAccess` — `read` or `write`
- `credentialRef` — reference to a credential held in the VM, never the secret itself
- Snapshot all four values into the run configuration

Validate on project/run creation:

- URL is an allowed GitHub remote URL
- base branch exists
- the configured credential can read the repository
- if `repoAccess` is `write`, the credential can push to the repository
- no unsupported submodule/worktree state after cloning

The working copy is provisioned inside the local Tart VM. The host stores the remote URL and a derived VM workspace path; it does not clone the repository itself.

### Repository credentials

- Public read-only repositories need no credential.
- Private repositories and all write access require a credential stored in the VM.
- Recommended v1 credential: one SSH deploy key per project, generated in the VM, with read-only or write access granted by the user in GitHub.
- The UI must show the public key and instructions for adding it to the repository.
- Never store private keys or tokens in SQLite, logs, events, or the repository.
- A fine-grained token or GitHub App may replace deploy keys later if PR automation is needed.
- Write access is a capability, not permission to bypass the approved integration policy.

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
- `vm_instances`
  - provider, VM name, status, IP address
  - last start/stop times, health state, error
- `run_workspaces`
  - run ID, VM workspace path, repository URL, base branch
  - base commit, clone status, timestamps
- `run_worktrees`
  - worktree path, branch, base commit, status
- `repo_credentials`
  - project ID, credential kind, access level
  - VM key path or reference, public key, status
  - never the private key or token
- `git_operations`
  - run ID, task ID, operation kind (`push` or `merge`)
  - source and target branches, commit SHAs
  - idempotency key, status, error, timestamps
- `confirmations`
  - pending user approval for destructive actions

### Concurrency and correctness

- Add a database-level constraint preventing two active runs.
- Use atomic compare-and-set transitions for start, approve, execute, stop, and complete.
- Add idempotency keys for execution actions, pushes, and merges.
- Ensure every side effect is recorded before or immediately after it occurs.
- Reconcile interrupted pushes and merges against local and remote commit state before retrying.

**Done when:** an approved plan produces persisted task rows and a restart can reconstruct the complete run state.

---

## 2. Worktree and branch manager

Recommended model:

- One **run integration branch** and integration worktree, created from the snapshotted base commit.
- One **task worktree/branch** per task, based on the current integration commit.
- Agent worktrees are isolated from each other.
- Successful task diffs are applied to the integration worktree by the deterministic orchestrator.
- The final integration branch is then pushed and merged according to the approved integration policy.

Integration policies:

- `auto-merge` — after all tasks succeed, tests pass, and the reviewer signs off, merge the run branch into the base branch and push. This is the default when the PRD does not require review.
- `review` — push the run branch and stop for user review. Merging into the base branch requires user action or explicit confirmation.
- The planner records the policy in the plan artifact from the PRD. The user approves it with the design.
- Force-push and branch deletion are always prohibited.
- If the base branch is protected, the push or merge fails visibly and the run pauses for the user. Spec Lathe must not attempt to bypass branch protection.

Required operations:

- create/remove worktrees
- create branches
- capture base/head commits
- capture `git status`, `git diff`, and `git log`
- commit task changes
- merge task branches into the run branch
- push the run branch
- merge and push the base branch when the approved policy allows it
- prevent rebase, reset-hard, force-push, and branch deletion
- preserve worktrees after failure for inspection
- clean up only after explicit confirmation

Also:

- enforce file-scope conflicts in scheduling
- detect overlapping task scopes and avoid running them concurrently
- handle merge/patch conflicts by failing the task or creating remediation work
- record push and merge intents and results so retries do not duplicate side effects
- reconcile an interrupted push or merge on restart by checking remote and local commit state

**Done when:** two agents can work on separate branches in separate worktrees without interfering, and the approved integration policy is executed without duplicate commits or merges.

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
- `git.log`
- `git.commit`
- `task.complete`
- `task.request_help`

Orchestrator-only integration actions:

- merge a successful task branch into the run integration branch
- push the run integration branch
- merge and push the base branch when the approved policy allows it

Individual task agents do not push or merge. Keeping integration in the deterministic orchestrator prevents concurrent merges, duplicate pushes, and retry side effects.

Always prohibited:

- force-push
- branch deletion
- rebase or reset-hard of shared branches

Require explicit confirmation:

- destructive shell commands
- deleting files outside the task worktree
- any Git write that falls outside the approved integration policy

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
- pause for user confirmation on risky actions outside the approved integration policy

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
- integration policy executed:
  - `auto-merge`: merge the run branch into the base branch, push, and record the merge commit
  - `review`: push the run branch, provide the comparison reference, and stop for user review
- run enters `waiting_for_user` with the integration result
- user explicitly completes the run

**Done when:** a run can be stopped mid-task, the server restarted, and execution resumed without duplicate commits or duplicate external Git writes.

---

## 5. Reviewer, tester, and evidence gates

- Tester tasks capture actual command output.
- Reviewer tasks inspect diffs, tests, and acceptance criteria.
- Reviewer returns structured pass/fail plus required changes.
- Failed review creates a bounded remediation task or pauses for the user.
- A run cannot complete without reviewer evidence.
- Auto-merge cannot proceed without reviewer sign-off.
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
- Parse and record the PRD's requested integration policy.
- Show the integration policy prominently during plan review.
- Keep the JSON plan-import bridge.

**Done when:** planner conversations, plan revisions, integration policy, and fallback mode are visible and deterministic.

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

- Project repository URL, base branch, access level, and credential status
- Execution start/stop/resume controls
- Live task board
- Agent status and current task
- Task logs and tool calls
- Test/diff/evidence viewer
- Token usage and budget
- Waiting-for-user panel with required action
- Plan history and diff
- Integration policy and review branch
- Inference/degraded-mode status
- Final run report and integration result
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
- Policy-gated push and merge with idempotency records
- Interrupted push/merge reconciliation against local and remote commit state
- Clear failure and pause behavior when branch protection rejects a push or merge
- Explicit confirmation for destructive actions outside the approved policy
- Usage budgets and pause thresholds
- Worktree retention policy
- No force-push, no automatic branch deletion

**Done when:** crash, outage, duplicate request, duplicate push/merge, and destructive-command tests pass.

---

## 9. Testing and verification

In place:

- Vitest server tests through `app.inject()` with in-memory SQLite and fake inference clients
- Vitest component tests with Testing Library and jsdom
- Playwright browser E2E tests with a built UI, fake TensorFold server, and in-memory database
- `npm run test:all` runs typecheck, unit/component tests, build, E2E, and formatting locally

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
- full end-to-end test with a temporary GitHub-backed remote and a local VM workspace
- eight-session concurrency test
- secret-leak and path-escape tests
- read-only and read-write credential tests
- auto-merge and review-branch integration tests
- duplicate push/merge retry tests
- protected-branch rejection tests

Final acceptance test:

1. Create a project from a temporary GitHub repository and grant write access.
2. Generate and approve a plan with `auto-merge`.
3. Run two workers, a tester, and a reviewer.
4. Stop during execution.
5. Restart the server.
6. Resume and complete.
7. Verify branches, commits, tests, evidence, and no duplicate pushes or merges.
8. Repeat with a plan that selects `review`: verify the run stops at the review branch and does not merge until the user acts.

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
  - permissions are advisory, not an inter-agent security boundary
  - single-user, no authentication
  - GitHub credentials in the shared VM are readable by agents running there
  - SSH deploy keys do not provide GitHub pull-request automation
  - branch protection can reject an automatic push or merge; Spec Lathe pauses instead of bypassing it

---

## Milestone order

1. **VM environment and repository access** — Tart executor, credentials, clone, run workspace
2. **Repository and schema** — migrations, task/attempt/usage tables, integration policy
3. **Worktree manager** — isolated branches and worktrees, policy-gated push/merge
4. **One-task agent runtime** — fake model first, then real TensorFold
5. **Persisted orchestrator** — dispatch, retries, file-scope locks
6. **Stop/resume/recovery** — crash-safe execution and Git side-effect reconciliation
7. **Reviewer/tester gates** — evidence and completion
8. **Execution UI and streaming** — task board, logs, diffs, usage
9. **Hardening and live E2E** — security, outages, final acceptance
10. **Deployment/docs** — Tailscale, launchd, runbooks

Critical path: **VM environment + repo access → schema → worktree manager → agent tool loop → orchestrator → recovery → review gates → UI**.

---

## Immediate next tasks

Completed in the current foundation pass:

- Project repository metadata (`repoUrl`, `baseBranch`, `repoAccess`, `credentialRef`) and per-run snapshots.
- Forward schema migrations, execution tables, and the integration policy in the plan artifact.
- Tart VM config, lifecycle adapter, SSH executor, `vm_instances` persistence, startup reconciliation, fake-runner tests, and the Mac Studio smoke CLI.
- Repository deploy-key generation, `repo_credentials` metadata, public-key UI, and `git ls-remote` access/branch verification.
- Repository URL, base branch, and access-level editing with credential re-verification.
- Run workspace provisioning with target-repository cloning and base-commit capture.
- Bounded read-only planner repository inspection.
- Live Tart/SSH, repository credential, and workspace-clone tests on the Mac Studio.
- Approved plan task materialization, exposed in the run detail API with restart and stop/resume coverage.
- Worktree/branch manager with integration and per-task worktrees, real-git coverage, idempotent reuse, and failure preservation.
- Integration worktree creation wired into execution start with an approved-on-failure guarantee.
- One-task fake-model agent runtime with real tools, worktree confinement, command guardrails, evidence, attempts, sessions, and usage accounting.
- Persisted scheduler dispatch with dependency order, concurrency, file-scope exclusion, retries, and pause/completion states.
- Startup reconciliation for interrupted tasks, attempts, sessions, and agents.
- Deterministic task-branch integration with serialized merges, idempotent re-merge, real-git tests, and conflict abort/block handling.
- Role-aware tester/reviewer completion contracts and a run completion gate with persisted evidence and `run.completion_blocked` pauses.
- Live TensorFold/Tart smoke with planner inspection, plan synthesis, worker/tester/reviewer dispatch, evidence, review gate, integration, and usage; fixed inference tool names to underscore form for TensorFold compatibility.

Next:

1. Add tool-driven planner file inspection beyond the bounded snapshot.
2. Add bounded automatic remediation tasks or a user-driven review remediation path.
3. Add policy-gated push and merge integration plus Git side-effect recovery.
4. Add the execution task board, integration status, evidence, usage, and logs UI.
5. Run a live crash/restart recovery test on the Mac Studio.
6. Harden stop semantics for in-flight inference and VM commands.

---

## Decisions needed before implementation

1. **Integration strategy:** merge task branches into the run integration branch internally. Recommended: yes, with deterministic orchestrator-owned merges.
2. **Worktree granularity:** per task or per agent? Recommended: per task, with a run integration branch.
3. **Review remediation:** automatic remediation tasks, or always pause for the user after a failed review?
4. **Completion:** should the user explicitly mark the run complete after auto-merge or after reviewing the run branch? Recommended: yes.
5. **Planner questions:** should blocking questions set `awaiting_answers`, or remain chat-only?
6. **Budgets:** per-run and per-task token/time limits.
7. **Worktree retention:** keep failed worktrees indefinitely, or require confirmation before cleanup?
8. **GitHub PR automation:** deploy keys cover clone/push/merge but not pull requests. Add a fine-grained token or GitHub App later if Spec Lathe should create and manage PRs.
9. **VM stop policy:** stop after each run, after an idle timeout, or only on server shutdown? Recommended: stop after execution is quiescent, using a configurable idle timeout; never stop while a VM command is in flight.

The VM lifecycle is decided: Spec Lathe programmatically starts and stops Tart. The remaining VM contract is the VM name/image, SSH user and key, workspace root, and idle stop policy.
