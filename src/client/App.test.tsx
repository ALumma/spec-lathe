import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  Project,
  ProjectDetail,
  RepoCredential,
  RepositoryAccessVerification,
} from '../shared/types';

const apiMocks = vi.hoisted(() => ({
  listTemplates: vi.fn(),
  listProjects: vi.fn(),
  getActiveRun: vi.fn(),
  getEnvironment: vi.fn(),
  getProject: vi.fn(),
  verifyRepoAccess: vi.fn(),
  verifyPat: vi.fn(),
  configurePat: vi.fn(),
  generateRepoCredential: vi.fn(),
  updateProjectRepository: vi.fn(),
}));

vi.mock('./api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./api')>();
  return {
    ...actual,
    api: {
      ...actual.api,
      ...apiMocks,
    },
  };
});

import App from './App';

const PROJECT_ID = '00000000-0000-4000-8000-000000000001';
const DEPLOY_ID = '00000000-0000-4000-8000-000000000002';
const PAT_ID = '00000000-0000-4000-8000-000000000003';

const project: Project = {
  id: PROJECT_ID,
  name: 'Access edge project',
  prdMarkdown: '# PRD',
  prdHash: 'hash',
  repoUrl: 'https://github.com/example/spec-lathe.git',
  baseBranch: 'main',
  repoAccess: 'write',
  credentialRef: DEPLOY_ID,
  createdAt: '2026-12-12T00:00:00.000Z',
  updatedAt: '2026-12-12T00:00:00.000Z',
};

const deployCredential: RepoCredential = {
  id: DEPLOY_ID,
  projectId: PROJECT_ID,
  kind: 'ssh_deploy_key',
  accessLevel: 'write',
  vmKeyPath: '/vm/credentials/project/id_ed25519',
  publicKey: 'ssh-ed25519 AAAATest',
  status: 'pending',
  pullRequestAccess: 'not_applicable',
  createdAt: '2026-12-12T00:00:00.000Z',
  updatedAt: '2026-12-12T00:00:00.000Z',
};

const patPending: RepoCredential = {
  id: PAT_ID,
  projectId: PROJECT_ID,
  kind: 'pat',
  accessLevel: 'write',
  vmKeyPath: '/vm/credentials/project/github_token',
  publicKey: '',
  status: 'pending',
  pullRequestAccess: 'unchecked',
  createdAt: '2026-12-12T00:00:00.000Z',
  updatedAt: '2026-12-12T00:00:00.000Z',
};

const patVerified: RepoCredential = {
  ...patPending,
  status: 'verified',
  pullRequestAccess: 'verified',
};

const verification: RepositoryAccessVerification = {
  ok: true,
  code: 'REPOSITORY_ACCESS_OK',
  message: 'Repository and pull request access verified for branch main.',
  branch: 'main',
  remote: 'https://github.com/example/spec-lathe.git',
  pullRequestAccess: 'verified',
};

const detail: ProjectDetail = {
  project,
  runs: [],
  credential: deployCredential,
  patCredential: patPending,
};

describe('App PAT verification state', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiMocks.listTemplates.mockResolvedValue({
      templates: [
        {
          key: 'worker',
          name: 'Worker',
          role: 'worker',
          description: 'Worker agent',
          locked: false,
          tools: ['repo_read'],
          permissions: [],
          maxTurns: 10,
          hash: 'hash',
          systemPrompt: 'Work',
        },
      ],
    });
    apiMocks.listProjects.mockResolvedValue({ projects: [project] });
    apiMocks.getActiveRun.mockResolvedValue({ run: null });
    apiMocks.getEnvironment.mockResolvedValue({
      environment: {
        vm: { configured: false, config: null, instance: null },
        variables: [],
        secrets: [],
        canEdit: true,
        activeRunId: null,
      },
    });
    apiMocks.getProject.mockResolvedValue(detail);
    apiMocks.verifyPat.mockResolvedValue({
      credential: patVerified,
      verification,
    });
  });

  it('switches the active credential reference to the verified PAT so run creation unlocks', async () => {
    const user = userEvent.setup();
    render(<App />);

    const createRun = await screen.findByRole('button', { name: 'Create run' });
    expect(createRun).toBeDisabled();

    await user.click(await screen.findByRole('button', { name: 'Verify PAT' }));

    await waitFor(() => {
      expect(apiMocks.verifyPat).toHaveBeenCalledWith(PROJECT_ID);
      expect(createRun).toBeEnabled();
    });
  });
});
