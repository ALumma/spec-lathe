# Spec Lathe v1 Project Plan

This is the working roadmap from the current planner-ready foundation to a complete, durable execution platform.

## Confirmed product decisions

- Target repositories are existing GitHub remotes. Spec Lathe does not create GitHub repositories.
- The shared macOS VM runs locally on the Mac Studio. Tart is the VM provider.
- Spec Lathe programmatically starts and stops the Tart VM. Users do not start it manually.
- Agents get a clone in the VM, not a host-local working copy.
- Project repository access is explicitly granted as read-only or read-write.
- Spec Lathe may push and merge automatically. Automatic pushes, merges, and PR creation/handling are performed by the deterministic orchestrator, not by individual task agents.
- The PRD may require a separate integration branch off the base branch so the result can be reviewed before merging. The planner records that choice in the plan artifact, and the user approves it with the design.
- Work is organized per task: one run integration branch/worktree plus one ephemeral topic branch/worktree per task. Agent identity and conversation context persist independently of worktrees.
- Force-pushes, remote branch deletion, and automatic deletion of integration/base branches are prohibited. Successful task merges clean up the task worktree and local task branch immediately after merge and evidence capture; failed/blocked task worktrees are preserved.
- Reviewer remediation is bounded to four rounds. After the fourth failed review the planner either stops for human consultation or proceeds without auto-merge; it cannot override a failed review for auto-merge.
- Blocking planner questions are minimized, batched, and represented by `awaiting_answers`; plan approval is blocked until they are resolved or explicitly overridden.
- v1 has no per-run or per-task token or time budgets; usage is recorded for observability, with template `maxTurns` and provider request timeouts retained as safety bounds.
- PR automation uses a fine-grained GitHub token held in the VM and referenced by credential ID; GitHub App support can replace it later. Deploy keys remain for read-only/public repository access.
- v1 does not take automatic VM snapshots; the VM disk, workspaces, and worktrees persist across stops/restarts, and a manual `tart clone` snapshot/restore procedure must be documented.
- Spec Lathe stops the VM on server shutdown, explicit stop, or after a configurable idle timeout when execution is quiescent; it never stops the VM while a VM command is in flight.
- Live UI updates use Server-Sent Events (SSE) for server-to-browser events and REST for commands.
- The user remains the final authority on run completion.
- Inference is configured by deployment role, not per agent: the planner role uses `DeepSeek-V4.1-Flash-1214` (on the existing TensorFold endpoint initially), while workers, testers, reviewers, and context compaction use a smaller task-agent role model, `Qwen4-35B-A3B`, with inferd as the preferred worker serving engine. The split is activated through role environment variables and must be validated on the Mac Studio for memory co-residency, throughput, tool-call behavior, and task quality before the live acceptance pass.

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
- Persisted execution scheduler with dependency dispatch, eight-agent concurrency, conservative file-scope conflict checks (unscoped tasks serialize against any running task), role availability, bounded retries, compare-and-set run status transitions, `waiting_for_user` completion/pause states, in-flight task/agent-slot reservations across async hydration, identity-safe cleanup, and execution-generation tokens preventing stale hydration claims after stop/resume
- Deterministic task-branch integration with per-run serialized `--no-ff` merges into the integration worktree, clean-worktree enforcement, idempotent re-merge, evidence/events, bounded retries for transient merge failures, and conflict/dirty-worktree abort/block handling; dependents wait while an upstream task is still integrating
- Role-aware tester/reviewer completion contracts and a run completion gate: plan validation requires at least one reviewer task before approval, tester tasks require passing recorded test evidence, reviewer tasks require a structured pass/fail verdict, and `run.completion_blocked` pauses on missing or failed evidence
- Bounded reviewer remediation: failed reviews create persisted remediation and re-review tasks with their own task worktrees branched from the current integration branch head, carrying required changes/findings forward; remediation is capped at four cycles after initial review, passing re-reviews supersede earlier failed reviews, and exhaustion escalates to `waiting_for_user` for human consultation with `run.remediation.exhausted` / `run.completion_blocked` events and `autoMergeAllowed: false`
- Explicit post-exhaustion choice: a human can record a durable decision to proceed without auto-merge (`POST /api/runs/:id/remediation/proceed-without-auto-merge`, optional reason, idempotent); the decision, row-status-conditional `waiting_for_user` → `approved` transition (a concurrent stop stays stopped), and `run.remediation.proceeded_without_auto_merge` audit event recording the actual statuses are committed atomically. It clears the consultation block, exposes the effective integration policy (`review`, `autoMergeAllowed: false`) on `RunDetail` and in plan review regardless of the approved plan policy, keeps failed reviews/outstanding issues on record, uses a dedicated latest-exhaustion query instead of the paginated event feed, and lets starting execution complete without remediation re-entry or escalation; finalization pushes the review branch and PR without auto-merging
- Fine-grained GitHub PAT credentials: `PUT /api/projects/:id/repository/credential/pat` stores a PAT inside the VM over SSH stdin with chmod-600 token file and VM-local askpass/GitHub API helper scripts; SQLite persists only the credential reference/path and non-secret metadata (`pullRequestAccess`). `POST /api/projects/:id/repository/credential/pat/verify` verifies `git ls-remote` access, repository Contents permissions, and Pull requests API access; the UI accepts PAT tokens without retaining them and shows verification/PR-permission status. Deploy keys remain supported for Git-only access
- Orchestrator-owned Git/PR finalization: after all tasks, tests, and reviewer evidence pass (or after an explicit post-exhaustion decision), the deterministic finalizer pushes the run integration branch with a PAT via `GIT_ASKPASS`, creates or adopts/updates the GitHub PR idempotently, fetches PR checks/reviews/comments, and merges under the effective `auto-merge` policy or leaves the PR open for `review`. Every side effect uses persisted idempotency-keyed `git_operations`; interrupted/failed push, PR, and merge operations reconcile against remote commit/PR state before retrying without duplicate pushes, PRs, or merges. Branch-protection/PR-rule rejections pause with a visible error and are never bypassed. PR status/feedback and Git operations are exposed on `RunDetail` and in the run UI
- PR feedback remediation: the finalizer converts failing PR checks, `CHANGES_REQUESTED` reviews, and actionable comments into structured `pr_remediation` tasks with check/review/comment details and acceptance criteria; PR feedback retrieval failures block integration instead of being treated as empty feedback, generated task IDs avoid collisions with planner-authored IDs, and approving reviews, pending/neutral checks, and already-processed feedback keys are excluded to avoid loops. Remediation is bounded to four rounds, missing writable roles or exhaustion pause visibly, `run.pr_feedback.remediation_started`/`remediation_exhausted` and `run.integration.remediating` events expose state, the scheduler continues execution for queued remediation tasks before re-pushing/updating the PR and fetching feedback again, and retry finalization restarts execution with a new generation when remediation tasks are created
- Immediate task cleanup and recovery: after each successful task merge and evidence capture, the task worktree is removed and its local task branch is safely deleted (`git worktree remove`, `git branch -d` after verifying integration ancestry); dirty/unmerged worktrees are preserved and cleanup failures are recorded. Worktree rows retain a `removed` audit state, repeated integration after cleanup is idempotent, and both scheduler resume and finalization re-run idempotent integration for succeeded tasks with ready unintegrated worktrees before dispatching dependents/cleaning up, leaving failed recovery integrations retryable
- Execution observability persistence and live updates: migration 8 adds `inference_requests`, `conversation_messages`, `tool_calls`, `run_checkpoints`, and `run_artifacts`. Task and planner inference calls persist full redacted request/response histories, model/finish-reason/token usage/duration, conversation messages, tool calls/results (including terminal command stdout/stderr and exit codes), per-tool-call checkpoints, and completion artifacts; events, task evidence, and observability records are recursively secret-redacted. REST endpoints expose aggregate history, agent-filtered histories, inference requests, messages, tool calls, terminal output, checkpoints, artifacts, and usage. `GET /api/runs/:id/events/stream` provides SSE with `after`/`Last-Event-ID` replay, live event fan-out, heartbeats, and disconnect cleanup. The run UI adds a task board plus a selected-agent observability panel (inference, conversation, tool calls, terminal, checkpoints, artifacts, usage) that refreshes from the SSE stream
- Final run report and explicit completion acceptance: `GET /api/runs/:id/report` deterministically reconstructs implementation results, task attempts/evidence/recorded diffs, automated tests, reviewer verdicts, outstanding issues, usage totals, and PR/integration state. `POST /api/runs/:id/complete` performs a guarded, idempotent, atomic `waiting_for_user` → `completed` transition that records the acceptance note and `run.completed` event, rejecting completion before acceptance readiness or while integration is blocked. The run UI renders task attempts/evidence/diff viewers, full PR checks/reviews/comments, and an acceptance panel with visible blockers; task-board and report views refresh from persisted data and the SSE stream
- Recovery and cleanup controls: durable two-step confirmations for preserved failed/blocked task worktrees (`POST /api/runs/:id/worktrees/:worktreeId/cleanup-confirmations`, confirm/cancel endpoints) backed by `confirmations`, explicit destructive cleanup that removes the worktree and local task branch while never touching remote refs/integration/base branches, cleanup evidence/events, and UI confirmation controls; `POST /api/runs/:id/integration/retry` explicitly reruns idempotent orchestrator finalization for a blocked integration, updates visible errors, records retry events, and remains blocked on repeat failure
- Agent template editing: `POST /api/templates` and `PUT /api/templates/:key` validate and atomically write configurable Markdown templates under `agents/`; the planner and any locked template are inspect-only, edits serialize with the shared configuration lock and run lifecycle, and duplicate keys, planner-role writes, invalid inputs, and missing templates fail with structured errors; the UI provides create/edit forms and locked-template inspection
- Configuration versioning and stop/edit/resume migration: migration 9 adds `run_config_versions` and `runs.config_version`; runs snapshot effective configuration at creation, stage roster edits via `PUT /api/runs/:id/configuration` while draft/stopped, block template edits while an active run exists, and apply current templates plus staged counts as a new version on start/resume only after workspace provisioning succeeds. Existing agent identities/histories are preserved for unchanged template slots, new slots get new identities, removed slots are retired, approved plans are revalidated against the active roster after migration and before execution (returning incompatible approvals to `plan_review`), and `run.configuration.staged` / `run.configuration.versioned` / `run.plan.revalidation_failed` / `run.resumed` audit events record the transition; the UI renders version history for every run status, pending template/count changes, a roster editor for draft/stopped runs, and a read-only frozen summary otherwise
- Agent-to-agent messaging and editable communication topology: migration 12 adds `agent_messages` with redacted content, sender/recipient/task/attempt context, timestamps, and delivery state. Directed edges use stable roster slots (`templateKey:ordinal`), are validated against the configured roster, staged only while draft/stopped alongside roster counts, canonicalized into versioned run configuration snapshots, and frozen while active. The `agent_message` tool (enabled only when present in the template) is enforced against the applied topology in both the task runtime and planner; self/unknown/forbidden recipients are rejected without recording a message, accepted calls persist messages, emit `agent.message.sent`/`agent.message.delivered` events, and queue context injected into the recipient agent's next turn or planner chat/plan context and marked delivered only after the containing inference request succeeds. Run detail, `GET /api/runs/:id/agent-messages`, execution history, and observability expose messages; the graph distinguishes configured vs active edges with live counts via SSE, selecting an edge shows its transcript, and the configuration UI provides a topology editor that becomes read-only while frozen
- VM, environment, and secret configuration: migration 10 adds `environment_variables` and `environment_secrets`, and migration 11 adds `runs.execution_generation` for stale hydration/launch protection. `GET /api/environment` exposes host-configured VM connection details, VM state, non-secret environment variables, and secret metadata; `POST /api/vm/start|stop|health` control and inspect the Tart VM (stop is blocked during active runs). Variables and secret metadata/edits are frozen while a run is active. Secrets require at least 8 characters and no trailing newline; values are written over stdin to unique `mktemp` temp files and moved into VM-local `chmod 600` files, SQLite stores only names/paths, and values are never returned or displayed. Deletion removes the VM file directly under the configuration lock, treats missing files as deleted, and retains metadata on VM deletion failure without creating backup files. Environment/VM/template mutations share a process configuration lock with run start/resume, re-check active-run state after async VM work with rollback, and rehydrate persisted VM secret values for exact redaction before task execution; hydration failure is a run-level configuration error before attempt/session/worktree creation that pauses the run with the task queued and zero failed attempts. Agent `shell`/`tests_run` commands use the run's applied environment snapshot prelude with guarded secret reads that fail fast on missing/unreadable files; the task loop re-checks run status before dispatching tool calls after inference. Environment configuration (non-secret values/hashes and secret metadata paths/timestamps) is included in canonicalized run snapshots so redactable template text does not create spurious versions. The environment UI shows VM lifecycle/health, connection/workspace details, variables, and secrets
- Broader secret-redaction hardening: expanded token/private-key/URL-credential/authorization-header/cookie/assignment patterns, recursive sensitive object-key redaction with identifier-map/environment snapshot preservation for run configuration, in-process registered secret values with restart hydration, redaction across snapshots/events/plans/task attempts/Git operations/VM errors/API errors/agent tool outcomes, and redacted Fastify logger headers
- Live TensorFold/Tart validation with `DeepSeek-V4.1-Flash-1214`: planner repository inspection and plan synthesis, then worker/tester/reviewer execution through persisted dispatch, evidence, reviewer pass, integration merge, completion gate, and usage accounting; inference tool names use underscore form because TensorFold rejects dotted function names
- Startup reconciliation that resets interrupted tasks/attempts/sessions/agents and returns interrupted runs to `approved` without auto-resuming paid inference
- Project repository metadata (`repoUrl`, `baseBranch`, `repoAccess`, `credentialRef`) with GitHub remote validation and per-run snapshots
- SSH deploy-key generation inside the VM with `repo_credentials` metadata, public-key display, and `git ls-remote` access/branch verification
- Repository URL, base branch, and access-level editing after project creation, with credential re-verification
- Run workspace provisioning with target-repository cloning, base-commit capture, idempotent reuse, and preserved failures
- Read-only planner repository inspection with branch, status, log, diff stat, bounded file list, tests, manifests, and README in planner context
- Tool-driven planner repository inspection with read-only `repo_list`, `repo_read`, and `repo_search` tools in planner chat and plan synthesis, with workspace path confinement, `.git` exclusion, bounded line ranges/output, and planner turn limits; native structured-output plan attempts omit tools and tool-driven inspection runs on the prompt-fallback path
- Integration policy (`auto-merge` or `review`) in the plan artifact and plan-review UI
- Structured planner blocking questions and assumptions: plan synthesis records `blockingQuestions`/`assumptions`, moves runs to `awaiting_answers`, blocks approval/execution until every question is answered or explicitly overridden, persists per-version answers/overrides with events, feeds recorded answers into redrafts, and exposes answer/override controls plus question/assumption summaries in the UI
- Tart VM lifecycle adapter with typed config, programmatic start/stop, IP wait, SSH health checks, `vm_instances` persistence, startup reconciliation, quiescent idle-stop enforcement (default 15 minutes, `0` disables), in-flight command leases, graceful `SIGINT`/`SIGTERM` shutdown that closes SSE streams and waits for VM commands before stopping the VM, and documented manual `tart clone` snapshot/restore
- Fake-runner VM tests plus a Mac Studio `vm:smoke` CLI
- Plan validation, traceability, dependency checks, and approval gate
- Stop/resume lifecycle
- Execution start/stop/resume controls in the operator UI
- Deterministic scheduler domain model plus the persisted execution scheduler
- Role-based inference configuration:
  - separate planner and worker OpenAI-compatible clients
  - planner role uses `PLANNER_INFERENCE_*` with legacy `TENSORFOLD_*` aliases; worker role uses `WORKER_INFERENCE_*` and falls back to the planner endpoint/model when `WORKER_INFERENCE_BASE_URL` is unset
  - workers, testers, reviewers, and context summarization/compaction use the worker client; planner chat, plan synthesis, and planner tools use the planner client
  - distinct worker endpoints never inherit the planner API key and auto-discover their served model when unset
  - run configuration snapshots and versions record configured role model/endpoint/timeout/output budget without API keys, including changes applied on resume
  - benchmark CLI `--role planner|worker` and `npm run benchmark:worker`
- OpenAI-compatible TensorFold/inferd adapter:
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
- The scheduler is connected to persisted tasks/agents and the runtime; live TensorFold execution is validated for one small plan, but real-model edge cases and larger plans remain.
- Repository metadata, deploy-key provisioning, fine-grained PAT storage/verification, run-workspace cloning, bounded and tool-driven planner repository inspection, the worktree manager, the agent runtime, persisted dispatch, task-branch integration, reviewer/tester completion gates, bounded reviewer remediation, the explicit post-exhaustion choice, orchestrator-owned push/PR/merge finalization, and immediate merged-task worktree/local-branch cleanup exist. Base-branch integration is performed through the GitHub PR merge API (not by pushing directly from the local workspace); live GitHub-backed push/PR/merge validation remains.
- The Tart VM lifecycle, SSH path, deploy-key credential flow, and run-workspace clone have been smoke-tested on the Mac Studio; PAT/PR finalization and startup Git-operation recovery are covered by unit tests with fakes and real-git cleanup tests, but no live crash/restart or live GitHub-backed acceptance test has been run. Idle-stop, command leases, graceful shutdown, and manual `tart clone` snapshot/restore are implemented/documented and covered by unit tests.
- Tool guardrails are advisory and cover only the implemented tool set; shell and test commands are not a security boundary.
- Planner repository tools are read-only (`repo_list`, `repo_read`, `repo_search`); the planner has no shell or write access.
- Fine-grained PATs are stored only inside the VM (never SQLite, argv, logs, events, or repo) and deploy keys remain Git-only; deploy keys cannot create or manage PRs, so finalization with push/PR policy requires a verified project PAT.
- Failed reviews trigger up to four remediation and re-review cycles, then pause at `waiting_for_user` for human consultation; missing tester/reviewer evidence still pauses with `run.completion_blocked`. After exhaustion, an explicit human decision can proceed without auto-merge, which forces the review policy, permanently disables auto-merge for that run, and finalizes by pushing the review branch and opening/updating the PR without merging.
- Plan-version history and diff review are not implemented yet; answers and overrides are stored per plan version, so a redrafted plan requires fresh answers or a new override for its blocking questions.
- Successful task merges clean up the task worktree and local task branch immediately; failed/blocked/dirty worktrees are preserved, but there is not yet a UI/API flow for explicitly confirming cleanup of preserved worktrees.
- The UI exposes execution start/stop/resume, a task board, selected-agent conversation/tool/terminal/checkpoint/artifact history, context compactions and working notes, agent-to-agent messages, a live configured-vs-active agent graph with edge transcripts, usage totals, integration/PR results including PR feedback remediation status, full PR checks/comments/reviews, task attempts/evidence/diffs, the final run report with explicit completion acceptance, preserved-worktree cleanup confirmations, blocked-integration retry, and SSE-driven live refresh.
- Broader per-agent resource-access configuration beyond template tools/permissions and shared environment variables/secrets is not implemented. VM connection details remain host-local `.env` settings displayed read-only in the environment UI; VM lifecycle controls, environment variables/secrets, editable communication topology, and messaging are implemented.
- Tailscale-only serving, `launchd` deployment, backup/migration/recovery runbooks, and architecture/security docs are not implemented.
- The current served `DeepSeek-V4.1-Flash-1214` planner model has a live smoke test but not a fresh full benchmark; the recorded 6/7 benchmark result predates this validation. The planned `Qwen4-35B-A3B` worker endpoint on inferd also needs live role benchmarks, memory co-residency verification, and an A/B task-quality check.
- Native structured output remains unsupported by the current planner model; the prompt fallback is the normal path. Worker models served by inferd can support strict structured output and tool calls, but plan synthesis stays on the planner role.

---

## v1 definition of done

Spec Lathe v1 is complete when the user can:

1. Create a project from a PRD, an existing GitHub repository, and a local Tart VM.
2. Chat with the planner and approve a validated design.
3. Start execution with up to eight agents, including the locked planner.
4. Run task DAGs in parallel with separate per-task topic branches and worktrees, cleaning up local task branches/worktrees after successful merge.
5. Survive crashes, inference outages, and restarts without duplicate side effects.
6. Stop and resume execution safely.
7. Inspect task status, agent histories/messages, tool calls, logs, diffs, tests, token usage, errors, and PR status.
8. Require tester/reviewer evidence before completion, with at most four reviewer remediation rounds before human consultation.
9. Push and merge the approved integration result automatically, or push a review branch and open/update a PR when the PRD requires review before merging; PR creation and handling are orchestrator-owned.
10. Complete a run only after explicit user acceptance.

Force-pushes, remote branch deletion, and automatic deletion of integration/base branches are prohibited. Successful task merges clean up local task branches/worktrees immediately. Git writes follow the approved integration policy.

---

## 1. Target repository and durable execution schema

### VM lifecycle

Spec Lathe owns the local Tart VM lifecycle:

- start the VM before the first VM command for a run
- wait for SSH and a basic tool/health check before provisioning a workspace
- stop the VM only after execution is quiescent and no VM command is in flight
- stop on server shutdown, explicit user action, or after a configurable idle timeout (default 15 minutes; `0` disables idle stop)
- preserve the VM disk, run workspaces, and worktrees across stops
- reconcile database state against `tart list` and the VM IP on server boot
- never delete the VM or workspaces automatically
- do not take automatic VM snapshots in v1; document a manual `tart clone` snapshot/restore procedure and keep Git state as the primary recovery mechanism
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
- if PR automation is required by the policy, the credential can create/update/merge pull requests
- no unsupported submodule/worktree state after cloning

The working copy is provisioned inside the local Tart VM. The host stores the remote URL and a derived VM workspace path; it does not clone the repository itself.

### Repository credentials

- Public read-only repositories need no credential.
- Private repositories, all write access, and PR creation/handling require a credential stored in the VM.
- v1 credential: one fine-grained GitHub PAT per project stored in the VM and referenced by `credentialRef`; only the reference and non-secret metadata are stored in SQLite. Minimum permissions: Metadata read, Contents read/write, Pull requests read/write.
- SSH deploy keys may remain supported for Git-only read/write access, but cannot create or manage PRs; GitHub App support can replace PATs later.
- The UI must let the user configure the credential reference/token without persisting the secret in application storage, and show clear status for verified access and PR permissions.
- Never store private keys or tokens in SQLite, logs, events, or the repository.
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
  - project ID, credential kind (`pat` or `ssh_deploy_key`), access level
  - VM secret path or reference, public key/status metadata
  - never the private key or token
- `git_operations`
  - run ID, task ID, operation kind (`push`, `merge`, `pr_create`, `pr_update`, `pr_merge`)
  - source and target branches, commit SHAs, PR number/URL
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
- One **task topic branch/worktree** per task, created from the current integration commit and owned by whichever agent executes that task. There is no persistent per-agent worktree; agent identity and conversation context persist independently.
- Task worktrees are isolated from each other.
- Successful task diffs are applied to the integration worktree by the deterministic orchestrator.
- Immediately after a successful task merge and evidence capture, the orchestrator removes the task worktree and deletes the **local** task branch; the merge commit preserves the work and commit SHA in evidence.
- Failed or blocked task worktrees are preserved for inspection and cleanup requires explicit confirmation.
- The final integration branch is then pushed and merged according to the approved integration policy, with PR creation and handling owned by the deterministic orchestrator.

Integration policies:

- `auto-merge` — after all tasks succeed, tests pass, and the reviewer signs off, push the run branch, create/update a PR when required, merge the run branch into the base branch, and push. PR automation is orchestrator-owned using the project's fine-grained GitHub token.
- `review` — push the run branch, create/update a PR for human review, and stop for user action. Merging into the base branch requires user action or explicit confirmation.
- The planner records the policy in the plan artifact from the PRD. The user approves it with the design.
- Force-pushes, remote branch deletion, and deletion of the integration/base branches are always prohibited. Local task branch/worktree cleanup after successful merge is the only automatic deletion.
- If the base branch is protected or PR checks/rules reject the operation, the push/PR/merge fails visibly and the run pauses for the user. Spec Lathe must not attempt to bypass branch protection.
- Agents can request or report PR actions through structured tools/plan artifacts, but individual task agents do not push, merge, or create PRs directly.

Required operations:

- create/remove task worktrees and topic branches
- capture base/head commits
- capture `git status`, `git diff`, and `git log`
- commit task changes
- merge task branches into the run branch
- clean up merged task worktrees and delete local task branches after evidence capture
- push the run branch
- create, update, inspect checks/comments/reviews for, and merge PRs through the orchestrator
- merge and push the base branch when the approved policy allows it
- prevent rebase, reset-hard, force-push, remote branch deletion, and deletion of integration/base branches
- preserve failed worktrees after failure for inspection
- clean up failed/blocked worktrees only after explicit confirmation

Also:

- enforce file-scope conflicts in scheduling
- detect overlapping task scopes and avoid running them concurrently
- handle merge/patch conflicts by failing the task or creating remediation work
- record push, PR, and merge intents and results so retries do not duplicate side effects
- reconcile an interrupted push, PR operation, or merge on restart by checking remote and local commit state

**Done when:** two agents can work on separate per-task topic branches and worktrees without interfering, the approved integration policy and PR automation execute without duplicate commits/merges/PRs, and merged local task branches are cleaned up after evidence capture.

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

Minimum tool set (inference-safe underscore names; legacy dotted template names are normalized):

- `repo_list`
- `repo_read`
- `repo_search`
- `repo_write`
- `repo_patch`
- `shell`
- `tests_run`
- `git_status`
- `git_diff`
- `git_log`
- `git_commit`
- `task_complete`
- `task_request_help`
- `agent_message` (governed by configured communication topology)

Orchestrator-only integration actions:

- merge a successful task branch into the run integration branch
- clean up the merged task worktree and delete its local task branch after evidence capture
- push the run integration branch
- create/update/inspect PRs and PR checks/comments/reviews through the GitHub API
- merge and push the base branch when the approved policy allows it

Individual task agents do not push, merge, or create PRs directly. They request PR actions through structured tools/plan artifacts. Keeping integration and PR side effects in the deterministic orchestrator prevents concurrent merges, duplicate pushes/PRs, and retry side effects.

Always prohibited:

- force-push
- remote branch deletion
- deletion of the integration or base branch
- rebase or reset-hard of shared branches

Local cleanup of a merged task worktree and its local topic branch after successful integration is explicitly allowed and required.

Require explicit confirmation:

- destructive shell commands
- deleting files outside the task worktree
- any Git write that falls outside the approved integration policy

### Agent communication

- Enforce user-configured permitted communication edges between agent instances; messages that do not follow the topology are rejected.
- Persist every agent-to-agent message, including sender, recipient, task context, and timestamp, and expose it in the graph/API/UI.
- The planner is the only agent the user chats with directly; task agents do not message the user directly.
- Agent graph distinguishes configured edges from actual message activity.

### Context management

- Support automatic summarization and compaction when working context grows large.
- Persist original conversations, events, and tool results durably even after compaction.
- Support persistent working notes and retrieval of relevant historical information.
- Use token-based context sizing rather than character caps (context management, not a per-task token budget).

### Agent loop

- call the configured worker inference endpoint (OpenAI-compatible TensorFold/inferd)
- parse tool calls
- validate arguments
- execute tool
- persist tool result
- append result to conversation
- repeat until task completion or stop condition
- persist a checkpoint after every tool call
- check the stop signal between turns
- detect repeated identical failures
- use template `maxTurns` and the provider request timeout as safety bounds; v1 has no per-run or per-task token/time budget enforcement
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
- reviewer-requested changes: bounded remediation loop of at most four remediation cycles (initial review plus up to four fail → remediation → re-review rounds)
- after the fourth failed review, the planner either holds for human consultation or proceeds without auto-merge; a failed review can never be overridden for auto-merge without explicit human approval
- if work cannot be implemented, the planner completes all independent tasks it can, records blocked requirements/unresolved issues, and stops the run at `waiting_for_user` for human consultation

### Stop and resume

- stop dispatching new tasks
- signal running agents
- persist interrupted attempts
- preserve worktrees
- on resume, reconcile running tasks and either continue or retry from a known commit
- start recovery scan on server boot
- configuration edits are allowed only while stopped; resuming records a new configuration version and snapshot, preserves unchanged agent identities/histories, and applies defined migration semantics for changed rosters/templates
- direct file edits must not silently alter an active run

### Run completion

- all tasks succeeded
- tests passed
- reviewer signed off
- final report generated with implementation results, test evidence, reviewer verdict, outstanding issues, and PR/integration result
- integration policy executed by the orchestrator:
  - `auto-merge`: push the run branch, create/update a PR when required, merge the run branch into the base branch, push, and record the merge/PR outcome
  - `review`: push the run branch, create/update a PR for human review, provide the comparison reference, and stop for user action
- PR checks/comments/reviews are fetched and turned into structured remediation input; branch protection or failing PR rules pause the run instead of being bypassed
- run enters `waiting_for_user` with the integration result
- user explicitly completes the run; blocked/unresolved work stops at `waiting_for_user` for human consultation

**Done when:** a run can be stopped mid-task, the server restarted, and execution resumed without duplicate commits, duplicate PRs, or duplicate external Git writes.

---

## 5. Reviewer, tester, and evidence gates

- Tester tasks capture actual command output.
- Reviewer tasks inspect diffs, tests, and acceptance criteria.
- Reviewer returns structured pass/fail plus required changes.
- Failed review enters a bounded remediation loop of at most four remediation cycles (initial review plus up to four fail → remediation → re-review rounds).
- After the fourth failed review, the planner either stops for human consultation or proceeds without auto-merge; the planner cannot override a failed review for auto-merge without explicit human approval.
- If work cannot be implemented, the planner completes all independent tasks it can and stops for human consultation with blocked requirements/unresolved issues recorded.
- A run cannot complete without reviewer evidence.
- Auto-merge cannot proceed without reviewer sign-off.
- Acceptance criteria must map to objective evidence.
- Plan validation requires at least one reviewer task before approval.

**Done when:** an intentionally failing test prevents task completion and triggers a visible remediation path bounded by the four-round reviewer limit and human-consultation fallback.

---

## 6. Planner hardening

- Blocking planner questions transition the run to `awaiting_answers`; minimize and batch them by first using the PRD and repository inspection, asking only when an answer materially changes architecture, scope, or acceptance criteria, and recording non-blocking assumptions in the plan.
- Prevent plan approval/execution while a blocking question is unanswered, or make the user override explicit.
- Blocking question and assumption summaries must appear in the plan/design.
- Add plan-version history and diff review.
- Require re-approval after meaningful plan changes.
- Use token-based context sizing/compaction rather than character caps (this is context management, not a per-task token budget).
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
- agent sessions, full agent histories, and persisted LLM request/response records
- tool calls/results, terminal commands/outputs, file changes, execution logs, artifacts, and checkpoints
- agent-to-agent messages and communication topology configuration
- worktrees and branches
- diffs and evidence
- usage (no budget enforcement in v1)
- pending confirmations
- inference health
- run completion/acceptance and final report
- blocking questions and overrides
- PR status, checks, comments, and links
- agent template CRUD/config and environment/secrets configuration (secrets stored in VM/host env, never returned by API)
- SSE event stream for server-to-browser live updates (REST for commands)

### UI

- Project repository URL, base branch, access level, and credential/PR permission status, including PAT setup/verification
- Agent template editor (create/edit configurable templates; planner inspect-only) and roster counts
- Editable communication topology and live agent graph with configured vs active edges/messages
- VM lifecycle/health and environment/secrets configuration (no per-agent model/inference overrides)
- Execution start/stop/resume and explicit run completion/acceptance controls
- Live task board
- Agent status, current task, conversation history, assigned tasks, tool calls, logs, and outputs
- Task logs, tool calls/results, terminal outputs, file changes, artifacts, and checkpoints
- Test/diff/evidence viewer
- Token usage and inference performance (observability only; no budgets in v1)
- Waiting-for-user panel with required action, blocking questions, and overrides
- Plan history and diff; degraded-mode status
- Integration policy, review branch, PR status/checks/comments, and merge result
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
- Policy-gated push, PR creation/update/handling, and merge with idempotency records
- Interrupted push/PR/merge reconciliation against local and remote commit state
- Clear failure and pause behavior when branch protection or PR rules reject a push, PR operation, or merge
- Explicit confirmation for destructive actions outside the approved policy
- No token/time budgets or pause thresholds in v1; usage remains observable
- Worktree retention: remove merged task worktrees and delete local task branches immediately after successful merge and evidence capture; preserve failed/blocked worktrees until explicit confirmation
- No force-push, no remote branch deletion, no automatic deletion of integration/base branches; local merged-task cleanup is the only automatic branch deletion

**Done when:** crash, outage, duplicate request, duplicate push/merge, and destructive-command tests pass.

---

## 9. Testing and verification

In place:

- Vitest server tests through `app.inject()` with in-memory SQLite and fake inference clients
- Vitest component tests with Testing Library and jsdom
- Playwright browser E2E tests with a built UI, fake TensorFold server, and in-memory database
- `npm run test:all` runs typecheck, unit/component tests, build, E2E, and formatting locally
- migration, worktree manager (fake VM and real-git), worktree adoption, tool/path/command guardrail, fake runtime, tester/reviewer contract, and completion gate tests
- scheduler dispatch/concurrency/file-scope/retry/stop tests, startup reconciliation tests, deterministic task-branch integration real-git tests, and idempotent re-merge tests
- live TensorFold/Tart smoke for one small plan (planner inspection/synthesis + worker/tester/reviewer + evidence + integration + completion gate + usage)

Add:

- bounded four-round reviewer remediation and human-consultation tests
- blocking-question `awaiting_answers` and override tests
- immediate local task branch/worktree cleanup tests after successful merge
- PR automation, PAT credential redaction, duplicate PR/push/merge retry, and branch-protection/PR-rule rejection tests
- SSE event-stream tests
- full conversation/LLM-request/tool-result persistence and context-compaction tests
- template/topology/environment/secrets UI and API tests
- agent-to-agent message/topology enforcement tests
- user completion/final report tests
- eight-session concurrency test
- secret-leak and path-escape tests
- read-only and read-write PAT/deploy-key verification and write tests
- live crash/restart, inference-outage, and interrupted-push/PR recovery tests
- full benchmark of both the planner and worker inference roles on the current engine/model configuration (including inferd `Qwen4-35B-A3B` if adopted for task agents)
- full end-to-end test with a temporary GitHub-backed remote and a local VM workspace
- auto-merge and review-branch/PR integration tests
- protected-branch rejection tests

Final acceptance test:

1. Create a project from a temporary GitHub repository and configure a fine-grained PAT with Contents and Pull Requests permissions.
2. Generate and approve a plan with `auto-merge`.
3. Run two workers, a tester, and a reviewer.
4. Stop during execution.
5. Restart the server.
6. Resume and complete.
7. Verify branches, commits, tests, evidence, PR/merge outcome, immediate local task cleanup, and no duplicate pushes, PRs, or merges.
8. Repeat with a plan that selects `review`: verify the run pushes a review branch, opens/updates a PR, and does not merge until the user acts.
9. Exercise a failing review through four remediation rounds and verify human-consultation fallback.
10. Verify the user explicitly accepts/completes the run.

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
  - GitHub credentials, including fine-grained PATs, in the shared VM are readable by agents running there
  - SSH deploy keys cannot create or manage pull requests; v1 uses fine-grained PATs for PR automation, with GitHub App support deferred
  - branch protection or PR rules can reject an automatic push, PR operation, or merge; Spec Lathe pauses instead of bypassing them

---

## Milestone order

1. **VM environment and repository access** — Tart executor, credentials, clone, run workspace
2. **Repository and schema** — migrations, task/attempt/usage tables, integration policy
3. **Worktree manager** — per-task topic branches/worktrees, local cleanup after merge, policy-gated push/merge/PR automation
4. **One-task agent runtime** — fake model first, then real TensorFold
5. **Persisted orchestrator** — dispatch, retries, file-scope locks
6. **Stop/resume/recovery** — crash-safe execution and Git/PR side-effect reconciliation
7. **Reviewer/tester gates** — evidence, bounded four-round remediation, human-consultation fallback, completion
8. **Execution/observability UI and SSE streaming** — task board, agent histories/messages, logs, diffs, evidence, usage, PR status, final report, user completion
9. **Configuration and collaboration** — template/roster/topology/env UI, stop/edit/resume config versioning, agent messaging/topology, context compaction, secret redaction
10. **Hardening and live E2E** — role-based inference rollout and validation (Qwen4 worker on inferd, memory co-residency, quality A/B), security, outages, concurrency, fresh planner/worker benchmarks, final acceptance
11. **Deployment/docs** — Tailscale, launchd, runbooks, architecture/security docs

Critical path: **VM environment + repo access → schema → worktree manager → agent tool loop → orchestrator → recovery → review gates → PR automation/cleanup → observability UI → configuration/collaboration → hardening/deployment**.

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
- Tool-driven planner repository inspection with read-only `repo_list`, `repo_read`, and `repo_search` tools for planner chat and plan synthesis, including workspace path confinement, `.git` exclusion, bounded line ranges/output, persisted tool events, and planner turn limits.
- Bounded four-round reviewer remediation loop with persisted remediation/re-review tasks, required-change propagation, passing re-review supersession, and human-consultation fallback after exhaustion (`run.remediation.exhausted`, `autoMergeAllowed: false`).
- Explicit post-exhaustion human decision to proceed without auto-merge: atomic durable decision + audit event + row-status-conditional `waiting_for_user` → `approved` transition (concurrent stops remain stopped), consultation error cleared, effective integration policy exposed as `review` on the run detail and plan review, failed reviews and outstanding changes preserved, non-paginated exhaustion lookup, scheduling completes without remediation re-entry, API/UI controls with visible next-step controls, and tests.
- Blocking-question `awaiting_answers` handling with structured plan questions/assumptions, per-version answer and override persistence, approval/execution gating, redraft context, API endpoints, and plan/workspace UI controls.
- Fine-grained GitHub PAT credential storage in the VM over stdin, PAT verification with repository/PR permission status, UI token setup, orchestrator-owned Git/PR finalization (idempotent push, PR create/adopt/update, feedback fetch, auto-merge or review-policy PR-open, visible branch-protection/PR-rule blocks), Git/PR startup reconciliation and side-effect recovery, and immediate merged-task worktree/local-branch cleanup with preserved failed/blocked worktrees and recovery cleanup.
- Execution observability persistence and SSE: migration 8 tables (`inference_requests`, `conversation_messages`, `tool_calls`, `run_checkpoints`, `run_artifacts`), redacted task/planner LLM request-response and conversation/tool/terminal/checkpoint/artifact persistence, history REST endpoints with agent/task/attempt filters, replayable SSE event streaming with heartbeats/disconnect cleanup, and run UI task board plus live selected-agent observability panel.
- Final run report and explicit completion acceptance: deterministic report endpoint covering implementation results, task attempts/evidence/diffs, automated tests, reviewer verdicts, outstanding issues, usage, and PR/integration state; guarded atomic idempotent completion endpoint recording acceptance notes and `run.completed` events; UI renders task attempts/evidence/diff viewers, full PR checks/comments/reviews, completion blockers, and the acceptance control.
- Recovery and cleanup controls: durable worktree-cleanup confirmations in `confirmations` with request/confirm/cancel API and UI, explicit confirmed removal of preserved failed/blocked worktrees and local task branches (including dirty/unmerged worktrees, while protecting integration/base/remote refs), cleanup evidence/events, and an explicit blocked-integration retry endpoint/UI that reruns idempotent PR finalization and preserves visible blocked errors on repeat failure.
- Agent template editing: validated create/update API and UI for configurable templates with atomic Markdown writes under `agents/`, planner/locked-template immutability, duplicate/planner-role rejection, and inspect-only rendering for locked templates.
- Configuration versioning and stop/edit/resume migration: versioned effective configuration snapshots, staged draft/stopped roster edits, frozen template edits during active runs, start/resume migration preserving agent identities/histories and retiring removed slots, plan revalidation and rollback to `plan_review` when migration invalidates an approved plan, provisioning-before-migration failure safety, retired-agent exclusion from planning/scheduling, configuration version/history UI for all run states, and regression coverage.
- VM/environment/secrets configuration and redaction hardening: VM connection details display and lifecycle/health controls, environment variable and VM-backed secret management with active-run edit freezes, agent command injection, environment metadata in run configuration versions, environment UI, and expanded recursive secret redaction across persistence, responses, errors, logs, and agent tool outcomes.
- Agent-to-agent messaging and editable communication topology: versioned directed roster-slot edges with draft/stopped editing and active-run freeze, `agent_message` template gating, runtime/planner topology enforcement and rejection, redacted message persistence and delivery into recipient/planner contexts, `GET /api/runs/:id/agent-messages` plus run-detail/history exposure, live configured-vs-active graph edges with SSE updates and selectable edge transcripts, and topology editor UI.
- VM idle-stop, graceful shutdown, and manual recovery: configurable quiescent idle timeout (default 15 minutes; `0` disables) that waits for inactive runs and polls quiescence, schedules idle stop for running/unhealthy/error VM states so transient health failures do not strand a running VM, idle-generation guards preventing stale timers from stopping after later activity, command activity leases that prevent mid-command stops and reset idle timing, explicit stop/shutdown waiting for in-flight VM commands, `SIGINT`/`SIGTERM` graceful shutdown closing SSE streams before stopping the VM and closing SQLite, `VM_SHUTTING_DOWN` rejection for new work during shutdown, and documented manual `tart clone` snapshot/restore.
- PR feedback remediation: PR check/review/comment analysis, structured `pr_remediation` tasks, dedupe/round-bounds, scheduler continuation and integration-retry execution restart, remediation status/events in API/report/UI, and regression coverage.
- Context management: token-based context sizing for task agents and planner chat/plan synthesis with configurable token triggers; automatic summarization/compaction retaining a pinned system prompt and recent message tail; durable `context_compactions` records (migration 13) with source message ids/token counts/summaries and `context.compacted` events while original conversations, planner messages, tool calls, and results remain stored; persistent `working_notes` with `context_note`/`context_recall` tools (planner template-gated), automatic note injection into prompts, redacted historical retrieval across notes/messages/tool calls/agent messages/evidence/compaction summaries; `/api/runs/:id/compactions` and `/api/runs/:id/working-notes` (plus `/notes` alias), execution-history exposure, and observability UI rendering.
- Role-based inference configuration: planner and worker OpenAI-compatible clients with `PLANNER_INFERENCE_*` (legacy `TENSORFOLD_*` aliases) and `WORKER_INFERENCE_*` settings, worker fallback to the planner endpoint when unset, worker API-key isolation, resolved auto-discovered models recorded in snapshots, role-specific base URL validation, injected-client env isolation, run snapshot/versioning of role configuration without keys, inference details in configuration history API/UI and `run.configuration.versioned` events, and role-aware benchmark CLI.
- Live role split bring-up and hardening smokes on the Mac Studio: TensorFold `DeepSeek-V4.1-Flash-1214` planner and inferd `qwen4-35b-a3b` worker (`UD-IQ4_XS` GGUF + `q4-dflash-inco`, inferd 0.8.1 on macOS 27.2.1) co-resident with the Tart VM and no swap; planner benchmark passed 6/7 (strict structured JSON unsupported as expected) and worker benchmark passed 7/7 including structured JSON, tool calling, and 8 concurrent sessions. Temporary-database live smokes passed planner repository inspection/chat, `SIGKILL` crash/restart reconciliation (`run.recovery.reconciled`, run returned to `approved`, interrupted task/attempt/session/agent reset), rerun execution through worker/tester/reviewer tasks using `qwen4-35b-a3b` to the completion gate, stopped-worker outage handling (bounded 3 attempts, blocked dependent, visible pause), and a 7-concurrent-task-agent run (5 workers + tester + reviewer, planner idle = 8-agent ceiling; all succeeded in 17.2 s); integration stopped only at the expected read-only gate. A simple same-task A/B favored Qwen4 (12 calls / 31k tokens / ~21 s vs DeepSeek 22 calls / 71k tokens / ~88 s; both passed gates). Inferd 0.8.2's macOS 27.3-built kernels fail on 27.2.1 and are documented in `docs/MAC_STUDIO.md`.

Next:

1. Run a representative-task quality A/B (not just the trivial smoke) across worker/tester/reviewer outcomes before making the split topology the acceptance default.
2. Run the final write/PAT end-to-end acceptance pass: temporary GitHub repository with write access, push/PR finalization, review-branch policy, protected-branch rejection, remediation loop, and explicit completion acceptance.
3. Add Tailscale-only serving, `launchd` deployment, backup/migration/recovery runbooks, workspace retention policy, and architecture/security docs.
4. Harden stop semantics for in-flight inference (VM commands are lease-protected and awaited by stop/shutdown; run stop still waits for turn boundaries).
5. Add broader per-agent resource-access configuration if needed beyond template tools/permissions and shared env/secrets.

---

## Resolved product decisions

1. **Integration strategy:** merge task branches into the run integration branch internally; integration, pushes, merges, and PR operations are owned by the deterministic orchestrator.
2. **Worktree granularity:** one worktree/topic branch per task, plus one run integration branch/worktree. No persistent per-agent worktrees; agent identity and context persist independently.
3. **Review remediation:** bounded to four remediation cycles after initial review. After the fourth failed review, the planner either stops for human consultation or proceeds without auto-merge; it cannot override a failed review for auto-merge. Unimplementable work is recorded, independent tasks continue, then the run stops for human consultation.
4. **Completion:** the user explicitly marks the run complete after integration/merge or after reviewing the PR/review branch.
5. **Planner questions:** blocking questions set `awaiting_answers`; plan approval/execution is blocked until resolved or explicitly overridden. The planner minimizes and batches questions and records non-blocking assumptions.
6. **Budgets:** no per-run or per-task token/time budgets in v1. Usage is recorded for observability; template `maxTurns` and provider request timeout remain safety bounds.
7. **Worktree retention/cleanup:** successful task merges remove the task worktree and delete the local task branch immediately after evidence capture; failed/blocked worktrees are preserved until explicit confirmation. Remote branch deletion, integration/base branch deletion, and force-push are prohibited.
8. **Credentials:** fine-grained GitHub PAT stored in the VM and referenced by `credentialRef` (Metadata read, Contents read/write, Pull requests read/write); no secret in SQLite/logs/events/repo. Deploy keys may remain for Git-only access; GitHub App can replace PAT later.
9. **GitHub PR automation:** required. Orchestrator creates/updates/handles PRs, checks, comments, reviews, and merges under the approved integration policy; individual task agents do not push/merge/create PRs directly.
10. **VM snapshots/recovery:** no automatic per-run VM snapshots in v1; preserve VM disk/workspaces/worktrees and document manual `tart clone` snapshot/restore. Git state and startup reconciliation are the primary recovery mechanisms.
11. **VM stop policy:** start programmatically before the first VM command; stop on server shutdown, explicit stop, or after a configurable idle timeout (default 15 minutes; `0` disables) once execution is quiescent; never stop while a VM command is in flight.
12. **Real-time transport:** SSE for server-to-browser event streaming; REST for user commands. WebSocket is deferred unless bidirectional real-time needs emerge.
13. **Inference topology:** deployment-level role split — planner uses `DeepSeek-V4.1-Flash-1214`; task agents (workers/tester/reviewer) and context compaction use `Qwen4-35B-A3B` with inferd as the preferred serving engine. No user-facing per-agent model overrides. The original single-endpoint setup remains the fallback until the split passes Mac Studio memory, benchmark, and task-quality validation.

The remaining VM contract details are the VM name/image, SSH user and key, workspace root, and idle timeout value; they are deployment configuration rather than open product decisions.
