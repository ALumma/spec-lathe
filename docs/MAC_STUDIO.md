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

Also configure the TensorFold variables. Keep `.env` gitignored.

The first SSH connection trust-on-first-use writes the guest key to the dedicated known-hosts file. Later connections reject a changed host key.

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
