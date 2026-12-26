# Mac Studio execution host

The Mac Studio is the only machine that runs the Tart VM. Development laptops stay Tart-free and use fake command runners in the unit tests.

## 1. Move the repository with Git

Clone once:

```bash
git clone git@github.com:ALumma/spec-lathe.git
cd spec-lathe
npm ci
```

Later updates:

```bash
git fetch origin
git switch main
git pull --ff-only
npm ci
```

Do not copy `.env`, `data/`, VM images, worktrees, or target-repository clones through Git.

## 2. Install Tart and create the base VM

Install Tart using the current official instructions:

- <https://tart.run/quick-start/>

Verify the binary:

```bash
tart --version
```

Clone a macOS base image. This is a large download and needs a stable network connection:

```bash
tart clone ghcr.io/cirruslabs/macos-tahoe-base:latest spec-lathe-base
tart set spec-lathe-base --cpu 8 --memory 16384 --disk-size 100
```

Start it once for guest setup:

```bash
tart run spec-lathe-base --no-graphics
```

In another terminal, resolve the guest address:

```bash
tart ip spec-lathe-base --wait 120
```

Enable Remote Login in the guest if it is not already enabled. The official Cirrus base images use the guest account `admin` with password `admin` until you change it.

Generate a dedicated host key and install its public half:

```bash
ssh-keygen -t ed25519 -f ~/.ssh/spec-lathe -C spec-lathe-mac-studio
cat ~/.ssh/spec-lathe.pub | ssh admin@<guest-ip> \
  'mkdir -p ~/.ssh && chmod 700 ~/.ssh && cat >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys'
ssh -i ~/.ssh/spec-lathe admin@<guest-ip> 'uname -s'
```

The first `ssh` command prompts for the guest password. After that the key should work without a password.

Verify the guest has the tools needed for deploy-key generation and repository access:

```bash
ssh -i ~/.ssh/spec-lathe admin@<guest-ip> 'command -v git ssh-keygen && git --version'
```

If `git` is missing, install the Xcode Command Line Tools in the guest or install Git with Homebrew.

Stop the VM when guest setup is done:

```bash
tart stop spec-lathe-base
```

Spec Lathe preserves the VM disk. It never deletes the VM or workspaces automatically.

## 3. Configure `.env`

Create the file directly on the Mac Studio:

```bash
cp .env.example .env
```

Set at least:

```dotenv
SPEC_LATHE_TART_VM_NAME=spec-lathe-base
SPEC_LATHE_TART_BIN=/opt/homebrew/bin/tart
SPEC_LATHE_VM_SSH_USER=admin
SPEC_LATHE_VM_SSH_KEY_PATH=~/.ssh/spec-lathe
SPEC_LATHE_VM_SSH_KNOWN_HOSTS_PATH=~/.ssh/spec-lathe-known_hosts
SPEC_LATHE_VM_WORKSPACE_ROOT=/Users/admin/spec-lathe
```

Also configure the inference endpoints. Keep `.env` gitignored.

The first SSH connection trust-on-first-use writes the guest key to the dedicated known-hosts file. Later connections reject a changed host key.

### 3.1 Role-based inference: planner and worker endpoints

Spec Lathe configures inference by role:

- **Planner role** (`PLANNER_INFERENCE_*`, legacy `TENSORFOLD_*` aliases accepted): planner chat, plan synthesis, and planner repository tools. Recommended model: `DeepSeek-V4.1-Flash-1214` on the existing TensorFold endpoint at `http://127.0.0.1:8080/v1`.
- **Worker role** (`WORKER_INFERENCE_*`): workers, testers, reviewers, and context summarization/compaction. Recommended model: `Qwen4-35B-A3B` served by inferd on a second OpenAI-compatible endpoint, for example `http://127.0.0.1:8300/v1`.

Example `.env` for the split topology:

```dotenv
PLANNER_INFERENCE_BASE_URL=http://127.0.0.1:8080/v1
PLANNER_INFERENCE_MODEL=
PLANNER_INFERENCE_API_KEY=
PLANNER_INFERENCE_TIMEOUT_MS=300000
PLANNER_INFERENCE_MAX_TOKENS=16384

WORKER_INFERENCE_BASE_URL=http://127.0.0.1:8300/v1
WORKER_INFERENCE_MODEL=
WORKER_INFERENCE_API_KEY=
WORKER_INFERENCE_TIMEOUT_MS=300000
WORKER_INFERENCE_MAX_TOKENS=16384
```

Set `PLANNER_INFERENCE_MODEL` and `WORKER_INFERENCE_MODEL` explicitly for predictable versioned role configuration. Leaving them empty uses the first model listed by that endpoint: the resolved model ID is recorded in the run snapshot when the endpoint answers, failed discovery is shown as unresolved, and resuming during an outage preserves the last discovered model only when the role endpoint is unchanged. Leaving `WORKER_INFERENCE_BASE_URL` empty keeps the original single-endpoint behavior. A distinct worker endpoint never receives the planner API key unless `WORKER_INFERENCE_API_KEY` is set. Role inference configuration, including model/endpoint/timeout/output budget, is visible in the run configuration version history and `run.configuration.versioned` events without API keys.

Operational notes and risks to verify on this host before acceptance:

- **Use the recommended Qwen4 checkpoint:** Unsloth `UD-IQ4_XS` GGUF. Inferd explicitly does not recommend `mlx-community/Qwen4-35B-A3B-4bit` because of its much larger fidelity gap.
- **Inferd serves one model per server process.** Keep the planner and worker servers on different ports and run both on the Mac Studio if memory allows. See the inferd run guide for the exact `run.sh start --model ... --port 8300` invocation and checkpoint paths.
- **Verify 512 GB co-residency before committing.** `DeepSeek-V4.1-Flash-1214` oQ4e weights are about 402 GiB; the recommended `Qwen4-35B-A3B` `UD-IQ4_XS` GGUF is about 32 GB plus KV pools. macOS, the 16 GB Tart VM, and both servers must fit together. Measure actual memory and wire limits with both servers running and the VM started; use explicit inferd KV budget flags if needed. With the TensorFold planner resident, inferd's default Studio KV sizing (140 GiB for 8 agents) overcommits memory. The validated worker command on this host is:
  ```bash
  ./run.sh start --model ~/models/Qwen4-35B-A3B-GGUF/UD-IQ4_XS \
    --agents 8 --context 131072 --agent-context 131072 \
    --kv 32 --snapshots 8 --port 8300
  ```
  This allocates about 69 GiB for the worker (including weights and KV) and additionally writes about 31 GiB of converted GGUF cache on disk. If co-residency is too tight, reduce `--kv`/`--context`; moving the planner to inferd too requires explicit `--kv` budgets because DeepSeek keeps a fixed KV pool.
- **Check macOS/inferd compatibility.** Inferd 0.8.2's prebuilt Mac binary was built on macOS 27.3; on macOS 27.2.1 its M5 tensor-unit kernels are refused at runtime (`unsupported deferred-static-alloca-size function body` / `pso mlx_qmm_b8_bm64_altrue`; inferd issue #51). Inferd 0.8.1's prebuilt binary works on macOS 27.2.1; use 0.8.1 there or build 0.8.2 from source on 27.2.1. macOS 26 also requires a source build. Pin the inferd release.
- **Observed role validation (2026-12-25/26, this Mac Studio):** planner TensorFold `DeepSeek-V4.1-Flash-1214` benchmark passed 6/7 checks (only strict structured JSON fails, as expected; prompt fallback remains); worker inferd 0.8.1 `qwen4-35b-a3b` (`UD-IQ4_XS` GGUF + `q4-dflash-inco` drafter) passed 7/7 checks including strict structured JSON, tool calling, and 8 concurrent sessions. Both servers were healthy together with the Tart VM running and no swap in use.
  - **Crash/restart smoke:** temporary-database run exercised planner repository inspection/chat on `DeepSeek-V4.1-Flash-1214`, killed the server with `SIGKILL` while a worker task was running, verified restart reconciliation to `approved` (`run.recovery.reconciled`, interrupted task/attempt/session/agent reset), reran execution with worker/tester/reviewer tasks using `qwen4-35b-a3b` through the real tool loop and gates, and reached `waiting_for_user` with integration blocked only because the smoke used a read-only repository.
  - **Outage smoke:** with inferd stopped, a worker task failed after the bounded 3 attempts with a visible inference error, its reviewer became `blocked`, and the run paused at `waiting_for_user` with `run.execution_paused`; inferd restarted healthy afterwards.
  - **Concurrency smoke:** 5 workers + 1 tester + 1 reviewer ran concurrently (7 task agents, planner idle = 8-agent ceiling); all 7 tasks succeeded in 17.2 s using `qwen4-35b-a3b` (39 succeeded task inference calls); integration again stopped only at the expected read-only gate.
  - **Simple A/B:** on the same tiny three-task plan, `qwen4-35b-a3b` completed in ~21 s with 12 task inference calls, 31k total tokens, and 14.5 s inference time; `DeepSeek-V4.1-Flash-1214` as worker completed in ~88 s with 22 calls, 71k tokens, and 79 s inference time; both passed worker/tester/reviewer gates. This is a single trivial task, not a broad coding-quality benchmark.
  - Worker task-quality A/B on representative tasks and the final write/PAT end-to-end acceptance (push/PR, review branch, protected branch, remediation, explicit completion) remain pending.
- **Do not assume throughput parity or quality:** public inferd numbers for DeepSeek V4.1 Flash 1214 at 8 agents are only modestly above the measured TensorFold rate; the large gain comes from moving task agents to Qwen4-35B-A3B. A/B worker task quality (reviewer pass rate, remediation rounds, test failures, tool-call errors, wall time, token usage) before switching acceptance to the split topology.
- **Planner structured output:** the planner DeepSeek model still uses prompt-validated JSON fallback. Worker models may support strict structured output, but plan synthesis remains on the planner role.

## 4. Verify the checkout

```bash
npm run typecheck
npm test -- --run
npm run build
```

For the browser E2E suite, install Chromium once and run the full check:

```bash
npm run test:e2e:install
npm run test:all
```

E2E uses a fake inference server and an in-memory database; it does not touch the Tart VM.

Benchmark both inference roles before relying on the split:

```bash
npm run benchmark:tensorfold -- --role planner --out benchmark-results/planner.json
npm run benchmark:worker -- --out benchmark-results/worker.json
```

Each run checks health, model discovery, chat, structured output, tool calling, eight concurrent sessions, and token usage without writing API keys to the report. Record actual memory use with both inference servers and the Tart VM running alongside the benchmark results.

## 5. Exercise the VM lifecycle

With the Spec Lathe server stopped, reconcile the database against Tart and run the SSH health probe:

```bash
npm run vm:smoke
```

The safe default does not start or stop the VM. For an explicit full cycle:

```bash
npm run vm:smoke -- --cycle
```

The cycle starts the VM headlessly, waits for `tart ip`, waits for SSH health, records the running state, stops the VM, and records the stopped state.

## 5.1 VM idle stop, graceful shutdown, and manual snapshots

Spec Lathe automatically stops the configured VM after `SPEC_LATHE_VM_IDLE_STOP_MS` (default `900000`, or 15 minutes; `0` disables idle stop) once no project run is active and no VM command is in flight, including a running VM whose health probe is failing. While a run is active, idle stop waits and polls for quiescence, then waits a full idle timeout before stopping. Guest commands hold activity leases, so explicit `POST /api/vm/stop` and server shutdown wait for in-flight VM commands to finish before stopping the VM; the VM disk, workspaces, worktrees, and secrets persist across stops.

On `SIGINT` or `SIGTERM` the server closes active SSE streams, runs shutdown hooks (including stopping the VM after in-flight commands complete), closes SQLite, and exits. A second signal forces the normal Node termination path.

Manual snapshots use `tart clone`; Spec Lathe never takes automatic per-run VM snapshots. Quiesce the server first so the guest disk and SQLite are consistent:

```bash
# Stop active runs in the UI, then stop the server with Ctrl+C (SIGINT) or SIGTERM.
tart list --source local
tart clone spec-lathe-base spec-lathe-snapshot-20261224
```

Keep snapshot VMs stopped and use unique names. To restore non-destructively, clone the snapshot into a new VM and point the host-local `.env` at it:

```bash
tart clone spec-lathe-snapshot-20261224 spec-lathe-restored
# Edit .env on the host:
# SPEC_LATHE_TART_VM_NAME=spec-lathe-restored
npm start
```

Spec Lathe reconciles the VM state on startup and preserves the workspace, worktrees, credential files, and secret files inside the restored guest. Keep the previous VM until the restore is verified; Spec Lathe never deletes VMs automatically. If you also need the matching host database, copy `data/spec-lathe.db` (and any `-wal`/`-shm` files) while the server is stopped. Git state and startup reconciliation remain the primary recovery mechanisms because VM snapshots and SQLite backups must stay consistent.

## 6. Verify repository credentials

Start the server and create a project with the target repository URL. In the project’s **Repository access** panel:

1. Click **Generate deploy key**.
2. Copy the displayed public key into the GitHub repository under **Settings → Deploy keys**. Enable “Allow write access” only for read-write projects.
3. Click **Verify access**.

Spec Lathe stores the key at:

```text
<SPEC_LATHE_VM_WORKSPACE_ROOT>/.spec-lathe/credentials/<project-id>/id_ed25519
```

Only the public key and metadata are stored in SQLite. The verification runs `git ls-remote --exit-code --heads` inside the guest. A read-write project cannot create a run until its credential is verified.

For a public read-only repository, you can verify without generating a key.

Use **Edit repository** in the same panel to change the remote, base branch, or access level. Changing any of those marks an existing deploy key as pending and requires verification again. Repository edits are blocked while a run is active.

## 7. Verify workspace cloning

Starting a draft run provisions the target repository inside the VM:

```text
<SPEC_LATHE_VM_WORKSPACE_ROOT>/runs/<run-id>/repo
```

Spec Lathe starts the VM, clones the base branch, records the base commit in `run_workspaces`, and emits `run.workspace.started` and `run.workspace.ready` events. Public read-only projects clone over HTTPS. Private or read-write projects clone over SSH with the verified deploy key.

If cloning fails, the run stays in draft, the workspace status becomes `error`, and a `run.workspace.failed` event records the error. Failed workspaces are preserved for inspection.

## 8. Verify planner repository inspection

Send a planner chat message or draft a plan. Before inference, Spec Lathe runs a bounded read-only inspection of the run workspace and includes it in the planner context:

- current branch and base commit
- `git status`, recent commits, and diff stat
- up to 300 tracked files
- up to 100 detected test files
- README and common manifests

Successful inspection emits `planner.repository.inspected`. Failures emit `planner.repository.inspection_failed`, and planner chat continues with an explicit “inspection unavailable” note.

During chat and plan synthesis the planner can also call the read-only workspace tools `repo_list`, `repo_read` (with bounded line ranges), and `repo_search` (fixed-string search). Tool calls and results are confined to the run workspace, reject `.git` and symlink escapes, and emit `planner.repository.tool` and `planner.chat.tool_round` or `planner.plan.tool_round` events. Plan synthesis omits planner tools while trying native structured output because some OpenAI-compatible servers reject tools together with a strict `response_format`; tool-driven inspection is enabled on the prompt-fallback path used by the served model.

## 8.1 Verify environment variables and secrets

The **VM and environment** panel in the operator UI displays the host `.env` VM connection/workspace settings and VM lifecycle controls. Starting/stopping/checking health uses the same Tart/SSH contract as `npm run vm:smoke`; stopping the VM is blocked while a run is active, and automatic idle stop plus server shutdown wait for active execution and in-flight command leases.

Non-secret environment variables can be saved without a VM and are injected into agent `shell` and `tests_run` commands. Secrets require a configured VM, must be at least 8 characters, and cannot end with a newline; values are written over SSH stdin to a unique temporary file and moved to:

```text
<SPEC_LATHE_VM_WORKSPACE_ROOT>/.spec-lathe/secrets/<NAME>
```

Files are mode `600` inside a mode-`700` directory. SQLite stores only the secret name, VM path, and timestamps; the API and UI never return or display the secret value. Secret and variable edits are frozen while a run is active; environment/VM mutations and run start/resume are serialized through a shared configuration lock. Agent commands use the run's applied environment snapshot and fail fast if a secret file is missing or unreadable. Persisted VM secret files are re-read into the redaction registry before task execution so arbitrary values stay redacted after a server restart; if hydration cannot read a required secret, the run pauses with a configuration error before any task attempt or tool command is created, leaving the task queued so it can run after the secret is fixed and execution resumes. Deleting a secret removes the VM file directly under the configuration lock, treats an already-missing file as deleted, and retains metadata if VM deletion fails; no backup files are created. Environment configuration changes are snapshotted into run configuration versions and applied on start/resume.

## 9. Run the server

```bash
npm start
```

On startup the server reconciles the configured VM in the background and logs the result. A stopped VM stays stopped until execution asks for it.

## Troubleshooting

```bash
tart list --source local --format json
tart ip spec-lathe-base
ssh -i ~/.ssh/spec-lathe admin@<guest-ip> 'uname -s'
```

- `VM_LIST_INVALID` means Tart returned unexpected JSON. Check `tart list --source local --format json`.
- `VM_IP_UNAVAILABLE` means the guest never received an address. Check that the VM is running and the network is healthy.
- `VM_UNHEALTHY` means SSH or the configured health command failed. Test the SSH command manually first.
- `REPOSITORY_ACCESS_DENIED` means the deploy key is not installed on the GitHub repository, or write access was not enabled when it was added.
- `REPOSITORY_BRANCH_NOT_FOUND` means the remote is reachable but the configured base branch does not exist.
- `REPOSITORY_KEY_GENERATION_FAILED` usually means `ssh-keygen` or the workspace path is unavailable in the guest.
- `RUN_WORKSPACE_CLONE_FAILED` means `git clone` or `rev-parse` failed in the guest. Check the `run.workspace.failed` event and test the clone manually over SSH.
- `RUN_WORKSPACE_EXISTS` means a previous workspace path is present but not marked ready. Inspect or remove that path manually before retrying.
- `VM_SHUTTING_DOWN` means the server is closing and new VM operations are rejected while in-flight commands are allowed to finish before the VM stops.
- The VM features are disabled when `SPEC_LATHE_TART_VM_NAME` is unset.
