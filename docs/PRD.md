# Spec Lathe PRD

## Multi-Agent AI Development Orchestration Platform

**Status:** Draft for implementation
**Owner:** Single local operator
**Last updated:** 2026-12-06
**Source of truth:** This document

---

## 1. Overview

Spec Lathe is a locally hosted, multi-agent AI orchestration platform that plans, coordinates, and executes software development projects from user-provided Product Requirements Documents (PRDs).

The platform provides one centralized web interface for:

- configuring agent templates and rosters
- submitting PRDs and target repositories
- managing the shared development environment
- approving technical designs
- starting, stopping, and resuming execution
- observing agent activity, communication, tool use, and progress in real time

Spec Lathe is for one user. Remote access is private and occurs through Tailscale.

---

## 2. Goals

- Turn a Markdown PRD into a traceable technical design, task plan, and implementation.
- Preserve human control over requirements clarification, design approval, and final acceptance.
- Support both greenfield projects and existing repositories.
- Run up to eight agent instances concurrently, including exactly one planner.
- Keep agents, tasks, conversations, tool calls, and execution state durable across crashes, inference outages, and host restarts.
- Give the user full visibility into what agents are doing and why.
- Keep all development workloads inside a shared macOS guest VM, isolated from the Mac Studio host.
- Keep inference and orchestration local and private.

## 3. Non-goals for the initial release

- Multi-user accounts or per-project application authorization
- Public internet exposure
- Per-agent VM isolation
- Per-agent model selection or inference parameter overrides
- Enforced security isolation between agents sharing one VM and shell identity
- Automatic merging or pushing that bypasses the approved integration policy or repository branch protection
- Multiple concurrently executing projects

---

## 4. Infrastructure and inference

### 4.1 Host

The platform runs on a Mac Studio with:

- Apple M5 Ultra
- 36 CPU cores
- 80 GPU cores
- 512 GB unified memory
- Private inference endpoints: planner (`DeepSeek-V4.1-Flash-1214`, initially on TensorFold) and task agents (`Qwen4-35B-A3B` on inferd)
- Tailscale for remote access

### 4.2 Inference roles (TensorFold and inferd)

Spec Lathe uses private, OpenAI-compatible inference endpoints configured by deployment role:

- **Planner role:** planner chat, plan synthesis, and planner repository tools. Recommended model: `DeepSeek-V4.1-Flash-1214` on the existing TensorFold endpoint.
- **Task-agent role:** workers, testers, reviewers, and context summarization/compaction. Recommended model: `Qwen4-35B-A3B`, served by inferd on a second endpoint.

Requirements:

- OpenAI-compatible chat interface
- Tool calling
- Structured JSON output for machine-consumed artifacts where supported
- Token-usage reporting
- At least eight concurrent sessions at the engine/host level (Spec Lathe's product ceiling remains eight agents including the planner, so at most seven task agents run concurrently)
- Role-level deployment inference configuration; no user-facing per-agent model or inference-parameter overrides
- Distinct role endpoints must not share planner credentials implicitly
- Model/engine concurrency and memory co-residency (including the Tart VM) must be validated on the Mac Studio before relying on a multi-endpoint split

Native structured-output enforcement is preferred. If the served engine does not support it, Spec Lathe must use prompt-validated JSON with bounded repair attempts and expose the degraded mode. The planner's DeepSeek model currently uses the prompt fallback; worker models served by inferd can support strict structured output and tool calls, but plan synthesis remains on the planner role.

### 4.3 Benchmarking

Before relying on the endpoint for a new model or materially changed engine, benchmark it under representative concurrent workloads.

The benchmark must establish:

- practical throughput
- latency
- concurrency limits
- token-usage accuracy
- tool-calling behavior
- structured-output behavior
- failure modes and recovery behavior

---

## 5. Projects and PRDs

### 5.1 Project intake

Each project starts with:

- a user-provided Markdown PRD
- a target development workspace or repository
- optional existing implementation context
- project-specific agent configuration

The PRD is the source of truth. All planning, implementation, testing, and validation must be traceable to it.

### 5.2 Existing repositories

For existing repositories, the planner must:

- inspect the repository, current functionality, tests, and incomplete work
- compare the implementation against the PRD
- identify gaps
- plan only the necessary additions, modifications, and validation

### 5.3 Multiple projects

- The user may create and save multiple projects.
- Only one project may execute at a time across the Mac Studio.
- A second project cannot start or resume until the active project stops or completes.

---

## 6. Agent architecture

### 6.1 Templates

Agent personalities, responsibilities, permissions, tools, and behavioral instructions are defined by Markdown files in `agents/`.

Initial templates include:

- `planner.md`
- `worker.md`
- `reviewer.md`
- `researcher.md`
- `tester.md`
- `architect.md`

`agents/` is the authoritative source of truth.

The user must be able to:

- create and edit configurable agent templates through the web interface
- edit the Markdown files manually
- customize system prompts
- specify instance counts per project
- configure advisory permissions, tools, and resource access
- inspect agent status, responsibilities, conversations, tasks, tool calls, logs, and outputs

Web edits write directly to the corresponding Markdown files.

### 6.2 Planner

The planner is:

- mandatory
- exactly one per project
- immutable through the web interface and normal project configuration
- not user-chat-enabled except through the dedicated planner chat
- responsible for the full project lifecycle

The planner may be inspected but its prompt, model, tools, permissions, instance count, and orchestration authority cannot be edited through the UI.

Only direct manual modification of planner files or platform configuration can override its defaults. Such changes are unsupported and may break the system; the user accepts this risk.

The planner is responsible for:

- reading and analyzing the PRD
- inspecting the development workspace
- identifying ambiguous, incomplete, or conflicting requirements
- communicating with the user to resolve questions
- producing the technical design document
- producing the rollout and implementation plan
- mapping every PRD requirement to tasks, acceptance criteria, and evidence
- identifying dependencies and priorities
- delegating work to configured agents
- coordinating agent communication
- monitoring progress
- resolving blockers
- coordinating testing and review
- ensuring completion against the PRD

### 6.3 Agent instances

- A template may instantiate multiple independent agents.
- Each agent has a persistent identity, conversation history, execution context, and assigned responsibilities.
- Identity and history persist across stops, resumes, and restarts.
- The planner delegates tasks to configured agents; it does not dynamically create or retire agents during execution.
- Idle agents retain their identity and context.

### 6.4 Concurrency

- The global concurrency limit is eight agents, including the planner.
- Up to seven additional agents may run concurrently.
- The limit applies across the Mac Studio.
- Tasks that exceed available capacity are queued.
- The configured roster is fixed during active execution.

### 6.5 Agent configuration versioning

At the start of each run, Spec Lathe records a versioned snapshot of:

- effective agent templates
- instance counts
- communication topology
- tools
- permissions
- resource access
- project configuration
- inference configuration

Configuration cannot change during active execution.

The user must stop the project, make edits, and resume it. Each configuration change is versioned and associated with the resumed execution. Unchanged agent identities and histories are preserved.

Direct file edits must not silently alter an active run.

### 6.6 Context management

Agents must be able to compact their working context when necessary.

The orchestration layer must support:

- automatic summarization
- persistent working notes
- retrieval of relevant historical information

Original conversations and event records remain durably stored after context compaction.

---

## 7. Project lifecycle

### 7.1 Configuration

The user:

1. Uploads a Markdown PRD.
2. Selects or edits agent templates.
3. Specifies instance counts.
4. Defines permitted agent-to-agent communication connections.
5. Configures advisory permissions, tools, and resource access.
6. Provides development environment credentials and resources.
7. Starts the project.

### 7.2 Requirements analysis

The planner:

- analyzes the PRD
- inspects the workspace
- determines whether the project is greenfield or existing
- identifies clarification questions
- presents questions through the dedicated planner chat

The planner and user communicate until sufficient information exists to finalize the design.

### 7.3 Technical design and planning

The planner produces a design document containing:

- objectives and scope
- proposed architecture
- technology stack
- component specifications
- implementation requirements
- task breakdown and dependencies
- testing and validation strategy
- acceptance criteria
- rollout plan

Every PRD requirement must map to:

- implementation tasks, or
- verified existing functionality

Each requirement must have acceptance criteria and validation evidence.

The planner derives the definition of done from the PRD and clarifies ambiguities with the user.

### 7.4 Approval

The planner presents the design and rollout plan to the user.

Implementation must not begin until the user explicitly approves the design.

If the user requests revisions, the planner updates the design and submits it again.

### 7.5 Delegation and implementation

After approval, the planner:

- assigns tasks to configured agents
- determines task concurrency
- respects dependencies
- schedules review and testing
- manages available capacity
- never exceeds the global concurrency limit

Agents collaborate in the shared environment. They may communicate directly when the user has configured a corresponding connection.

Messages do not need to pass through the planner.

The orchestration layer must enforce the configured topology and record all exchanges.

### 7.6 Review and validation

- Agents write and execute automated tests throughout implementation.
- Reviewer agents assess implementation and test evidence against PRD-derived acceptance criteria.
- Reviewers provide structured sign-off or request remediation with explicit required changes.
- Deficiencies are delegated to appropriate agents for remediation.
- Remediation is bounded to at most four remediation cycles (initial review plus up to four reviewer `fail` → remediation → re-review rounds).
- After the fourth failed review, the planner either stops the run for human consultation or proceeds without auto-merge. The planner cannot override a failed review for auto-merge without explicit human approval.
- If something cannot be implemented, the planner completes all independent work it can, records the blocked requirements and unresolved issues, and stops the run for human consultation.
- Results are evaluated against both the technical design and the original PRD.

### 7.7 Completion

The planner presents:

- implementation results
- automated test evidence
- reviewer sign-off
- outstanding issues
- PR status, checks, comments, and integration result when applicable

The PRD defines project-specific completion criteria.

The planner records an integration policy derived from the PRD:

- `auto-merge` — after tests and reviewer sign-off, the orchestrator pushes the run branch, creates/updates a PR when required, merges the run branch into the base branch, and pushes.
- `review` — the orchestrator pushes the run branch, creates/updates a PR for human review, and stops for user action before merging.

The user approves the integration policy with the design. PR creation and handling are orchestrator-owned capabilities using the project's GitHub token; individual task agents do not push, merge, or create PRs directly. Force-push, remote branch deletion, and automatic deletion of integration/base branches are prohibited. Local task branch/worktree cleanup after successful merge is the only automatic branch deletion. Repository branch protection and PR rules are never bypassed.

Deployment is required only when specified or agreed with the user.

Reviewer sign-off establishes readiness for acceptance, but the user retains final authority to declare the project complete.

---

## 8. Shared development environment

### 8.1 Initial release

All agents share one macOS virtual machine hosted locally on the Mac Studio. Tart is the v1 virtualization provider.

Spec Lathe programmatically starts and stops the Tart VM. Users do not manage the VM lifecycle manually.

Per-agent isolated VMs are a future option.

The VM provides isolation between agent-generated workloads and the host operating system.

Spec Lathe is responsible for:

- VM provisioning
- VM configuration
- startup and shutdown
- health monitoring
- recovery

VM stop policy:

- start the VM programmatically before the first VM command
- stop on server shutdown, explicit user action, or after a configurable idle timeout (default 15 minutes; `0` disables idle stop) when execution is quiescent
- never stop while a VM command is in flight
- preserve the VM disk, workspaces, and worktrees across stops

VM snapshot policy for v1:

- do not take automatic per-run VM snapshots
- preserve the VM disk/workspaces/worktrees and rely on Git state plus startup reconciliation for recovery
- document a manual `tart clone` snapshot/restore procedure for risky work; automated snapshots are deferred

Repository clones, worktrees, and agent command execution live inside the VM. The Spec Lathe server remains on the host.

### 8.2 Environment configuration

The web interface must allow the user to configure:

- VM connection details
- login credentials
- development workspace paths
- repository remote URL, base branch, and read/write access
- repository credentials — fine-grained GitHub PAT for push/PR automation (Pull requests and Contents permissions), with optional deploy keys for Git-only access — stored in the VM and referenced rather than copied into application storage
- environment variables
- API keys and secrets
- available development tools
- external service access
- agent-specific advisory permissions

### 8.3 Workspace model

All agents share one development environment while maintaining independent conversational and task contexts.

The deterministic orchestrator clones the target GitHub repository into a run workspace inside the shared VM. It creates a run integration branch/worktree and one ephemeral **per-task topic branch/worktree** based on the current integration commit. There are no persistent per-agent worktrees; agent identity and conversation context persist independently.

Concurrent implementation work must use separate per-task Git worktrees and topic branches within the shared VM.

After a task branch is successfully merged into the run integration branch and evidence is captured, the orchestrator immediately removes the task worktree and deletes the local task branch. The integration branch stays until the run is accepted; remote branches are never deleted automatically. Failed or blocked task worktrees are preserved for inspection.

The orchestrator owns task-branch integration, pushes, merges, and PR creation/handling. Individual task agents do not push, merge, or create PRs directly; they request PR actions through structured tools or the plan. Orchestrator Git/PR operations are idempotent and reconciled after interruption.

The planner coordinates integration and conflict resolution through the plan and structured actions.

Worktrees provide workspace separation, not a security boundary.

### 8.4 Agent authority

Agents have full administrator permissions inside the macOS guest VM.

They may autonomously:

- install dependencies
- modify guest settings
- run development operations
- perform repository operations for which the user has provided access
- perform deployment operations required by the project

Normal guest-VM development operations do not require per-operation user approval.

Administrative authority does not extend to the Mac Studio host.

Host orchestration files, inference configuration, and host credentials must remain outside the guest's administrative reach.

Platform-level actions that cross the host boundary remain subject to Spec Lathe's safety policy and user approval.

### 8.5 Credentials

Credentials and secrets must be:

- securely managed
- redacted from visible agent conversations and execution logs

v1 repository credential policy:

- Public read-only repositories need no credential.
- Private repositories, write access, and PR automation use one fine-grained GitHub PAT per project stored in the VM and referenced by `credentialRef`; SQLite stores only credential metadata and reference, never the token.
- Minimum PAT permissions: Metadata read, Contents read/write, Pull requests read/write. Repository branch protection and PR rules are never bypassed.
- SSH deploy keys may remain supported for Git-only access, but cannot create or manage PRs. GitHub App support can replace PATs later.
- Tokens are passed to Git/GitHub tooling inside the VM without being written to logs, events, task evidence, or the repository.

The shared VM does not guarantee secret isolation between agents. Credentials available to the shared execution identity may be accessible to other agents.

---

## 9. Web interface

The web interface is the central configuration, control, and observability layer.

### 9.1 Project management

The user must be able to:

- create and save projects
- upload PRDs
- view and explicitly approve technical designs
- start, stop, and resume execution
- monitor overall progress
- inspect completed, pending, and blocked tasks

Stop must quiesce execution and preserve resumable state.

The interface must prevent a second project from executing concurrently.

### 9.2 Agent management

The user must be able to:

- create and edit configurable templates through the web interface
- customize system prompts
- configure instance counts
- assign advisory permissions
- manage tool access
- inspect agent status, responsibilities, conversations, tasks, tool calls, logs, and outputs

The planner may be inspected but not edited through the interface.

The user cannot directly message, redirect, interrupt, terminate, or restart an individual agent during execution.

Project configuration edits are available only while execution is stopped.

No per-agent model or inference-parameter controls are exposed.

### 9.3 Development environment management

The user must be able to configure and monitor:

- VM lifecycle and health
- authentication credentials
- development tools
- workspace locations
- repository access
- environment variables
- secrets

### 9.4 Planner chat

A dedicated chat interface connects the user and the planner.

It supports:

- requirements clarification
- design discussion
- implementation decisions
- additional context
- blocker resolution
- design approval

The planner is the only agent the user communicates with directly.

During autonomous implementation, the user must stop execution before giving further instructions through the planner, then may resume.

Planner clarification and design approval are explicit human-input stages.

Blocking planner questions are unavoidable but must be minimized: the planner first uses the PRD and bounded repository inspection, asks only when an answer materially changes architecture, scope, or acceptance criteria, and batches questions with recorded non-blocking assumptions. A blocking question sets the run to `awaiting_answers`; plan approval/execution is blocked until it is resolved or explicitly overridden by the user.

### 9.5 Agent graph

The web interface must show a dynamic, interactive graph.

- A node represents an individual agent instance.
- An edge represents a user-configured permitted communication relationship.
- The graph distinguishes configured connections from actual message activity.
- Edges visually indicate real-time communication.

Nodes should display:

- agent name
- personality
- current status
- assigned task
- current activity

Selecting an agent node must expose:

- conversation history
- assigned tasks
- tool calls
- execution logs
- generated outputs

Selecting an edge must expose messages exchanged between the corresponding agents.

The graph must update as agents are activated, assigned work, communicate, complete tasks, or become blocked.

### 9.6 Observability

The platform must expose:

- agent-to-agent conversations
- agent-to-user conversations
- LLM requests and responses
- tool calls and results
- terminal commands and outputs
- file creation and modifications
- task assignments and status changes
- errors and blockers
- token consumption (observability only; v1 has no token/time budgets)
- inference performance metrics
- PR status, checks, comments, reviews, and merge outcomes
- historical project activity

Live UI updates use Server-Sent Events (SSE) for server-to-browser event streaming with `after` sequence replay; REST handles user commands. WebSocket is deferred unless bidirectional real-time needs emerge.

---

## 10. Persistence and recovery

Spec Lathe must durably persist:

- project configuration versions
- PRDs
- design documents and approvals
- agent identities
- complete conversation histories
- agent messages
- task assignments
- tool calls and results
- execution logs
- artifacts
- context-compaction records
- execution checkpoints

State must survive:

- application crashes
- inference outages
- host restarts

Recovery must:

- restore project and agent contexts
- avoid losing committed progress
- reconcile interrupted operations before retrying
- prevent duplicate external side effects, including pushes, merges, and PR create/update/merge operations, where possible

v1 does not take automatic VM snapshots. The VM disk, workspaces, and worktrees persist across stops; Git state, idempotent Git/PR operation records, and startup reconciliation are the primary recovery mechanisms. A manual `tart clone` snapshot/restore procedure is required for backup and must be documented.

Persistence remains subject to credential redaction.

---

## 11. Security

- All remote access occurs through Tailscale.
- All inference endpoints (planner and worker, TensorFold and inferd) remain private.
- The platform is single-user.
- Multi-user accounts and per-project authorization are outside the initial scope.
- Tailscale provides network access control, not application-level authorization or secret isolation.
- Agent development workloads execute in the shared macOS guest VM, not on the host.
- Configurable agents support advisory access policies for tools, credentials, and external resources.
- Advisory policies are not enforced inter-agent security isolation.
- Sensitive credentials, including fine-grained GitHub PATs, are stored only in the VM (or host `.env` for platform inference) and redacted from logs, events, conversations, and task evidence; SQLite stores only credential references and non-secret metadata.
- The global eight-agent concurrency limit must be enforced.
- The platform must maintain an auditable history of agent actions and communications.
- Agents have administrator authority inside the guest, not on the host.
- Host orchestration files, inference configuration, and host credentials must remain outside guest administrative reach.

---

## 12. Non-functional requirements

- Local-first operation.
- Lightweight platform overhead outside inference and development workloads.
- Modular, reusable agent templates.
- Minimal human intervention during autonomous implementation, with explicit gates for clarification and design approval.
- High observability and traceability.
- Durable state and crash-safe recovery.
- Resource-aware scheduling within the eight-agent limit.
- Extensibility for new agent types, tools, and capabilities.
- No mandated web framework, orchestration framework, database, virtualization provider, or communication protocol.
- Startup and recovery must be deterministic and auditable.

---

## 13. Acceptance criteria

The initial release is accepted when:

1. A user can create a project from a PRD and an existing GitHub repository.
2. Greenfield and existing-repository projects are both supported.
3. The user can configure agent templates, counts, tools, advisory permissions, and communication topology.
4. The planner can chat with the user, produce a design, and map every requirement to tasks and evidence.
5. Execution cannot begin before explicit design approval.
6. Up to eight agents, including exactly one planner, can execute concurrently without exceeding the limit.
7. Concurrent implementation uses separate per-task topic branches and worktrees; local task branches/worktrees are cleaned up immediately after successful merge and evidence capture, while failed/blocked worktrees are preserved.
8. Agents can communicate only over user-configured connections, and all messages are recorded.
9. Execution can be stopped and resumed without losing committed progress.
10. State survives application crashes, inference outages, and host restarts.
11. Interrupted operations, including pushes, merges, and PR operations, are reconciled and duplicate external side effects are prevented where possible.
12. The user can inspect tasks, agent histories, messages, tool calls, logs, diffs, tests, usage, errors, and PR status via REST and SSE-updated UI.
13. Reviewer and tester evidence gates prevent unsupported completion; remediation is bounded to four rounds, and unimplementable/blocked work stops for human consultation.
14. The user retains final authority to declare a project complete.
15. Credentials, including fine-grained GitHub PATs, are redacted and host credentials remain inaccessible to the guest.
16. Remote access is Tailscale-only.
17. Planner and worker inference capabilities are benchmarked before reliance on a new model, role split, or engine configuration.
18. Plan artifacts remain structured and traceable even when native structured output is unavailable.
19. The user can grant repository access as read-only or read-write; repository credentials (fine-grained PAT or optional deploy key) are held in the VM rather than application storage.
20. The approved integration policy is respected: auto-merge after tests and reviewer sign-off, or a pushed review branch/PR that waits for user action. PR creation and handling are orchestrator-owned. Force-push, remote branch deletion, and integration/base branch deletion never occur automatically; local merged-task cleanup is the only automatic branch deletion, and branch protection/PR rules are never bypassed.
21. Spec Lathe starts and stops the Tart VM programmatically, waits for VM health before provisioning, recovers VM state after server restart, stops after configurable idle timeout when quiescent, never stops mid-command, and uses manual snapshots rather than automatic per-run snapshots in v1.

---

## 14. Known capability gaps and implementation notes

These notes reflect the current implementation and benchmark state; they do not reduce the product requirements.

- Planner chat, bounded read-only repository inspection, tool-driven read-only planner file inspection (`repo_list`, `repo_read`, `repo_search`), structured blocking-question `awaiting_answers` handling with explicit answers/overrides, and separate plan synthesis are implemented; planner chat and plan synthesis are live-validated against TensorFold.
- Role-based inference configuration is implemented: separate planner and task-agent OpenAI-compatible clients (`PLANNER_INFERENCE_*` with legacy `TENSORFOLD_*` aliases; `WORKER_INFERENCE_*` with planner fallback when no worker endpoint is set), worker API-key isolation, resolved model discovery in versioned snapshots with outage preservation, role-specific URL validation, injected-client env isolation, inference details in configuration history API/UI and audit events, and role-aware benchmark CLI. Live Mac Studio bring-up validated memory co-residency and role benchmarks for `DeepSeek-V4.1-Flash-1214` (TensorFold, 6/7 checks; strict structured JSON expected unsupported) plus `qwen4-35b-a3b` (`UD-IQ4_XS` GGUF + `q4-dflash-inco`, inferd 0.8.1, 7/7 checks). Temporary-database live smokes passed planner tools/chat, `SIGKILL` crash/restart reconciliation, bounded worker-outage pause behavior, 7 concurrent task agents at the 8-agent ceiling, and worker/tester/reviewer completion gates (integration blocked only by the read-only smoke repo). Representative-task quality A/B and write/PAT end-to-end acceptance remain pending.
- Context management is implemented: token-based context sizing, automatic task/planner context compaction with durable `context_compactions` records and `context.compacted` events, persisted original conversations/tool results, persistent `working_notes` with `context_note`/`context_recall` tools, automatic note injection into prompts, redacted historical retrieval, and API/UI exposure.
- Tart VM lifecycle, programmatic start/stop, SSH execution, quiescent idle-stop enforcement, command activity leases, graceful shutdown, manual `tart clone` snapshot/restore documentation, repository deploy-key generation/verification, fine-grained PAT storage/verification, run-workspace cloning, and bounded planner inspection are implemented and unit/smoke-tested (PAT storage/verification and finalization are unit-tested; live GitHub-backed validation remains).
- Durable execution tables, task materialization, per-task worktrees/topic branches, the one-task agent runtime and real tool loop, persisted scheduler dispatch/retries, deterministic task-branch integration, immediate merged-task worktree/local-branch cleanup, tester/reviewer completion contracts, the completion gate, bounded four-round reviewer remediation with human-consultation fallback, an explicit post-exhaustion human decision to proceed without auto-merge (commit atomically with its audit event, move waiting runs back to approved so execution can be started explicitly, expose the forced review policy, and keep auto-merge disabled), orchestrator-owned PAT-authenticated push/PR creation/update/feedback/merge finalization with idempotent Git/PR side-effect records and remote-state recovery, PR feedback remediation (failing checks, change-requested reviews, and actionable comments converted into deduplicated bounded `pr_remediation` tasks with scheduler execution continuation, retry-finalization execution restart, and bounded exhaustion blocking), startup reconciliation, redacted execution observability persistence with SSE streaming and task-board/agent-history UI, the deterministic final run report with explicit completion acceptance (including task attempts/evidence/diff viewers and full PR checks/comments/reviews), recovery/cleanup controls (durable confirmations for preserved failed/blocked worktree cleanup and explicit blocked-integration retry), agent template editing (validated create/update APIs, atomic Markdown writes, planner/locked-template inspection-only, and UI editor forms), configuration versioning/stop-edit-resume migration (versioned effective snapshots, staged roster edits while draft/stopped, frozen template edits during active runs, identity/history preservation, retired removed slots, and configuration history UI), VM/environment/secrets configuration with broader secret-redaction hardening (migration 10 environment tables, VM status/lifecycle controls, non-secret variables, VM-stored chmod-600 secret files written over stdin with metadata-only SQLite rows, active-run edit freezes, injected agent command environment, environment configuration in run snapshots, environment UI, and expanded recursive redaction patterns/object keys/tool outputs/errors/logs), and agent-to-agent messaging with editable/enforced communication topology (migration 12 `agent_messages`, versioned directed roster-slot edges frozen while active, `agent_message` tool enforcement in runtime and planner, redacted persistence and delivery into recipient contexts, message API/history/observability, live configured-vs-active graph edges with edge transcripts, and topology editor UI) are implemented.
- A live TensorFold/Tart smoke passed for one small plan on `DeepSeek-V4.1-Flash-1214`: planner inspection/synthesis, worker/tester/reviewer execution, evidence, reviewer pass, integration merge, completion gate, and usage accounting. Inference tool names use underscore form because TensorFold rejects dotted function names; legacy dotted template tool names are normalized.
- Not yet implemented:
  - Tailscale/launchd deployment automation and browser editing of host-local VM connection settings (VM connection details intentionally remain host-local `.env` settings shown read-only)
  - live GitHub-backed crash/restart, inference-outage, 8-agent concurrency, and protected-branch end-to-end tests
- The current planner model does not support native `response_format` or forced tool choice.
  - Tool calling is verified with `tool_choice: "auto"`.
  - Plan artifacts use prompt-validated JSON with bounded repair attempts.
  - Degraded mode must remain visible.
  - Worker models served by inferd can support strict structured output and tool calls; plan synthesis still uses the planner role.
- Current inference defaults are:
  - `PLANNER_INFERENCE_MAX_TOKENS=16384` (legacy `TENSORFOLD_MAX_TOKENS`)
  - `PLANNER_INFERENCE_TIMEOUT_MS=300000` (legacy `TENSORFOLD_TIMEOUT_MS`)
  - `WORKER_INFERENCE_MAX_TOKENS` and `WORKER_INFERENCE_TIMEOUT_MS` default to the planner values
- The latest recorded capability benchmarks passed 6 of 7 checks on the DeepSeek planner (only native structured JSON failed, as expected) and 7 of 7 on the inferd Qwen4 worker (including strict structured JSON, tool calling, and 8 concurrent sessions). Full role benchmarks should be repeated before relying on a new model/engine configuration; the current live smoke covers one small execution only.
- The repository now implements a substantial part of the execution platform, but the gaps above mean the v1 acceptance criteria are not yet fully met.

---

## 15. Resolved open decisions

All previous open decisions are resolved:

1. **Worktree granularity:** one ephemeral topic branch/worktree per task, plus one run integration branch/worktree. No persistent per-agent worktrees; agent identity/context persist in SQLite.
2. **Reviewer escalation and remediation limits:** at most four remediation cycles after initial review. After the fourth failed review, the planner stops for human consultation or proceeds without auto-merge; it cannot override a failed review for auto-merge. Unimplementable work is recorded, independent tasks continue, then the run stops for human consultation.
3. **Blocking planner questions:** minimize and batch; ask only when an answer materially changes architecture, scope, or acceptance criteria; record non-blocking assumptions. Blocking questions set `awaiting_answers` and block plan approval/execution until answered or explicitly overridden.
4. **Budgets:** no per-run or per-task token/time budgets in v1. Usage remains observable; template `maxTurns` and provider request timeouts remain safety bounds.
5. **Worktree retention and cleanup:** after successful task merge and evidence capture, remove the task worktree and delete the local task branch immediately. Preserve failed/blocked worktrees until explicit confirmation. Remote branch deletion, integration/base branch deletion, and force-push are prohibited.
6. **Credentials:** fine-grained GitHub PAT per project stored in the VM and referenced by `credentialRef`; SQLite stores no secret. Minimum permissions: Metadata read, Contents read/write, Pull requests read/write. Deploy keys may remain for Git-only access; GitHub App can replace PAT later.
7. **GitHub PR automation:** required and orchestrator-owned. The orchestrator creates/updates/handles PRs, checks, comments, reviews, and merges under the approved integration policy; individual task agents do not push, merge, or create PRs directly.
8. **VM snapshot and recovery policy:** no automatic per-run VM snapshots in v1; preserve VM disk/workspaces/worktrees, rely on Git state plus startup reconciliation, and document a manual `tart clone` snapshot/restore procedure.
9. **VM stop policy:** start programmatically before the first VM command; stop on server shutdown, explicit stop, or after a configurable idle timeout (default 15 minutes; `0` disables) when quiescent; never stop while a VM command is in flight.
10. **Real-time transport:** SSE for server-to-browser event streaming with sequence replay; REST for commands. WebSocket is deferred unless bidirectional real-time needs emerge.

The remaining VM deployment configuration items are the VM name/image, SSH user and key, workspace root, and idle timeout value.
