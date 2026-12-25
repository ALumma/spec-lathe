import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CURRENT_SCHEMA_VERSION,
  INITIAL_SCHEMA,
  openDatabase,
  type DatabaseConnection,
} from './database';

const temporaryDirectories: string[] = [];

async function temporaryDatabasePath(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'spec-lathe-migrations-'));
  temporaryDirectories.push(directory);
  return join(directory, 'spec-lathe.db');
}

function tableNames(db: DatabaseConnection): string[] {
  return (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as {
      name: string;
    }[]
  ).map((row) => row.name);
}

function columnNames(db: DatabaseConnection, table: string): string[] {
  return (db.prepare(`PRAGMA table_info('${table}')`).all() as { name: string }[]).map(
    (row) => row.name,
  );
}

function appliedVersions(db: DatabaseConnection): number[] {
  return (
    db.prepare('SELECT version FROM schema_migrations ORDER BY version ASC').all() as {
      version: number;
    }[]
  ).map((row) => row.version);
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('database migrations', () => {
  it('creates the complete schema from an empty database', () => {
    const db = openDatabase(':memory:');

    expect(appliedVersions(db)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
    expect(db.pragma('user_version', { simple: true })).toBe(CURRENT_SCHEMA_VERSION);
    expect(tableNames(db)).toEqual(
      expect.arrayContaining([
        'agent_messages',
        'agent_sessions',
        'confirmations',
        'context_compactions',
        'conversation_messages',
        'environment_secrets',
        'environment_variables',
        'git_operations',
        'inference_requests',
        'projects',
        'question_answers',
        'question_overrides',
        'repo_credentials',
        'run_artifacts',
        'run_checkpoints',
        'run_config_versions',
        'run_workspaces',
        'run_worktrees',
        'runs',
        'schema_migrations',
        'task_attempts',
        'task_evidence',
        'tasks',
        'tool_calls',
        'usage_ledger',
        'vm_instances',
        'working_notes',
      ]),
    );
    expect(columnNames(db, 'projects')).toEqual(
      expect.arrayContaining(['repo_url', 'base_branch', 'repo_access', 'credential_ref']),
    );
    expect(columnNames(db, 'tasks')).toEqual(
      expect.arrayContaining(['task_kind', 'remediation_round', 'supersedes_task_id']),
    );
    expect(columnNames(db, 'runs')).toEqual(
      expect.arrayContaining([
        'remediation_decision_json',
        'config_version',
        'execution_generation',
      ]),
    );
    expect(tableNames(db)).toContain('run_config_versions');
    expect(columnNames(db, 'repo_credentials')).toEqual(
      expect.arrayContaining(['pull_request_access']),
    );
    expect(columnNames(db, 'git_operations')).toEqual(
      expect.arrayContaining(['pr_number', 'pr_url', 'metadata_json']),
    );
    expect(columnNames(db, 'environment_variables')).toEqual([
      'name',
      'value',
      'created_at',
      'updated_at',
    ]);
    expect(columnNames(db, 'environment_secrets')).toEqual([
      'name',
      'vm_path',
      'created_at',
      'updated_at',
    ]);
    expect(columnNames(db, 'agent_messages')).toEqual([
      'id',
      'run_id',
      'sender_agent_id',
      'recipient_agent_id',
      'task_id',
      'attempt_id',
      'content',
      'created_at',
      'delivered_at',
    ]);

    expect(columnNames(db, 'context_compactions')).toEqual([
      'id',
      'run_id',
      'agent_id',
      'task_id',
      'attempt_id',
      'session_id',
      'scope',
      'summary',
      'compacted_message_count',
      'source_message_ids_json',
      'token_count_before',
      'token_count_after',
      'metadata_json',
      'created_at',
    ]);
    expect(columnNames(db, 'working_notes')).toEqual([
      'id',
      'run_id',
      'agent_id',
      'task_id',
      'attempt_id',
      'session_id',
      'note_key',
      'content',
      'tags_json',
      'created_at',
      'updated_at',
    ]);

    db.close();
  });

  it('upgrades a database created with the original schema', async () => {
    const path = await temporaryDatabasePath();
    const legacy = new Database(path);
    legacy.exec(INITIAL_SCHEMA);
    legacy
      .prepare(
        `INSERT INTO projects (id, name, prd_markdown, prd_hash, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run('project-1', 'Legacy project', '# PRD', 'hash', '2026-01-01', '2026-01-01');
    legacy.close();

    const db = openDatabase(path);

    expect(appliedVersions(db)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
    expect(tableNames(db)).toEqual(expect.arrayContaining(['tasks', 'vm_instances', 'runs']));
    expect(
      db
        .prepare(
          `SELECT repo_url, base_branch, repo_access, credential_ref
           FROM projects WHERE id = ?`,
        )
        .get('project-1'),
    ).toEqual({
      repo_url: null,
      base_branch: 'main',
      repo_access: 'read',
      credential_ref: null,
    });

    db.close();
  });

  it('is idempotent when the database is reopened', async () => {
    const path = await temporaryDatabasePath();

    const first = openDatabase(path);
    first.close();
    const second = openDatabase(path);

    expect(appliedVersions(second)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
    expect(tableNames(second)).toContain('schema_migrations');
    second.close();
  });

  it('enforces one active run at the database level', () => {
    const db = openDatabase(':memory:');
    db.prepare(
      `INSERT INTO projects (
        id, name, prd_markdown, prd_hash, repo_url, base_branch, repo_access,
        credential_ref, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'project-1',
      'Project',
      '# PRD',
      'hash',
      'https://github.com/example/project.git',
      'main',
      'read',
      null,
      '2026-01-01',
      '2026-01-01',
    );

    const insertRun = db.prepare(
      `INSERT INTO runs (id, project_id, status, config_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    insertRun.run('run-1', 'project-1', 'planning', '{}', '2026-01-01', '2026-01-01');

    expect(() =>
      insertRun.run('run-2', 'project-1', 'approved', '{}', '2026-01-01', '2026-01-01'),
    ).toThrow(/UNIQUE constraint failed/);

    expect(() =>
      insertRun.run('run-3', 'project-1', 'draft', '{}', '2026-01-01', '2026-01-01'),
    ).not.toThrow();

    db.close();
  });
});
