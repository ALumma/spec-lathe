import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { Project, RepoCredential } from '../../shared/types';
import { RepositoryCredentialPanel } from './RepositoryCredentialPanel';

const project: Project = {
  id: '00000000-0000-4000-8000-000000000001',
  name: 'Test project',
  prdMarkdown: '# PRD',
  prdHash: 'hash',
  repoUrl: 'https://github.com/example/spec-lathe.git',
  baseBranch: 'main',
  repoAccess: 'write',
  credentialRef: null,
  createdAt: '2026-12-12T00:00:00.000Z',
  updatedAt: '2026-12-12T00:00:00.000Z',
};

const credential: RepoCredential = {
  id: '00000000-0000-4000-8000-000000000002',
  projectId: project.id,
  kind: 'ssh_deploy_key',
  accessLevel: 'write',
  vmKeyPath: '/Users/admin/spec-lathe/.spec-lathe/credentials/key/id_ed25519',
  publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest spec-lathe:test',
  status: 'pending',
  pullRequestAccess: 'not_applicable',
  createdAt: '2026-12-12T00:00:00.000Z',
  updatedAt: '2026-12-12T00:00:00.000Z',
};

const patCredential: RepoCredential = {
  id: '00000000-0000-4000-8000-000000000003',
  projectId: project.id,
  kind: 'pat',
  accessLevel: 'write',
  vmKeyPath: '/Users/admin/spec-lathe/.spec-lathe/credentials/project/github_token',
  publicKey: '',
  status: 'verified',
  pullRequestAccess: 'verified',
  createdAt: '2026-12-12T00:00:00.000Z',
  updatedAt: '2026-12-12T00:00:00.000Z',
};

function renderPanel(overrides: Partial<Parameters<typeof RepositoryCredentialPanel>[0]> = {}) {
  const props: Parameters<typeof RepositoryCredentialPanel>[0] = {
    project,
    credential: null,
    patCredential: null,
    verification: null,
    patVerification: null,
    onGenerate: vi.fn(),
    onVerify: vi.fn(),
    onConfigurePat: vi.fn().mockResolvedValue(true),
    onVerifyPat: vi.fn(),
    onUpdateRepository: vi.fn().mockResolvedValue(true),
    ...overrides,
  };
  return { props, ...render(<RepositoryCredentialPanel {...props} />) };
}

describe('RepositoryCredentialPanel', () => {
  it('generates a deploy key when none exists', async () => {
    const { props } = renderPanel();
    const user = userEvent.setup();

    expect(screen.getByText('not generated')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Generate deploy key' }));
    expect(props.onGenerate).toHaveBeenCalledOnce();
  });

  it('allows a read-only repository to be verified without a key', async () => {
    const { props } = renderPanel({ project: { ...project, repoAccess: 'read' } });
    const user = userEvent.setup();

    await user.click(screen.getByRole('button', { name: 'Verify access' }));
    expect(props.onVerify).toHaveBeenCalledOnce();
  });

  it('shows the public key and verifies access', async () => {
    const { props } = renderPanel({ credential });
    const user = userEvent.setup();

    expect(screen.getByText(credential.publicKey)).toBeInTheDocument();
    expect(screen.getByText(/Allow write access/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Verify access' }));
    expect(props.onVerify).toHaveBeenCalledOnce();
  });

  it('edits repository settings', async () => {
    const onUpdateRepository = vi.fn().mockResolvedValue(true);
    const user = userEvent.setup();
    renderPanel({ credential, onUpdateRepository });

    await user.click(screen.getByRole('button', { name: 'Edit repository' }));
    await user.clear(screen.getByLabelText(/Repository URL/));
    await user.type(
      screen.getByLabelText(/Repository URL/),
      'https://github.com/example/other-repo.git',
    );
    await user.selectOptions(screen.getByRole('combobox', { name: /Repository access/ }), 'read');
    await user.click(screen.getByRole('button', { name: 'Save repository settings' }));

    await waitFor(() => {
      expect(onUpdateRepository).toHaveBeenCalledWith({
        repoUrl: 'https://github.com/example/other-repo.git',
        baseBranch: 'main',
        repoAccess: 'read',
      });
    });
  });

  it('shows verification errors', () => {
    renderPanel({
      credential,
      verification: {
        ok: false,
        code: 'REPOSITORY_ACCESS_DENIED',
        message: 'Permission denied (publickey)',
        branch: 'main',
        remote: 'git@github.com:example/spec-lathe.git',
      },
    });

    expect(screen.getByRole('alert')).toHaveTextContent('Permission denied');
  });

  it('validates and submits a fine-grained PAT without retaining it', async () => {
    const onConfigurePat = vi.fn().mockResolvedValue(true);
    const user = userEvent.setup();
    renderPanel({ onConfigurePat });

    const input = screen.getByLabelText(/GitHub fine-grained PAT/);
    await user.type(input, 'not-a-token');
    await user.click(screen.getByRole('button', { name: 'Save GitHub token' }));
    expect(onConfigurePat).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('github_pat_');

    await user.clear(input);
    await user.type(input, 'github_pat_test_token_123456');
    await user.click(screen.getByRole('button', { name: 'Save GitHub token' }));

    await waitFor(() => {
      expect(onConfigurePat).toHaveBeenCalledWith('github_pat_test_token_123456');
    });
    await waitFor(() => {
      expect((input as HTMLInputElement).value).toBe('');
    });
  });

  it('keeps the PAT in the field when saving fails so the user can retry', async () => {
    const onConfigurePat = vi.fn().mockResolvedValue(false);
    const user = userEvent.setup();
    renderPanel({ onConfigurePat });

    const input = screen.getByLabelText(/GitHub fine-grained PAT/) as HTMLInputElement;
    const token = 'github_pat_test_token_123456';
    await user.type(input, token);
    await user.click(screen.getByRole('button', { name: 'Save GitHub token' }));

    await waitFor(() => {
      expect(onConfigurePat).toHaveBeenCalledWith(token);
    });
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('was not saved');
    });
    expect(input.value).toBe(token);
  });

  it('shows PAT status, PR permission status, and verifies a PAT', async () => {
    const onVerifyPat = vi.fn();
    const user = userEvent.setup();
    renderPanel({ patCredential, patVerification: null, onVerifyPat });

    expect(screen.getByText('verified (read/write)')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Verify PAT' }));
    expect(onVerifyPat).toHaveBeenCalledOnce();
  });
});
