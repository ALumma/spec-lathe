import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import type { Store } from '../persistence/store';
import type { VmCommandExecutor } from '../vm/command-executor';
import { errorMessage } from '../vm/errors';
import { shellQuote } from '../vm/shell';

const INSPECTION_TIMEOUT_MS = 30_000;
const MAX_FILES = 300;
const MAX_TEST_FILES = 100;
const MAX_README_CHARS = 12_000;
const MAX_MANIFESTS_CHARS = 12_000;
const MAX_STATUS_CHARS = 10_000;
const MAX_LOG_CHARS = 10_000;

export interface RepositorySnapshot {
  runId: string;
  workspacePath: string;
  baseCommit: string;
  branch: string;
  fileCount: number;
  files: string[];
  testFiles: string[];
  status: string;
  log: string;
  diffStat: string;
  readme: string;
  manifests: string;
}

export interface RepositoryInspectionResult {
  snapshot: RepositorySnapshot | null;
  error: string | null;
}

export interface RepositoryInspector {
  inspect(runId: string): Promise<RepositoryInspectionResult>;
}

export interface RepositoryInspectorOptions {
  store: Store;
  vm: VmCommandExecutor;
  workspaceRoot: string;
}

function truncate(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars)}\n[truncated]`;
}

function lines(value: string, limit: number): string[] {
  return value
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, limit);
}

function marker(token: string, name: string): string {
  return `<<<SPEC_LATHE_${token}_${name}>>>`;
}

function buildScript(workspacePath: string, token: string): string {
  const section = (name: string) => `printf '%s\\n' ${shellQuote(marker(token, name))}`;
  const testPattern =
    '(^|/)(test|tests|spec|__tests__)/|(^|/)(test[_-]|.*[._-]test[._-]|.*[._-]spec[._-])';

  return [
    'set -e',
    `cd ${shellQuote(workspacePath)}`,
    section('branch'),
    'git branch --show-current',
    section('status'),
    'git status --short --branch | head -n 100',
    section('log'),
    'git log -n 20 --oneline --decorate',
    section('diff_stat'),
    'git diff --stat | head -n 100',
    section('file_count'),
    "git ls-files | wc -l | tr -d ' '",
    section('files'),
    "git ls-files | sed -n '1,300p'",
    section('tests'),
    `git ls-files | grep -Ei ${shellQuote(testPattern)} | sed -n '1,100p' || true`,
    section('readme'),
    'if [ -f README.md ]; then head -n 200 README.md; elif [ -f README ]; then head -n 200 README; fi',
    section('manifests'),
    'for f in package.json pyproject.toml Cargo.toml go.mod pom.xml build.gradle settings.gradle Gemfile composer.json Makefile Dockerfile docker-compose.yml; do',
    '  if [ -f "$f" ]; then',
    '    printf \'%s\\n\' "--- $f"',
    '    head -n 120 "$f"',
    '  fi',
    'done',
  ].join('\n');
}

function parseSections(output: string, token: string): Map<string, string> {
  const prefix = `<<<SPEC_LATHE_${token}_`;
  const sections = new Map<string, string>();
  let current: string | null = null;
  let buffer: string[] = [];

  for (const line of output.split('\n')) {
    if (line.startsWith(prefix) && line.endsWith('>>>')) {
      if (current) sections.set(current, buffer.join('\n').trim());
      current = line.slice(prefix.length, -3);
      buffer = [];
      continue;
    }
    if (current) buffer.push(line);
  }
  if (current) sections.set(current, buffer.join('\n').trim());
  return sections;
}

export class SshRepositoryInspector implements RepositoryInspector {
  constructor(private readonly options: RepositoryInspectorOptions) {}

  async inspect(runId: string): Promise<RepositoryInspectionResult> {
    const run = this.options.store.getRun(runId);
    if (!run) return { snapshot: null, error: `Run not found: ${runId}` };

    const workspace = this.options.store.getRunWorkspace(runId);
    if (!workspace || workspace.cloneStatus !== 'ready') {
      return {
        snapshot: null,
        error: 'The run workspace is not ready for repository inspection.',
      };
    }

    const root = posix.normalize(this.options.workspaceRoot);
    const workspacePath = posix.normalize(workspace.vmWorkspacePath);
    if (workspacePath !== root && !workspacePath.startsWith(`${root}/`)) {
      return {
        snapshot: null,
        error: `Workspace path ${workspace.vmWorkspacePath} is outside the configured VM workspace root.`,
      };
    }

    const token = randomUUID().replace(/-/g, '').slice(0, 12);
    const script = buildScript(workspacePath, token);

    let result: Awaited<ReturnType<VmCommandExecutor['run']>>;
    try {
      result = await this.options.vm.run(script, { timeoutMs: INSPECTION_TIMEOUT_MS });
    } catch (error) {
      const message = `Repository inspection failed: ${errorMessage(error)}`;
      this.fail(runId, workspacePath, message);
      return { snapshot: null, error: message };
    }

    if (result.exitCode !== 0) {
      const message =
        result.stderr.trim() ||
        result.stdout.trim() ||
        `Repository inspection exited with code ${result.exitCode}`;
      this.fail(runId, workspacePath, message);
      return { snapshot: null, error: message };
    }

    const sections = parseSections(result.stdout, token);
    const branch = sections.get('branch')?.trim() ?? '';
    const fileCount = Number.parseInt(sections.get('file_count') ?? '', 10);
    const files = lines(sections.get('files') ?? '', MAX_FILES);
    if (!Number.isInteger(fileCount) || files.length === 0) {
      const message = 'Repository inspection did not return a usable file list.';
      this.fail(runId, workspacePath, message);
      return { snapshot: null, error: message };
    }

    const snapshot: RepositorySnapshot = {
      runId,
      workspacePath,
      baseCommit: workspace.baseCommit ?? '',
      branch: branch || workspace.baseBranch,
      fileCount,
      files,
      testFiles: lines(sections.get('tests') ?? '', MAX_TEST_FILES),
      status: truncate(sections.get('status') ?? '', MAX_STATUS_CHARS),
      log: truncate(sections.get('log') ?? '', MAX_LOG_CHARS),
      diffStat: truncate(sections.get('diff_stat') ?? '', MAX_STATUS_CHARS),
      readme: truncate(sections.get('readme') ?? '', MAX_README_CHARS),
      manifests: truncate(sections.get('manifests') ?? '', MAX_MANIFESTS_CHARS),
    };

    this.options.store.appendEvent({
      runId,
      type: 'planner.repository.inspected',
      payload: {
        workspacePath,
        baseCommit: snapshot.baseCommit,
        branch: snapshot.branch,
        fileCount: snapshot.fileCount,
      },
    });
    return { snapshot, error: null };
  }

  private fail(runId: string, workspacePath: string, error: string): void {
    this.options.store.appendEvent({
      runId,
      type: 'planner.repository.inspection_failed',
      payload: { workspacePath, error },
    });
  }
}

export function formatRepositorySnapshot(snapshot: RepositorySnapshot): string {
  const topLevel = new Map<string, number>();
  for (const file of snapshot.files) {
    const first = file.includes('/') ? file.split('/')[0]! : file;
    topLevel.set(first, (topLevel.get(first) ?? 0) + 1);
  }
  const topLevelSummary = [...topLevel.entries()]
    .sort((left, right) => right[1] - left[1])
    .slice(0, 20)
    .map(([name, count]) => `- ${name} (${count})`)
    .join('\n');

  return [
    '## Repository inspection',
    `Workspace: ${snapshot.workspacePath}`,
    `Base commit: ${snapshot.baseCommit}`,
    `Branch: ${snapshot.branch}`,
    `Tracked files: ${snapshot.fileCount} (showing up to ${snapshot.files.length})`,
    '',
    'Top-level entries:',
    topLevelSummary || '(none)',
    '',
    'Git status:',
    snapshot.status || '(clean)',
    '',
    'Recent commits:',
    snapshot.log || '(none)',
    '',
    'Working tree diff stat:',
    snapshot.diffStat || '(clean)',
    '',
    'Test files:',
    snapshot.testFiles.length
      ? snapshot.testFiles.map((file) => `- ${file}`).join('\n')
      : '(none detected)',
    '',
    'Manifests:',
    snapshot.manifests || '(none detected)',
    '',
    'README:',
    snapshot.readme || '(not found)',
    '',
    'Tracked files:',
    snapshot.files.map((file) => `- ${file}`).join('\n') || '(none)',
  ].join('\n');
}
