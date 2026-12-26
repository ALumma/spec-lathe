# AGENTS.md

This repository is Spec Lathe, a local-first, single-user multi-agent software workbench.

## Git and user control

- **Only two branches should be active at a time: `main` and the current topic branch.** Do not create additional topic or fix branches.
- If there is no existing topic branch, create and switch to one yourself (`git switch -c <type>/<short-name>`), unless the user explicitly says to use the current branch.
- **All follow-up requests, review fixes, and documentation updates belong on the same current topic branch as the original work.** Do not create a separate branch for follow-ups; continue on the existing topic branch.
- **Do not commit, push, merge, create pull requests, delete branches, or rewrite history yourself.** Give the user the exact commands to run for those operations.
- Only inspect git state when the user explicitly asks, except for the branch switch needed to start work.
- Do not take irreversible actions without explicit confirmation. This includes push, merge, delete, and paid inference calls.
- Never commit directly to `main`.
- Give concise, copy-pasteable commands and wait for the user to run them for Git operations you do not perform yourself. When providing commit commands, include the corresponding push command too.

## Communication

- Be concise and direct.
- Prefer concrete changes and commands over long explanations.
- State assumptions and unresolved risks explicitly.
- Do not claim work is complete without running the relevant checks.

## Stack and conventions

- Server: Fastify + TypeScript.
- Client: React + Vite.
- Persistence: SQLite.
- Validation: Zod.
- Tests: Vitest for server and component tests. Use `app.inject()` for Fastify API tests. Use Playwright for browser end-to-end tests.
- Formatting: Prettier.
- Install the Playwright browser once per machine with `npm run test:e2e:install`.
- Before declaring work complete, run:

```bash
npm run typecheck
npm test -- --run
npm run build
npm run test:e2e
npm run format:check
```

- `npm run test:all` runs the same suite in one command.

- Keep changes consistent with the existing structure, naming, and style.
- Do not add dependencies unless they are clearly necessary.

## Product constraints

- Single-user v1 with exactly one active project run.
- At most eight concurrent agents, including exactly one mandatory, locked planner.
- The planner is the only agent the user chats with.
- The planner proposes work; the deterministic scheduler owns queueing, concurrency, retries, and state.
- The user must approve the design before execution.
- The user must stop execution before giving the planner further instructions.
- State must survive crashes, inference outages, and host restarts.
- Avoid duplicate side effects on retries, including Git pushes and merges.
- Target repositories are existing GitHub remotes. Agents clone them inside the local Tart VM; the host does not hold a working copy.
- Spec Lathe programmatically starts and stops the Tart VM. Users do not manage the VM lifecycle manually.
- Development may happen on a laptop without Tart. Live Tart and SSH verification runs on the Mac Studio execution host; move code there through Git, and keep `.env`, VM images, and worktrees host-local.
- Repository access is granted per project as read-only or read-write. Credentials stay in the VM and are referenced, not stored in the application database.
- The deterministic orchestrator may push and merge automatically under the approved integration policy. Individual task agents do not push or merge.
- The PRD may require a review branch; the planner records the integration policy in the plan artifact, and the user approves it with the design.
- Force-push and automatic branch deletion are prohibited. Branch protection is never bypassed.
- Store inference API keys (TensorFold and inferd) only in `.env`. The user considers the TensorFold API key safe and does not want it rotated.
- Treat `.env` as gitignored and never write secrets into tracked files, logs, reports, or commits.

## Agent and plan design

- Agent templates live in `agents/` as Markdown files.
- Runs snapshot their effective configuration.
- Configuration is frozen during execution.
- Permissions are advisory, not a security boundary.
- Agents share one macOS VM and use separate Git worktrees and branches.
- Planner chat is freeform Markdown.
- Structured JSON is required only for the plan artifact and machine-consumed agent actions.
- Keep the JSON plan-import bridge available as a fallback.
- Plan synthesis should prefer native structured output when the model advertises support.
- Otherwise use prompt-validated JSON with bounded repair attempts and make the degraded mode visible.
- The currently served planner TensorFold model does not support native structured output or forced tool choice. The prompt fallback is the normal path.

## Inference

- Use the OpenAI-compatible adapter (TensorFold and inferd) with:
  - automatic model discovery
  - structured output support when available
  - tool calling
  - token-usage accounting
  - typed errors
- Inference is configured by deployment role: planner (`PLANNER_INFERENCE_*`, legacy `TENSORFOLD_*` aliases) uses `DeepSeek-V4.1-Flash-1214`; task agents and context compaction (`WORKER_INFERENCE_*`) use `Qwen4-35B-A3B`, preferably on inferd. Leaving `WORKER_INFERENCE_BASE_URL` unset preserves the single-endpoint behavior.
- Keep planner and worker clients separate; do not expose user-facing per-agent model overrides.
- Benchmark each inference role before relying on new runtime capabilities (including worker quality, not just decode speed).
- Reasoning models need generous output and timeout budgets. Current defaults are `PLANNER_INFERENCE_MAX_TOKENS=16384` and `PLANNER_INFERENCE_TIMEOUT_MS=300000` (legacy `TENSORFOLD_*` aliases; worker defaults to planner values unless overridden).
- Do not hide truncated or degraded inference results.

## Safety and tool use

- Use checkpoint-based tool-use guardrails.
- Do not impose a low fixed tool-call cap.
- Stop and ask after repeated failures or when a step becomes irreversible.
- As the coding agent, confirm before paid inference calls, pushes, merges, deletes, or other irreversible actions.
- Spec Lathe's product runtime may push and merge automatically only under the approved integration policy. Product-side force-push and branch deletion remain prohibited.
- Prefer read-only investigation before modifying files.
- Do not discard or overwrite unfamiliar user work.
