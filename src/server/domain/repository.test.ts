import { describe, expect, it } from 'vitest';
import { isAllowedGitHubRemoteUrl, isValidBranchName } from '../../shared/repository';

describe('repository remote validation', () => {
  it.each([
    'https://github.com/example/spec-lathe',
    'https://github.com/example/spec-lathe.git',
    'git@github.com:example/spec-lathe.git',
    'git@github.com:example/spec-lathe',
    'ssh://git@github.com/example/spec-lathe.git',
  ])('accepts %s', (remote) => {
    expect(isAllowedGitHubRemoteUrl(remote)).toBe(true);
  });

  it.each([
    '',
    'https://gitlab.com/example/spec-lathe.git',
    'http://github.com/example/spec-lathe.git',
    'https://github.com/example',
    'https://token@github.com/example/spec-lathe.git',
    'https://github.com/example/spec-lathe/tree/main',
    'git@github.com:example/spec-lathe/',
    'git@example.com:example/spec-lathe.git',
  ])('rejects %s', (remote) => {
    expect(isAllowedGitHubRemoteUrl(remote)).toBe(false);
  });
});

describe('base branch validation', () => {
  it.each(['main', 'release/v1', 'feature/repository-metadata', 'fix-123'])(
    'accepts %s',
    (branch) => {
      expect(isValidBranchName(branch)).toBe(true);
    },
  );

  it.each([
    '',
    'feature branch',
    'main..next',
    'release/v1.lock',
    'feature/.hidden',
    'feature//double',
    'bad~branch',
    'bad^branch',
    'bad:branch',
    'bad?branch',
    'bad*branch',
    'bad[branch',
    'bad\\branch',
    'branch@{1}',
    '-branch',
  ])('rejects %s', (branch) => {
    expect(isValidBranchName(branch)).toBe(false);
  });
});
