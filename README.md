# Spec Lathe

Spec Lathe is a local-first workbench for planning and executing software projects with a small roster of AI agents. It is designed for a single operator on a private machine, with remote access intended to be exposed through Tailscale rather than a public listener.

This repository currently contains the **control-plane foundation, the planner inference path, the durable execution schema, the Tart VM lifecycle adapter, repository credential verification, run-workspace provisioning, and persisted task dispatch**: project intake, versioned agent templates, plan validation and traceability, forward SQLite migrations, project repository metadata, VM-held deploy keys, target repository cloning, isolated worktrees, a one-task agent runtime, a run lifecycle, a persisted scheduler, an event log, a React operator UI, and role-configured OpenAI-compatible inference: a planner that can chat and synthesize reviewable plans (recommended `DeepSeek-V4.1-Flash-1214`), with task agents, testers, reviewers, and context compaction able to run against a separate smaller worker model (recommended `Qwen4-35B-A3B` via inferd). The agent runtime is wired to persisted dispatch, deterministic task-branch integration, orchestrator-owned PR finalization, live observability, and final-report acceptance when a VM is configured. The Tart lifecycle, SSH path, and repository credential flow have been smoke-tested on the Mac Studio.

## Current status

Implemented:

- Markdown PRD intake with content hashing
- Agent templates stored as Markdown files under `agents/`
- Locked, mandatory planner template
- Roster configuration with a hard eight-agent ceiling
- Per-run snapshot of effective agent templates
- SQLite persistence for projects, runs, agents, plan versions, and events
- Forward-only schema migrations with a `schema_migrations` ledger
- Durable execution tables for tasks, attempts, sessions, usage, evidence, VM instances, workspaces, worktrees, credentials, Git operations, and confirmations
- Plan task materialization into `tasks` when execution starts:
  - one row per approved plan task with dependencies, requirement links, acceptance criteria, and file scopes
  - plan-version guard and idempotent inserts across stop/resume
  - tasks exposed in the run detail API and reconstructed after a server restart
- Worktree and branch manager:
  - one run integration branch and worktree from the workspace base commit
  - one isolated branch and worktree per task, based on the integration head at creation (not rebased on reuse)
  - branch/path/base-commit persisted in `run_worktrees` and stamped onto tasks
  - idempotent reuse of ready worktrees, including adoption after an interrupted create
  - ready worktrees are never downgraded by a late or concurrent failure
  - preserved failures for inspection
  - no force-push, rebase, reset-hard, or branch-deletion operations
- Execution start creates the run integration worktree when the VM is configured, before flipping the run to `executing`; failures leave the run `approved`
- One-task agent runtime:
  - builds task context from the snapshotted prompt, PRD, plan, task, scopes, and dependency status
  - drives a tool loop through the inference client with `repo_read`, `repo_write`, `git_status`, `git_diff`, `git_commit`, `tests_run`, `shell`, `agent_message` (when enabled by the template), and `task_complete`
  - confines file tools to the task worktree and blocks destructive/integration commands
  - requires evidence for every acceptance criterion, with bounded corrective nudges for text-only replies
  - persists attempts, agent sessions, token usage, and task evidence
  - atomically claims a queued/failed task and an idle agent
  - verified with a fake inference client against real Git worktrees
- Role-aware completion contracts:
  - reported test results must match actual `tests_run` evidence
  - tester tasks require at least one recorded test and reject completion while any latest test command is failing
  - reviewer tasks require a structured `pass`/`fail` verdict, with `requiredChanges` required on `fail`
  - review and test evidence are persisted per task attempt
- Run completion gate:
  - requires a structured passing reviewer verdict and passing tester evidence from the latest attempt
  - plan submission and approval require at least one reviewer task, so reviewer-less plans fail while still editable
  - blocks completion with `run.completion_blocked` and pauses at `waiting_for_user` on missing or failed evidence
  - remediation after a failed review is currently a manual pause, not an automatic task
- Live TensorFold/Tart validation:
  - planner repository inspection and plan synthesis against a temporary GitHub repository
  - worker, tester, and reviewer tasks through persisted dispatch with `DeepSeek-V4.1-Flash-1214`
  - task evidence, reviewer pass verdict, integration merge commit, completion gate, and usage ledger verified
  - inference tool names use underscore form (`repo_read`, `repo_write`, `tests_run`, `task_complete`, etc.) because TensorFold rejects dotted function names; dotted template tool names are normalized
- Role-based inference configuration:
  - the planner client is configured separately from task-agent clients; planner chat and plan synthesis use the planner role, while workers, testers, reviewers, and context summarization/compaction use the worker role
  - the planner role uses `PLANNER_INFERENCE_*` with the original `TENSORFOLD_*` variables accepted as legacy aliases; the worker role uses `WORKER_INFERENCE_*` and falls back to the planner endpoint and model when `WORKER_INFERENCE_BASE_URL` is unset, preserving the original single-endpoint setup
  - a distinct worker endpoint never inherits the planner API key, and auto-discovers its served model when `WORKER_INFERENCE_MODEL` is unset
  - run configuration snapshots record each role's model, endpoint, timeout, and output budget (never API keys); auto-discovered models are resolved and recorded when the endpoint answers, while failed discovery is recorded as unresolved
  - resume records a new configuration version when host inference configuration or the resolved auto-discovered model changes; an outage during resume preserves the last discovered model only when the role endpoint is unchanged, and inference snapshots appear in configuration history API/UI and `run.configuration.versioned` audit events
  - malformed role base URLs are rejected with role-specific environment variable names; injected-test/embedding clients bypass role environment parsing and do not snapshot unrelated process env config; partial role-client injection requires explicit `inferenceConfigs`
  - the benchmark CLI accepts `--role planner|worker` (plus `npm run benchmark:worker`) for separate role validation
- Persisted execution scheduler:
  - dispatches dependency-ready tasks up to the eight-agent ceiling
  - blocks overlapping file scopes and respects idle-agent role availability; unscoped tasks serialize against any running task
  - retries failed tasks up to their attempt limit with a bounded delay; stopped attempts do not consume retry budget
  - pauses at `waiting_for_user` when all tasks succeed, attempts are exhausted, or tasks are blocked
  - stops dispatching when the run leaves `executing`; the agent loop checks the stop signal between turns
  - reserves tasks and idle-agent slots for in-flight launches across async secret hydration; identity-safe cleanup and execution-generation tokens prevent duplicate launches or stale hydration claims after stop/resume
  - a deliberate stop records a stopped attempt/session, returns the task to `queued`, and emits `run.task.stopped` instead of a failure event
  - in-flight inference or VM commands may finish before the next turn-boundary stop check
- Deterministic task-branch integration:
  - serializes merges per run into the integration worktree with `git merge --no-ff`
  - dependency dispatch waits until the upstream task's in-flight promise finishes integration
  - requires a clean task worktree and records merge evidence and `run.task.integrated` events
  - is idempotent when a task branch is already an ancestor of the integration head
  - aborts conflicting merges, preserves task branches, blocks the task, and pauses the run
  - retries transient merge failures up to three attempts before blocking; conflicts and dirty worktrees block immediately
- Startup reconciliation:
  - resets interrupted tasks, attempts, sessions, and agents left `running`
  - returns interrupted runs to `approved` instead of silently resuming paid inference
  - records `run.recovery.reconciled` for auditability
- Project repository metadata:
  - `repoUrl`, `baseBranch`, `repoAccess`, and `credentialRef`
  - GitHub HTTPS/SSH remote and branch validation
  - repository configuration snapshotted into each run
- Integration policy (`auto-merge` or `review`) recorded in the plan artifact and shown at plan review
- Structured plan validation:
  - unique requirement and task IDs
  - every planned requirement mapped to work
  - deferred requirements require an explicit reason
  - dependency existence and cycle detection
  - task roles must exist in the configured roster
  - at least one task with the reviewer role must be present
- Explicit design approval gate
- Single active run across all projects
- Stop and resume of planning/approved runs
- Versioned plan history and append-only event log
- Deterministic task dispatcher with dependency and concurrency tests
- OpenAI-compatible inference adapter (TensorFold and inferd) with health, model discovery, chat, tool calls, usage accounting, and typed errors
- Persisted freeform planner chat
- Separate plan synthesis:
  - native JSON schema enforcement when the model reports structured-output support
  - prompt-validated JSON fallback with JSON extraction and bounded repair turns
  - schema and roster validation before a plan version is stored
- Role-aware inference benchmark CLI for health, discovery, chat, structured output, tools, concurrency, and usage (`--role planner|worker`)
- Tart VM lifecycle adapter:
  - typed VM configuration with dev-mode disablement when no VM is configured
  - programmatic start, stop, IP wait, and SSH health checks
  - a non-interactive SSH command executor
  - `vm_instances` persistence and startup reconciliation
  - a `vm:smoke` CLI for the Mac Studio execution host
- Repository credential flow:
  - SSH deploy keys generated inside the VM
  - only credential metadata and public keys stored in SQLite
  - HTTPS remotes converted to SSH remotes for deploy-key access
  - `git ls-remote --exit-code --heads` verification of repository access and the base branch
  - persisted credential status and a write-access gate before run creation
  - repository URL, base branch, and access level editable after project creation
  - changed repository settings invalidate prior credential verification
- Run workspace provisioning:
  - starts the VM and clones the target repository into `<workspaceRoot>/runs/<runId>/repo`
  - uses the verified deploy key for private/read-write projects and HTTPS for public read-only projects
  - records the base commit in `run_workspaces`
  - is idempotent for ready workspaces and preserves failed workspaces for inspection
  - emits workspace lifecycle events
- Planner repository inspection:
  - read-only, bounded snapshot of the run workspace
  - branch, status, recent commits, diff stat, file list, test files, manifests, and README
  - injected into planner chat and plan synthesis
  - inspection success and failure recorded in the event log
- PR feedback remediation:
  - PR checks, reviews, and comments are converted into structured `pr_remediation` tasks: failing checks, `CHANGES_REQUESTED`/`REQUEST_CHANGES` reviews, and actionable comments (with approving reviews/pending/neutral checks excluded)
  - feedback retrieval fails closed (GitHub 401/403/404/5xx propagate and block integration instead of looking like clean feedback), and processed feedback is deduplicated by stable check/review/comment keys (head-aware for checks without API ids), so stale change requests/comments do not loop; four remediation rounds are allowed before blocking for human action
  - finalization returns a visible `remediating` integration status, emits `run.pr_feedback.remediation_started` / `run.integration.remediating` events (and `remediation_exhausted` on exhaustion), and the scheduler continues execution for queued remediation tasks before re-pushing/updating the PR and re-fetching feedback; generated remediation task IDs are collision-safe against planner-authored task IDs
  - retrying a blocked integration that now has actionable PR feedback transitions the run back to executing with a new execution generation and starts dispatch; completion acceptance is blocked while remediation is in progress
- Final run report and explicit completion acceptance:
  - `GET /api/runs/:id/report` reconstructs task attempts, evidence, diffs, automated tests, reviewer verdicts, outstanding issues, usage, and PR/integration state from SQLite
  - `POST /api/runs/:id/complete` performs a guarded, idempotent `waiting_for_user` → `completed` transition that records the acceptance note and `run.completed` audit event
  - the run UI renders task attempts, evidence and diff viewers, full PR checks/reviews/comments, and an acceptance panel with visible completion blockers
- Recovery and cleanup controls:
  - `POST /api/runs/:id/worktrees/:worktreeId/cleanup-confirmations` creates a durable pending confirmation for a preserved task worktree; confirm/cancel endpoints resolve it
  - confirmed cleanup removes the preserved worktree and local task branch, including dirty/unmerged worktrees, while preserving integration/base/remote refs and recording evidence/events
  - `POST /api/runs/:id/integration/retry` explicitly reruns idempotent PR push/PR/merge finalization for a blocked integration and keeps visible errors when still blocked
  - the run UI renders preserved-worktree confirmation controls and a blocked-integration retry action
- Agent template editing:
  - `POST /api/templates` creates configurable Markdown templates with validation and atomic file writes
  - `PUT /api/templates/:key` updates configurable templates; locked templates and the planner are inspect-only
  - duplicate keys, planner-role writes, invalid keys, and invalid frontmatter are rejected with structured errors
  - the UI renders an agent template editor with create/edit forms and inspect-only locked templates
- Configuration versioning and stop/edit/resume migration:
  - every run records versioned effective configuration snapshots in `run_config_versions` (effective templates, template hashes, instance counts, communication topology, repository, inference settings)
  - roster edits are staged with `PUT /api/runs/:id/configuration` only while draft/stopped; template edits are blocked while an active run exists
  - starting/resuming the run applies pending template/roster edits as a new configuration version only after failure-prone workspace provisioning succeeds, preserves existing agent identities/histories for unchanged template slots, creates identities for new slots, retires removed instances, and records `run.configuration.versioned` events
  - approved plans are revalidated against the active roster after migration and before execution; incompatible plans return to `plan_review` with validation issues
  - the run UI shows configuration versions for every run status, pending template changes, a stopped/draft roster editor, and a read-only frozen configuration summary otherwise
- Agent-to-agent messaging and editable communication topology:
  - migration 12 adds `agent_messages` for redacted, durable agent-to-agent messages with sender, recipient, task/attempt context, timestamps, and delivery state
  - directed communication edges reference stable roster slots (`templateKey:ordinal`); they are staged with `PUT /api/runs/:id/configuration` or run creation only while draft/stopped, validated against the configured roster, canonicalized, included in versioned run configuration snapshots, and frozen while a run is active
  - the `agent_message` tool is offered only when the agent template lists it; the deterministic runtime and planner enforce the applied topology, reject self/unknown/forbidden recipients, and persist only accepted messages while rejected calls stay visible in tool outcomes and evidence
  - accepted messages emit `agent.message.sent` and `agent.message.delivered` events, appear in run detail, `GET /api/runs/:id/agent-messages`, execution history, and the observability panel, and pending inbound messages are injected into the recipient agent's next conversation turn (or the planner's next chat/plan context) and marked delivered only after the first inference request containing them succeeds, so outages and crashes leave them pending for retry
  - the agent graph renders configured directed edges distinct from message-active edges with live counts and SSE refresh; selecting an edge opens its persisted message transcript, and the run configuration UI provides a topology editor (read-only when frozen)
- VM, environment, and secret configuration:
  - `GET /api/environment` exposes host-configured VM connection details, persisted VM state, environment variables, and secret metadata
  - `POST /api/vm/start`, `POST /api/vm/stop`, and `POST /api/vm/health` control and inspect the Tart VM; stopping is blocked while a run is active
  - non-secret environment variables are stored in SQLite and injected into agent `shell` and `tests_run` commands from the run's applied configuration snapshot
  - secrets must be at least 8 characters and cannot end with a newline; values are written to the VM over stdin into unique temp files (via `mktemp`) and moved into `<workspaceRoot>/.spec-lathe/secrets/<NAME>` with `chmod 600`; SQLite stores only secret names, VM paths, and metadata, and values are never returned by the API or displayed in the UI
  - command preludes guard secret reads and exit non-zero before running the user command when a secret file is missing or unreadable
  - persisted VM secret files are rehydrated into the in-process exact-redaction registry before task execution so arbitrary secret values stay redacted after a server restart; hydration is a prerequisite and a missing/unreadable secret is treated as a run-level configuration error before any attempt/session/worktree/tool is created, pausing the run while leaving the task queued with zero failed attempts so it runs after the secret is fixed and execution resumes
  - secret deletion removes the VM file directly with `rm -f --` while holding the configuration lock; an already-missing file is treated as deleted, VM deletion failures surface an error while retaining metadata and the file, and no random backup files are left behind
  - environment variable and secret edits, template create/update, VM controls, and run start/resume share a configuration lock; environment edits are blocked while any run is active (`ACTIVE_RUN_CONFIGURATION_FROZEN`), concurrent secret writes use unique temp files, and an in-flight secret write is re-checked and rolled back if a run becomes active
  - the task runtime re-checks run status before dispatching tool calls after inference, so stopping a run prevents tools from running against edited post-stop environment values
  - environment configuration (non-secret variable values/hashes and secret metadata paths/update times) is included in versioned run configuration snapshots; stopped resume records a new version when environment configuration changes. Fresh snapshots are canonicalized with the same redaction before comparison/storage so redactable template text does not create spurious versions
  - the environment panel shows VM lifecycle/health, connection and workspace details, variables, and secrets; VM connection settings remain host-local `.env` configuration
  - the configured VM stops automatically after `SPEC_LATHE_VM_IDLE_STOP_MS` (default 15 minutes; `0` disables) once no active run exists and no VM command is in flight (including running VMs whose health probe is failing); commands hold activity leases, explicit stop and server shutdown wait for in-flight VM commands, `SIGINT`/`SIGTERM` shut down HTTP/SSE connections, stop the VM, and close SQLite, and the manual `tart clone` snapshot/restore procedure is documented in `docs/MAC_STUDIO.md`
- Broader secret-redaction hardening:
  - expanded redaction for common token formats, private keys, URL credentials, authorization headers, cookies, and JSON/key-value assignments
  - sensitive object keys are redacted recursively, including configured secret values registered in-process; run-configuration redaction preserves user-controlled identifier maps (such as template keys `token`, `secret`, `password`, `api-key`, and `client-secret`) and environment snapshot values so versions round-trip without corruption
  - redaction covers run snapshots/events, plans, task attempts/evidence, Git operation metadata/errors, VM errors, API error responses, and agent tool outcomes before they return to the model; Fastify logger headers are redacted
- Context management:
  - token-based context sizing across task-agent prompts, planner chat/plan prompts, tool outcomes, and summaries (not a per-task token budget)
  - automatic summarization/compaction when estimated working context exceeds the configurable trigger, retaining the pinned system prompt and a recent message tail while replacing older turns with a persisted summary; covers task-agent loops and planner chat/plan synthesis
  - durable `context_compactions` records (scope, summary, source message ids, token counts before/after, metadata) and `context.compacted` events; original conversation messages, planner messages, tool calls, and tool results remain durably stored and searchable
  - persistent working notes in `working_notes` with `context_note` and `context_recall` tools (planner tools are enabled by template), automatic note injection into agent/planner prompts, and redacted retrieval across notes, messages, tool calls, agent messages, task evidence, and compaction summaries
  - `GET /api/runs/:id/compactions`, `GET /api/runs/:id/working-notes` (with `/notes` alias), execution-history exposure, and observability-panel rendering for compactions and working notes
- React UI for project intake, repository credential setup, environment/VM/secret configuration, roster setup, agent template editing, run configuration editing, communication topology editing, live agent graph and edge message transcript, planner chat, plan drafting, traceability review, approval, execution start/stop/resume, workspace status, task attempts/evidence/diffs, context compactions and working notes, final report, acceptance, recovery controls, and event inspection

The planner's currently served DeepSeek model does not support native `response_format`, so plan synthesis uses the prompt-validated fallback by default. Native mode is used automatically when `/v1/models` reports `capabilities.structures: true`; if the engine rejects it anyway, the service falls back and records the degradation in the event log. A worker model served by inferd (such as `Qwen4-35B-A3B`) supports tool calls and strict structured output, but plan synthesis still runs on the planner role, so the planner fallback remains the normal path until a planner-capable model/engine advertises native structured output and is benchmarked.

Recommended deployment split on the Mac Studio:

- **Planner:** `DeepSeek-V4.1-Flash-1214` on the existing TensorFold endpoint (or another OpenAI-compatible endpoint via `PLANNER_INFERENCE_*`). It is used for planner chat, plan synthesis, and planner tool loops.
- **Task agents:** `Qwen4-35B-A3B` on a second OpenAI-compatible endpoint served by inferd, using the Unsloth `UD-IQ4_XS` GGUF. Workers, testers, reviewers, and context compaction use this role. Inferd serves one model per process; verify memory co-residency with the DeepSeek planner and the Tart VM before running acceptance (see [docs/MAC_STUDIO.md](docs/MAC_STUDIO.md)).

Leaving `WORKER_INFERENCE_BASE_URL` unset keeps the original single-endpoint behavior.

On the Mac Studio (macOS 27.2.1), inferd 0.8.1 with the Unsloth `UD-IQ4_XS` GGUF and `q4-dflash-inco` drafter passed all 7 role benchmark checks (including strict structured JSON, tool calling, and 8 concurrent sessions) alongside the TensorFold planner; the planner passed 6/7 with only strict structured JSON unsupported, as expected. Temporary-database live smokes also passed planner chat (`DeepSeek-V4.1-Flash-1214`), `SIGKILL` crash/restart reconciliation, a complete worker/tester/reviewer execution through the `qwen4-35b-a3b` role, a stopped-worker outage with bounded retries and visible pause, and a 7-concurrent-task-agent run (5 workers + tester + reviewer, planner idle = 8-agent ceiling), all stopping integration only at the expected read-only gate. Inferd 0.8.2's prebuilt binary does not load its M5 tensor-unit kernels on macOS 27.2.1 (see [docs/MAC_STUDIO.md](docs/MAC_STUDIO.md)). Representative-task quality A/B and write/PAT final acceptance are still pending.

Not implemented yet:

- Run workspace cleanup and retention policy for workspaces and integration worktrees
- Tailscale/`launchd` deployment automation and backup/recovery/architecture/security docs
- Authentication or multi-user access
- Editing VM connection details from the browser; they remain host-local `.env` settings displayed by the environment panel

## Requirements

- Node.js 22 or newer
- macOS, Linux, or another platform supported by `better-sqlite3`
- For live VM execution: the Mac Studio with Tart installed, a base macOS VM, and SSH access to that VM

## Development and execution hosts

Development can happen on any machine. The laptop development loop uses fake command runners and does not require Tart:

```bash
npm install
npm test -- --run
npm run typecheck
npm run build
```

Live VM work runs on the Mac Studio. Move code there with Git; do not copy `.env`, VM images, or worktrees through the repository. The Mac Studio needs its own `.env` with the `SPEC_LATHE_TART_*` and `SPEC_LATHE_VM_*` settings. See [docs/MAC_STUDIO.md](docs/MAC_STUDIO.md) for the host runbook.

## Development

```bash
npm install
cp .env.example .env
# Set PLANNER_INFERENCE_BASE_URL/MODEL/API_KEY (legacy TENSORFOLD_* names still work).
# Optionally set WORKER_INFERENCE_BASE_URL/MODEL/API_KEY for a separate task-agent endpoint;
# leave WORKER_INFERENCE_BASE_URL empty to reuse the planner endpoint and model.
npm run dev
```

The server and benchmark CLI load `.env` automatically. Variables already present in the host environment take precedence. `.env` is gitignored and must never be committed.

The API listens on `http://127.0.0.1:4310`. Vite serves the UI on `http://127.0.0.1:5173` and proxies `/api` to the server.

## Production build

```bash
npm run build
npm start
```

The built server serves the UI and API from `http://127.0.0.1:4310`.

Environment variables:

| Variable                | Default              | Purpose                  |
| ----------------------- | -------------------- | ------------------------ |
| `HOST`                  | `127.0.0.1`          | API bind address         |
| `PORT`                  | `4310`               | API port                 |
| `SPEC_LATHE_DB_PATH`    | `data/spec-lathe.db` | SQLite database path     |
| `SPEC_LATHE_AGENTS_DIR` | `agents`             | Agent template directory |
| `SPEC_LATHE_STATIC_DIR` | `dist/client`        | Built UI directory       |

Planner inference variables (`PLANNER_INFERENCE_*` take precedence; legacy `TENSORFOLD_*` names are accepted as aliases):

| Variable                       | Default                 | Purpose                                                            |
| ------------------------------ | ----------------------- | ------------------------------------------------------------------ |
| `PLANNER_INFERENCE_BASE_URL`   | `http://127.0.0.1:8080` | Planner server root; `/v1` is appended when absent                 |
| `PLANNER_INFERENCE_MODEL`      | first served model      | Planner model ID used for planner chat, plan synthesis, and tools  |
| `PLANNER_INFERENCE_API_KEY`    | none                    | Bearer token for the planner endpoint; never written to reports    |
| `PLANNER_INFERENCE_TIMEOUT_MS` | `300000`                | Per-request planner inference timeout                              |
| `PLANNER_INFERENCE_MAX_TOKENS` | `16384`                 | Planner output-token headroom; reasoning models need a real budget |

Worker inference variables (used by workers, testers, reviewers, and context summarization/compaction):

| Variable                      | Default                                                   | Purpose                                                                      |
| ----------------------------- | --------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `WORKER_INFERENCE_BASE_URL`   | planner base URL                                          | Worker endpoint root (for example inferd at `http://127.0.0.1:8300`)         |
| `WORKER_INFERENCE_MODEL`      | planner model on shared endpoint, else first served model | Worker model ID (for example `Qwen4-35B-A3B`)                                |
| `WORKER_INFERENCE_API_KEY`    | none                                                      | Worker bearer token; never inherited from the planner on a distinct endpoint |
| `WORKER_INFERENCE_TIMEOUT_MS` | planner timeout                                           | Per-request worker inference timeout                                         |
| `WORKER_INFERENCE_MAX_TOKENS` | planner max tokens                                        | Worker output-token headroom                                                 |

When `WORKER_INFERENCE_BASE_URL` is unset, workers use the planner endpoint and model. A distinct worker endpoint auto-discovers its first served model when `WORKER_INFERENCE_MODEL` is unset and does not inherit the planner API key. Both roles are recorded (without API keys) in versioned run configuration snapshots and shown in the configuration version history; to keep model versioning explicit, set `PLANNER_INFERENCE_MODEL` and `WORKER_INFERENCE_MODEL` rather than relying on auto-discovery. When a model is auto-discovered, the resolved model ID is recorded at run creation/resume if the endpoint answers; failed discovery is stored as unresolved, and a resume during an outage preserves the previously discovered model only when the endpoint is unchanged. Changing host inference configuration or the resolved model and resuming a stopped run records a new configuration version.

Context management variables (estimated input context sizing, not per-task token budgets; compaction/summarization calls use the worker role):

| Variable                                | Default | Purpose                                                          |
| --------------------------------------- | ------- | ---------------------------------------------------------------- |
| `SPEC_LATHE_CONTEXT_MAX_TOKENS`         | `96000` | Estimated input working-context budget for planner/task sizing   |
| `SPEC_LATHE_CONTEXT_TRIGGER_TOKENS`     | `72000` | Estimated request size that triggers automatic compaction        |
| `SPEC_LATHE_CONTEXT_RECENT_TOKENS`      | `24000` | Recent message tokens retained verbatim after compaction         |
| `SPEC_LATHE_CONTEXT_SUMMARY_TOKENS`     | `4000`  | Maximum tokens retained for a compaction summary                 |
| `SPEC_LATHE_CONTEXT_TOOL_OUTPUT_TOKENS` | `4000`  | Maximum tokens of a tool outcome sent back to the model          |
| `SPEC_LATHE_CONTEXT_NOTES_TOKENS`       | `2000`  | Maximum tokens of persistent working notes injected into prompts |

Defaults shown are for the default `maxTokens` (`96000`); other context settings derive proportionally when only `SPEC_LATHE_CONTEXT_MAX_TOKENS` is set. Invalid relationships are rejected (trigger must not exceed max, recent must be less than trigger, and summary + recent must be less than trigger), and `maxTokens` is enforced as a hard request bound even when compaction or deterministic content trimming is required.

Tart VM variables (Mac Studio execution host only; VM features are disabled when `SPEC_LATHE_TART_VM_NAME` is unset):

| Variable                                    | Default                        | Purpose                                   |
| ------------------------------------------- | ------------------------------ | ----------------------------------------- |
| `SPEC_LATHE_TART_VM_NAME`                   | none                           | Local Tart VM name                        |
| `SPEC_LATHE_TART_BIN`                       | `tart`                         | Tart executable                           |
| `SPEC_LATHE_VM_SSH_USER`                    | `admin`                        | Guest SSH user                            |
| `SPEC_LATHE_VM_SSH_KEY_PATH`                | required                       | Host private key used to reach the guest  |
| `SPEC_LATHE_VM_SSH_PORT`                    | `22`                           | Guest SSH port                            |
| `SPEC_LATHE_VM_SSH_KNOWN_HOSTS_PATH`        | default SSH known-hosts        | Dedicated known-hosts file for the guest  |
| `SPEC_LATHE_VM_WORKSPACE_ROOT`              | `/Users/<ssh-user>/spec-lathe` | Workspace root inside the guest           |
| `SPEC_LATHE_VM_IP_WAIT_SECONDS`             | `180`                          | Maximum wait for `tart ip`                |
| `SPEC_LATHE_VM_SSH_CONNECT_TIMEOUT_SECONDS` | `10`                           | SSH connection timeout                    |
| `SPEC_LATHE_VM_COMMAND_TIMEOUT_MS`          | `60000`                        | Default remote command timeout            |
| `SPEC_LATHE_VM_HEALTH_COMMAND`              | `uname -s`                     | SSH health probe                          |
| `SPEC_LATHE_VM_HEALTH_ATTEMPTS`             | `30`                           | Health probe attempts after startup       |
| `SPEC_LATHE_VM_HEALTH_INTERVAL_MS`          | `2000`                         | Delay between health probes               |
| `SPEC_LATHE_VM_IDLE_STOP_MS`                | `900000`                       | Quiescent idle-stop timeout; `0` disables |

The default bind address is loopback-only. Use `tailscale serve` or another private Tailscale path for remote access. Do not expose the listener publicly.

## Inference validation

Run the capability benchmark against each configured role:

```bash
npm run benchmark:tensorfold -- --role planner --out benchmark-results/planner.json
npm run benchmark:tensorfold -- --role worker --out benchmark-results/worker.json
# Worker alias:
# npm run benchmark:worker -- --out benchmark-results/worker.json
```

The benchmark checks health, model discovery, basic chat, native structured JSON, tool calling, eight concurrent sessions, and token usage. The planner role reads `PLANNER_INFERENCE_*` (with legacy `TENSORFOLD_*` aliases); the worker role reads `WORKER_INFERENCE_*`. API keys are read from `.env` and are never written to the report. For the recommended split, benchmark the DeepSeek planner endpoint and the inferd `Qwen4-35B-A3B` worker endpoint separately before running live hardening and acceptance.

## Tart VM validation

On the Mac Studio, with the server stopped and the Tart VM configured in `.env`, reconcile the database against Tart and probe SSH health:

```bash
npm run vm:smoke
```

This does not start or stop the VM. To exercise the full start → health → stop cycle explicitly:

```bash
npm run vm:smoke -- --cycle
```

The server also reconciles the configured VM in the background on startup. A stopped VM is reported as stopped; Spec Lathe does not start it until execution needs it.

## Tests and checks

Unit and component tests:

```bash
npm test -- --run
npm run typecheck
npm run build
npm run format:check
```

Browser end-to-end tests use Playwright, a built UI, an in-memory SQLite database, and a local fake TensorFold server. Install Chromium once:

```bash
npm run test:e2e:install
```

Run the browser suite:

```bash
npm run test:e2e
```

Run everything, including E2E:

```bash
npm run test:all
```

The E2E suite starts two local servers:

- the fake OpenAI-compatible inference endpoint on port 4311
- Spec Lathe on port 4312 with a temporary in-memory database

The suite runs serially so projects and active-run state do not interfere. It covers project intake validation, repository access editing, the write-access credential gate, read-only verification errors without a VM, environment variable configuration without a VM, manual plan import, approval, stop, planner chat, plan drafting, and approval.

Tests are run locally. Live Tart/VM verification and browser E2E stay separate: E2E uses the fake inference server and in-memory database, while VM checks run on the Mac Studio.

Current coverage is focused on:

- plan schema and semantic validation
- template loading, roster construction, and planner invariants
- scheduler concurrency, dependencies, role matching, and failure propagation
- the API lifecycle from project creation through approval
- single-active-run enforcement
- OpenAI-compatible client protocol handling, typed errors, role-based configuration loading, worker-endpoint isolation, inference snapshot/versioning, and planner/worker client routing
- planner chat persistence, plan synthesis, JSON repair, and fail-closed behavior
- repository credential generation, access verification, and repository settings editing
- VM/environment/secret configuration, VM lifecycle controls, active-run edit freezes, secret storage over stdin, and redaction patterns/object-key hardening
- run-workspace provisioning, base-commit capture, idempotent reuse, and clone failure handling
- bounded repository inspection and planner context injection
- component behavior for roster setup, project intake, agent graph, planner chat, plan review, and repository credentials
- browser end-to-end behavior for project intake, repository settings, credential gating, plan import, planner chat, plan drafting, approval, and stop

## Agent templates

Templates are Markdown files with YAML frontmatter:

```markdown
---
key: worker
name: Worker
role: worker
description: Implements scoped changes.
locked: false
tools:
  - repo_read
  - repo_write
  - shell
permissions:
  - workspace.read
  - workspace.write
maxTurns: 80
---

System prompt goes here.
```

The planner is special:

- exactly one template with `role: planner` is required
- it must declare `locked: true`
- a run always receives exactly one planner instance
- it is not configurable through normal roster counts

A run snapshots the effective template content, hash, tools, permissions, and source path. Later changes to `agents/` do not silently mutate an existing run snapshot.

## Plan contract

The server accepts a plan with this shape:

```json
{
  "summary": "Short design summary",
  "designMarkdown": "# Design\n\nDetails...",
  "integrationPolicy": "auto-merge",
  "requirements": [
    {
      "id": "R-1",
      "title": "Requirement title",
      "source": "PRD section or source reference",
      "disposition": "planned"
    }
  ],
  "tasks": [
    {
      "id": "T-1",
      "title": "Task title",
      "description": "What to do",
      "role": "worker",
      "requirementIds": ["R-1"],
      "dependsOn": [],
      "acceptanceCriteria": ["Objective evidence"],
      "fileScopes": ["src/example"]
    }
  ]
}
```

`integrationPolicy` is `auto-merge` or `review`. Older payloads that omit it default to `auto-merge`, preserving the JSON import bridge. The planner derives the policy from the PRD, and the review UI shows it before approval.

The planner chat produces this artifact through the **Draft plan** action. A JSON import bridge remains available on planning and plan-review runs as a fallback for development and recovery. It uses the same validation and approval path as synthesized plans.

## Target repository and VM model

Execution targets an existing GitHub repository rather than a host-local path. Repository metadata, the per-run snapshot, deploy-key and PAT provisioning, `git ls-remote` access verification, run-workspace cloning, planner repository inspection, per-task worktrees, and deterministic task integration are implemented.

- `repoUrl` — GitHub remote URL
- `baseBranch` — branch to start from, default `main`
- `repoAccess` — `read` or `write`
- `credentialRef` — reference to a credential held in the VM, never the secret itself

The working clone, run workspace, branches, and worktrees live inside the local Tart VM. The host server stores repository metadata and the derived VM workspace path; it does not clone the repository itself.

Starting a run provisions `<VM workspace root>/runs/<runId>/repo` inside the guest. The clone is made into a temporary path and renamed into place only after success, so an interrupted clone does not look like a ready workspace. The base commit and clone status are recorded in `run_workspaces`. Failed workspaces are preserved and reported through the run event log.

Planner chat and plan synthesis include a read-only repository snapshot built from the run workspace: branch, status, recent commits, diff stat, bounded file list, test files, manifests, and README. The planner is told the inspection is bounded and must not claim to have read files outside it.

Spec Lathe will programmatically start and stop the Tart VM, wait for SSH health before provisioning, and reconcile VM state on server restart. The VM is preserved across stops; Spec Lathe will not delete the VM or workspaces automatically.

Private repositories and all write access require a repository credential stored in the VM. The initial credential model is one SSH deploy key per project, generated in the VM, with read-only or write access granted by the user on GitHub. Spec Lathe stores only the credential metadata and public key; the private key stays in the guest.

The credential flow is:

1. Generate the deploy key from the project’s **Repository access** panel.
2. Add the displayed public key to GitHub under **Settings → Deploy keys**. Enable write access only when the project has read-write access.
3. Click **Verify access**. Spec Lathe runs `git ls-remote --exit-code --heads` inside the VM and records the credential status.

HTTPS GitHub remotes are converted to the equivalent SSH remote for deploy-key verification. Write-access runs require a verified credential before a run can be created. The repository URL, base branch, and access level can be edited after project creation; changing any of them marks an existing credential as pending and requires re-verification. Editing is blocked while a run is active.

`git ls-remote` proves repository and branch access; write capability itself is enforced at the first push. Deploy keys do not support GitHub pull-request automation; a fine-grained token or GitHub App can replace them later.

The plan artifact will record an integration policy derived from the PRD:

- `auto-merge` — after tests and reviewer sign-off, merge the run branch into the base branch and push.
- `review` — push the run branch and stop for user review before merging.

`auto-merge` is the default when the PRD does not request review. The deterministic orchestrator owns task-branch merges, pushes, and the final merge; individual task agents do not push or merge. Force-push and branch deletion are prohibited, and branch protection is never bypassed.

## Key design choices

- **Planner proposes; the deterministic core schedules.** The planner may output tasks and priorities, but queueing, concurrency, retries, and state transitions live in the platform.
- **Chat is freeform; the plan artifact is structured.** Planner conversation is natural-language Markdown. Only the plan artifact and machine-consumed actions use JSON.
- **The planner is not configurable through the normal UI.** Only a direct file edit can violate the template invariant, and the loader rejects an unlocked or missing planner.
- **Plans are validated before storage.** A planner cannot bypass traceability, role availability, or dependency checks.
- **Structured output degrades explicitly.** Native `response_format` is preferred when advertised. Otherwise the planner uses prompt-validated JSON with bounded repair attempts and records the degradation in the event log.
- **Inference is role-based, not per-agent.** Deployment configuration selects one planner model/endpoint and one task-agent model/endpoint; workers, testers, reviewers, and context compaction share the task-agent role. There are no user-facing per-agent model overrides.
- **Configuration is snapshotted.** Roster, template, environment, and inference-role versions are frozen at run creation and versioned on stop/edit/resume.
- **One active run globally.** Draft runs can exist, but starting another run while one is active returns a conflict.
- **Execution happens in a local Tart VM.** Target repositories are cloned inside the VM, and Spec Lathe owns the VM lifecycle. The host keeps only repository metadata and workspace references.
- **Git writes follow the approved integration policy.** The deterministic orchestrator integrates task branches and performs pushes and merges. `auto-merge` is the default; a PRD can require a review branch. Force-push and branch deletion never happen automatically.
- **Permissions are advisory.** All agents are expected to share one VM and shell identity in v1. Agent permissions describe expected behavior, not a security boundary.
- **The user approves the design.** No execution should begin before explicit plan approval, and the user remains the final authority on completion.

## Project layout

```text
agents/                 Editable Markdown agent templates
src/shared/             Plan schemas, statuses, repository validation, shared API types
src/server/domain/      Plan validation, templates, roster, scheduler
src/server/inference/   OpenAI-compatible adapter (TensorFold/inferd), role config, and benchmark CLI
src/server/persistence/ SQLite schema and store
src/server/services/    Run lifecycle, approval, planner, repository credential, and workspace services
src/server/vm/          Tart lifecycle, command runner, SSH executor, and smoke CLI
src/server/routes.ts    Fastify API
src/client/             React operator UI
src/test/               Client test setup and Playwright E2E tests
playwright.config.ts    Browser E2E server and test configuration
```

## Next steps

1. **Role-based inference validation on the Mac Studio:** stand up `Qwen4-35B-A3B` on inferd as the worker endpoint alongside the `DeepSeek-V4.1-Flash-1214` planner endpoint, verify 512 GB memory co-residency with the Tart VM, benchmark both roles, and A/B worker task quality before making the split the acceptance default.
2. **Live hardening and acceptance:** crash/restart recovery, inference-outage recovery, 8-agent concurrency (at most seven task agents plus the idle planner), fresh role benchmarks, and the final end-to-end acceptance pass.
3. **Deployment and operations docs:** Tailscale-only serving, `launchd` packaging, workspace retention policy, and backup/recovery/architecture/security runbooks.
4. **Deferred v1 items:** plan-version diff review and broader per-agent resource-access configuration if needed.
