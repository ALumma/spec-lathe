# AGENTS.md

This repository is Spec Lathe, a local-first, single-user multi-agent software workbench.

## Git and user control

- **Never run git commands yourself. Always give the user the exact commands to run.**
- Only inspect git state when the user explicitly asks you to check it.
- Do not commit, push, merge, create pull requests, delete branches, or rewrite history.
- Do not take irreversible actions without explicit confirmation. This includes push, merge, delete, and paid inference calls.
- Use topic branches for future work. Do not commit directly to `main`.
- Give concise, copy-pasteable commands and wait for the user to run them.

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
- Tests: Vitest. Use `app.inject()` for Fastify API tests.
- Formatting: Prettier.
- Before declaring work complete, run:

```bash
npm run typecheck
npm test -- --run
npm run build
```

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
- Avoid duplicate side effects on retries.
- Store the TensorFold API key only in `.env`. The user considers it safe and does not want it rotated.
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
- The currently served TensorFold model does not support native structured output or forced tool choice. The prompt fallback is the normal path.

## Inference

- Use the OpenAI-compatible TensorFold adapter with:
  - automatic model discovery
  - structured output support when available
  - tool calling
  - token-usage accounting
  - typed errors
- Benchmark TensorFold before relying on new runtime capabilities.
- Reasoning models need generous output and timeout budgets. Current defaults are `TENSORFOLD_MAX_TOKENS=16384` and `TENSORFOLD_TIMEOUT_MS=300000`.
- Do not hide truncated or degraded inference results.

## Safety and tool use

- Use checkpoint-based tool-use guardrails.
- Do not impose a low fixed tool-call cap.
- Stop and ask after repeated failures or when a step becomes irreversible.
- Confirm before paid inference calls, pushes, merges, deletes, or other irreversible actions.
- Prefer read-only investigation before modifying files.
- Do not discard or overwrite unfamiliar user work.
