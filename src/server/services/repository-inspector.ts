import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { z } from 'zod';
import type { InferenceFunctionTool } from '../inference/types';
import type { Store } from '../persistence/store';
import type { VmCommandExecutor } from '../vm/command-executor';
import { errorMessage } from '../vm/errors';
import { shellQuote } from '../vm/shell';

const INSPECTION_TIMEOUT_MS = 30_000;
const TOOL_TIMEOUT_MS = 30_000;
const MAX_FILES = 300;
const MAX_TEST_FILES = 100;
const MAX_README_CHARS = 12_000;
const MAX_MANIFESTS_CHARS = 12_000;
const MAX_STATUS_CHARS = 10_000;
const MAX_LOG_CHARS = 10_000;
const MAX_LIST_RESULTS = 500;
const MAX_SEARCH_RESULTS = 100;
const MAX_READ_LINES = 400;
const MAX_READ_BYTES = 40_000;
const MAX_TOOL_OUTPUT = 20_000;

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

export interface RepositoryToolOutcome {
  ok: boolean;
  output?: string;
  error?: string;
}

export interface RepositoryInspector {
  inspect(runId: string): Promise<RepositoryInspectionResult>;
  runTool?(runId: string, name: string, argumentsValue: unknown): Promise<RepositoryToolOutcome>;
}

export interface RepositoryInspectorOptions {
  store: Store;
  vm: VmCommandExecutor;
  workspaceRoot: string;
}

interface ResolvedWorkspace {
  workspacePath: string;
  baseBranch: string;
  baseCommit: string | null;
}

class RepositoryToolInputError extends Error {}

const repositoryPathSchema = z.string().trim().min(1).max(1_000);
const repoListArgumentsSchema = z
  .object({
    path: repositoryPathSchema.optional(),
  })
  .strict();
const repoReadArgumentsSchema = z
  .object({
    path: repositoryPathSchema,
    startLine: z.number().int().min(1).max(1_000_000).optional(),
    endLine: z.number().int().min(1).max(1_000_000).optional(),
  })
  .strict();
const repoSearchArgumentsSchema = z
  .object({
    query: z
      .string()
      .min(1)
      .max(500)
      .refine((value) => !value.includes('\0'), 'Query must not contain a null byte'),
    path: repositoryPathSchema.optional(),
    maxResults: z.number().int().min(1).max(MAX_SEARCH_RESULTS).optional(),
  })
  .strict();

export function plannerRepositoryToolDefinitions(): InferenceFunctionTool[] {
  return [
    {
      type: 'function',
      function: {
        name: 'repo_list',
        description:
          'List tracked files in the run repository workspace, optionally under a relative directory path.',
        parameters: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description: 'Optional path relative to the workspace root.',
            },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'repo_read',
        description:
          'Read a text file from the run repository workspace. Use startLine and endLine (1-based, inclusive) to page through large files.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Path relative to the workspace root.' },
            startLine: {
              type: 'integer',
              minimum: 1,
              description: 'Optional first line to read (1-based).',
            },
            endLine: {
              type: 'integer',
              minimum: 1,
              description: 'Optional last line to read (1-based, inclusive).',
            },
          },
          required: ['path'],
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'repo_search',
        description:
          'Search tracked text files in the run repository workspace for a fixed string. Returns matching path, line number, and line text.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Literal text to search for.' },
            path: {
              type: 'string',
              description: 'Optional path relative to the workspace root to narrow the search.',
            },
            maxResults: {
              type: 'integer',
              minimum: 1,
              maximum: MAX_SEARCH_RESULTS,
              description: 'Maximum number of matching lines to return.',
            },
          },
          required: ['query'],
          additionalProperties: false,
        },
      },
    },
  ];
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

function outputLines(value: string): string[] {
  return value.split('\n').filter((line) => line.length > 0);
}

function normalizeRelativePath(raw: string, allowRoot: boolean): string {
  const value = raw.trim();
  if (!value || value.includes('\0') || posix.isAbsolute(value)) {
    throw new RepositoryToolInputError('The path must be relative to the repository workspace');
  }
  const normalized = posix.normalize(value);
  if (normalized === '..' || normalized.startsWith('../')) {
    throw new RepositoryToolInputError('The path escapes the repository workspace');
  }
  if (normalized === '.') {
    if (allowRoot) return '';
    throw new RepositoryToolInputError('A file path is required');
  }
  if (normalized.split('/').some((segment) => segment.toLowerCase() === '.git')) {
    throw new RepositoryToolInputError('Paths inside .git are not available to the planner');
  }
  if (normalized.startsWith(':')) {
    throw new RepositoryToolInputError(
      'Git pathspec magic is not allowed in repository tool paths',
    );
  }
  return normalized;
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
    'git -c core.quotePath=false status --short --branch | head -n 100',
    section('log'),
    'git log -n 20 --oneline --decorate',
    section('diff_stat'),
    'git -c core.quotePath=false diff --stat | head -n 100',
    section('file_count'),
    "git -c core.quotePath=false ls-files | wc -l | tr -d ' '",
    section('files'),
    "git -c core.quotePath=false ls-files | sed -n '1,300p'",
    section('tests'),
    `git -c core.quotePath=false ls-files | grep -Ei ${shellQuote(testPattern)} | sed -n '1,100p' || true`,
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
    const resolved = this.resolveWorkspace(runId);
    if ('error' in resolved) return { snapshot: null, error: resolved.error };
    const { workspacePath, baseBranch, baseCommit } = resolved;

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
      baseCommit: baseCommit ?? '',
      branch: branch || baseBranch,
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

  async runTool(
    runId: string,
    name: string,
    argumentsValue: unknown,
  ): Promise<RepositoryToolOutcome> {
    const resolved = this.resolveWorkspace(runId);
    if ('error' in resolved) {
      return { ok: false, error: resolved.error };
    }

    switch (name) {
      case 'repo_list':
        return this.repoList(resolved.workspacePath, argumentsValue);
      case 'repo_read':
        return this.repoRead(resolved.workspacePath, argumentsValue);
      case 'repo_search':
        return this.repoSearch(resolved.workspacePath, argumentsValue);
      default:
        return { ok: false, error: `Unknown repository tool: ${name}` };
    }
  }

  private resolveWorkspace(runId: string): ResolvedWorkspace | { error: string } {
    const run = this.options.store.getRun(runId);
    if (!run) return { error: `Run not found: ${runId}` };

    const workspace = this.options.store.getRunWorkspace(runId);
    if (!workspace || workspace.cloneStatus !== 'ready') {
      return {
        error: 'The run workspace is not ready for repository inspection.',
      };
    }

    const root = posix.normalize(this.options.workspaceRoot);
    const workspacePath = posix.normalize(workspace.vmWorkspacePath);
    if (workspacePath !== root && !workspacePath.startsWith(`${root}/`)) {
      return {
        error: `Workspace path ${workspace.vmWorkspacePath} is outside the configured VM workspace root.`,
      };
    }

    return {
      workspacePath,
      baseBranch: workspace.baseBranch,
      baseCommit: workspace.baseCommit,
    };
  }

  private async repoList(
    workspacePath: string,
    argumentsValue: unknown,
  ): Promise<RepositoryToolOutcome> {
    const parsed = repoListArgumentsSchema.safeParse(argumentsValue);
    if (!parsed.success) {
      return { ok: false, error: 'repo_list accepts an optional relative path' };
    }

    let path: string;
    try {
      path = normalizeRelativePath(parsed.data.path ?? '.', true);
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }

    const script = [
      'set -e',
      `cd ${shellQuote(workspacePath)}`,
      path
        ? `git -c core.quotePath=false ls-files -- ${shellQuote(path)} | head -n ${MAX_LIST_RESULTS + 1}`
        : `git -c core.quotePath=false ls-files | head -n ${MAX_LIST_RESULTS + 1}`,
    ].join('\n');
    const result = await this.runVmCommand(script);
    if (!result.ok) return result;

    const files = outputLines(result.output);
    const truncated = files.length > MAX_LIST_RESULTS;
    const shown = files.slice(0, MAX_LIST_RESULTS);
    if (shown.length === 0) {
      return { ok: true, output: '(no matching files)' };
    }
    return {
      ok: true,
      output: truncate(
        `${shown.join('\n')}${truncated ? `\n[showing first ${MAX_LIST_RESULTS} matches]` : ''}`,
        MAX_TOOL_OUTPUT,
      ),
    };
  }

  private async repoRead(
    workspacePath: string,
    argumentsValue: unknown,
  ): Promise<RepositoryToolOutcome> {
    const parsed = repoReadArgumentsSchema.safeParse(argumentsValue);
    if (!parsed.success) {
      return {
        ok: false,
        error: 'repo_read requires a relative path and optional positive line numbers',
      };
    }

    let path: string;
    try {
      path = normalizeRelativePath(parsed.data.path, false);
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }

    const startLine = parsed.data.startLine ?? 1;
    const requestedEndLine = parsed.data.endLine ?? startLine + MAX_READ_LINES - 1;
    if (requestedEndLine < startLine) {
      return { ok: false, error: 'endLine must be greater than or equal to startLine' };
    }
    const endLine = Math.min(requestedEndLine, startLine + MAX_READ_LINES - 1);

    const script = [
      'set -e',
      `cd ${shellQuote(workspacePath)}`,
      'base=$(pwd -P)',
      `if ! target=$(realpath -q -- ${shellQuote(path)}); then printf 'PATH_NOT_FOUND\\n'; exit 4; fi`,
      'case "$target" in "$base"/*) ;; *) printf \'PATH_ESCAPE\\n\'; exit 5 ;; esac',
      'if [ ! -f "$target" ]; then printf \'PATH_NOT_FILE\\n\'; exit 6; fi',
      'total=$(awk \'END { print NR }\' "$target")',
      'printf \'TOTAL:%s\\n\' "$total"',
      `sed -n '${startLine},${endLine}p' "$target" | head -c ${MAX_READ_BYTES + 1}`,
    ].join('\n');
    const result = await this.runVmCommand(script);
    if (!result.ok) return result;

    const newlineIndex = result.output.indexOf('\n');
    const header = newlineIndex >= 0 ? result.output.slice(0, newlineIndex) : result.output;
    if (!header.startsWith('TOTAL:')) {
      return { ok: false, error: 'repo_read did not return a usable file listing' };
    }
    const totalLines = Number.parseInt(header.slice('TOTAL:'.length), 10);
    if (!Number.isInteger(totalLines) || totalLines < 0) {
      return { ok: false, error: 'repo_read returned an invalid line count' };
    }

    let content = newlineIndex >= 0 ? result.output.slice(newlineIndex + 1) : '';
    let contentTruncated = false;
    if (Buffer.byteLength(content, 'utf8') > MAX_READ_BYTES) {
      contentTruncated = true;
      content = Buffer.from(content, 'utf8').subarray(0, MAX_READ_BYTES).toString('utf8');
    }
    const shownEnd = Math.min(endLine, totalLines);
    const range =
      totalLines === 0
        ? 'empty file'
        : startLine <= totalLines
          ? `lines ${startLine}-${shownEnd} of ${totalLines}`
          : `no lines in range (file has ${totalLines} lines)`;
    const notes = [`${path} (${range})`];
    if (requestedEndLine > endLine) {
      notes.push(`[Line range capped at ${MAX_READ_LINES} lines per read.]`);
    }
    if (contentTruncated) {
      notes.push(`[Content truncated at ${MAX_READ_BYTES.toLocaleString('en-US')} bytes.]`);
    }
    if (content.length > 0) {
      notes.push(content);
    } else {
      notes.push('(no content in requested range)');
    }
    return { ok: true, output: truncate(notes.join('\n'), MAX_TOOL_OUTPUT) };
  }

  private async repoSearch(
    workspacePath: string,
    argumentsValue: unknown,
  ): Promise<RepositoryToolOutcome> {
    const parsed = repoSearchArgumentsSchema.safeParse(argumentsValue);
    if (!parsed.success) {
      return {
        ok: false,
        error:
          'repo_search requires a query string, optional relative path, and optional maxResults between 1 and 100',
      };
    }

    let path: string;
    try {
      path = parsed.data.path === undefined ? '' : normalizeRelativePath(parsed.data.path, true);
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }

    const maxResults = parsed.data.maxResults ?? 50;
    const target = path || '.';
    const script = [
      'set -e',
      `cd ${shellQuote(workspacePath)}`,
      `git -c core.quotePath=false grep -n -I -F -e ${shellQuote(parsed.data.query)} -- ${shellQuote(target)} | head -n ${maxResults + 1}`,
    ].join('\n');
    const result = await this.runVmCommand(script);
    if (!result.ok) return result;

    const matches = outputLines(result.output);
    const truncated = matches.length > maxResults;
    const shown = matches.slice(0, maxResults);
    if (shown.length === 0) {
      return { ok: true, output: '(no matches)' };
    }
    return {
      ok: true,
      output: truncate(
        `${shown.join('\n')}${truncated ? `\n[showing first ${maxResults} matches]` : ''}`,
        MAX_TOOL_OUTPUT,
      ),
    };
  }

  private async runVmCommand(
    script: string,
  ): Promise<{ ok: true; output: string } | { ok: false; error: string }> {
    let result: Awaited<ReturnType<VmCommandExecutor['run']>>;
    try {
      result = await this.options.vm.run(script, { timeoutMs: TOOL_TIMEOUT_MS });
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }

    if (result.exitCode !== 0) {
      return {
        ok: false,
        error:
          result.stdout.trim() ||
          result.stderr.trim() ||
          `Repository tool command exited with code ${result.exitCode}`,
      };
    }
    if (result.stderr.trim() && !result.stdout.trim()) {
      return { ok: false, error: result.stderr.trim() };
    }
    return { ok: true, output: result.stdout };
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
