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
- TensorFold inference engine
- Tailscale for remote access

### 4.2 TensorFold

TensorFold provides one private inference endpoint used by all agents.

Requirements:

- OpenAI-compatible chat interface
- Tool calling
- Structured JSON output for machine-consumed artifacts
- Token-usage reporting
- At least eight concurrent sessions
- One common standard inference configuration for every agent
- No user-facing per-agent model or inference-parameter overrides

Native structured-output enforcement is preferred. If the served engine does not support it, Spec Lathe must use prompt-validated JSON with bounded repair attempts and expose the degraded mode.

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
- Reviewers provide sign-off or request remediation.
- Deficiencies are delegated to appropriate agents for remediation.
- Results are evaluated against both the technical design and the original PRD.

The precise reviewer approval and escalation workflow remains to be defined.

### 7.7 Completion

The planner presents:

- implementation results
- automated test evidence
- reviewer sign-off
- outstanding issues

The PRD defines project-specific completion criteria.

The planner records an integration policy derived from the PRD:

- `auto-merge` — after tests and reviewer sign-off, merge the run branch into the base branch and push.
- `review` — push the run branch and stop for user review before merging.

The user approves the integration policy with the design. Force-push and branch deletion are prohibited. Repository branch protection is never bypassed.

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
- snapshots and recovery

Repository clones, worktrees, and agent command execution live inside the VM. The Spec Lathe server remains on the host.

### 8.2 Environment configuration

The web interface must allow the user to configure:

- VM connection details
- login credentials
- development workspace paths
- repository remote URL, base branch, and read/write access
- repository credentials, stored in the VM and referenced rather than copied into application storage
- environment variables
- API keys and secrets
- available development tools
- external service access
- agent-specific advisory permissions

### 8.3 Workspace model

All agents share one development environment while maintaining independent conversational and task contexts.

The deterministic orchestrator clones the target GitHub repository into a run workspace inside the shared VM. It creates a run integration branch and one worktree/branch per task.

Concurrent implementation work must use separate Git worktrees and branches within the shared VM.

The orchestrator owns task-branch integration and the final push or merge. Individual task agents do not push or merge.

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
- token consumption
- inference performance metrics
- historical project activity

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
- prevent duplicate external side effects where possible

Persistence remains subject to credential redaction.

---

## 11. Security

- All remote access occurs through Tailscale.
- The TensorFold endpoint remains private.
- The platform is single-user.
- Multi-user accounts and per-project authorization are outside the initial scope.
- Tailscale provides network access control, not application-level authorization or secret isolation.
- Agent development workloads execute in the shared macOS guest VM, not on the host.
- Configurable agents support advisory access policies for tools, credentials, and external resources.
- Advisory policies are not enforced inter-agent security isolation.
- Sensitive credentials must be stored securely and redacted from logs.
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
7. Concurrent implementation uses separate Git worktrees and branches.
8. Agents can communicate only over user-configured connections, and all messages are recorded.
9. Execution can be stopped and resumed without losing committed progress.
10. State survives application crashes, inference outages, and host restarts.
11. Interrupted operations are reconciled and duplicate external side effects are prevented where possible.
12. The user can inspect tasks, agent histories, messages, tool calls, logs, diffs, tests, usage, and errors.
13. Reviewer and tester evidence gates prevent unsupported completion.
14. The user retains final authority to declare a project complete.
15. Credentials are redacted and host credentials remain inaccessible to the guest.
16. Remote access is Tailscale-only.
17. TensorFold capabilities are benchmarked before reliance on a new model or engine configuration.
18. Plan artifacts remain structured and traceable even when native structured output is unavailable.
19. The user can grant repository access as read-only or read-write, and credentials are held in the VM rather than application storage.
20. The approved integration policy is respected: auto-merge after tests and reviewer sign-off, or a pushed review branch that waits for user action. Force-push and branch deletion never occur automatically, and branch protection is never bypassed.
21. Spec Lathe starts and stops the Tart VM programmatically, waits for VM health before provisioning, and recovers VM state after a server restart without manual VM management.

---

## 14. Known capability gaps and implementation notes

These notes reflect the current implementation and benchmark state; they do not reduce the product requirements.

- Planner chat and separate plan synthesis are implemented and have been validated end-to-end against the live TensorFold endpoint.
- Execution runtime, worktree management, push/merge automation, agent tool loops, and the live agent graph are not yet implemented.
- Tart VM lifecycle and SSH access are implemented and smoke-tested. Repository deploy-key generation, `git ls-remote` access verification, run-workspace cloning, and bounded read-only planner repository inspection are implemented; tool-driven file inspection and write-path verification remain.
- The current served model does not support native `response_format` or forced tool choice.
  - Tool calling is verified with `tool_choice: "auto"`.
  - Plan artifacts use prompt-validated JSON with bounded repair attempts.
  - Degraded mode must remain visible.
- Current inference defaults are:
  - `TENSORFOLD_MAX_TOKENS=16384`
  - `TENSORFOLD_TIMEOUT_MS=300000`
- The latest capability benchmark passed 6 of 7 checks; the only failure was native structured JSON.
- The current repository provides the control plane and planner path, not the full execution platform described in this PRD.

---

## 15. Open decisions

1. Worktree granularity: per task or per agent. Recommended: per task, with a run integration branch.
2. Reviewer escalation and remediation limits.
3. Whether blocking planner questions set an explicit `awaiting_answers` state.
4. Per-run and per-task token and time budgets.
5. Worktree retention and cleanup policy.
6. Credential storage: per-project SSH deploy keys versus a fine-grained token or GitHub App in the VM.
7. GitHub pull-request automation. Deploy keys cover clone, push, and merge but not PR creation.
8. VM snapshot and recovery policy for the local Tart guest.
9. VM stop policy: after each run, after an idle timeout, or only on server shutdown. The lifecycle itself is decided; Spec Lathe starts and stops the VM programmatically.
10. Real-time transport: SSE or WebSocket.
