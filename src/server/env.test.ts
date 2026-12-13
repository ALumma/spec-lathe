import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadLocalEnv } from './env';

const originalValues = new Map<string, string | undefined>();
const temporaryDirectories: string[] = [];

function trackEnvironmentVariable(name: string): void {
  if (!originalValues.has(name)) {
    originalValues.set(name, process.env[name]);
  }
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }

  for (const [name, value] of originalValues) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  originalValues.clear();
});

describe('loadLocalEnv', () => {
  it('loads values from the given file', () => {
    const directory = mkdtempSync(join(tmpdir(), 'spec-lathe-env-'));
    temporaryDirectories.push(directory);
    const path = join(directory, '.env');
    const name = 'SPEC_LATHE_ENV_TEST_LOAD';
    trackEnvironmentVariable(name);
    writeFileSync(path, `${name}=loaded\n`, 'utf8');

    loadLocalEnv(path);

    expect(process.env[name]).toBe('loaded');
  });

  it('can skip the file explicitly for tests', () => {
    const directory = mkdtempSync(join(tmpdir(), 'spec-lathe-env-skip-'));
    temporaryDirectories.push(directory);
    const path = join(directory, '.env');
    const name = 'SPEC_LATHE_ENV_TEST_SKIP';
    trackEnvironmentVariable(name);
    trackEnvironmentVariable('SPEC_LATHE_SKIP_DOTENV');
    writeFileSync(path, `${name}=loaded\n`, 'utf8');
    process.env.SPEC_LATHE_SKIP_DOTENV = '1';

    loadLocalEnv(path);

    expect(process.env[name]).toBeUndefined();
  });

  it('does nothing when the file is absent', () => {
    const path = join(tmpdir(), 'spec-lathe-env-does-not-exist', '.env');

    expect(() => loadLocalEnv(path)).not.toThrow();
  });
});
