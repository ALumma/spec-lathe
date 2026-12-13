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
  createdAt: '2026-12-12T00:00:00.000Z',
  updatedAt: '2026-12-12T00:00:00.000Z',
};

describe('RepositoryCredentialPanel', () => {
  it('generates a deploy key when none exists', async () => {
    const onGenerate = vi.fn();
    const user = userEvent.setup();
    render(
      <RepositoryCredentialPanel
        project={project}
        credential={null}
        verification={null}
        onGenerate={onGenerate}
        onVerify={vi.fn()}
        onUpdateRepository={vi.fn().mockResolvedValue(true)}
      />,
    );

    expect(screen.getByText('not generated')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Generate deploy key' }));
    expect(onGenerate).toHaveBeenCalledOnce();
  });

  it('allows a read-only repository to be verified without a key', async () => {
    const onVerify = vi.fn();
    const user = userEvent.setup();
    render(
      <RepositoryCredentialPanel
        project={{ ...project, repoAccess: 'read' }}
        credential={null}
        verification={null}
        onGenerate={vi.fn()}
        onVerify={onVerify}
        onUpdateRepository={vi.fn().mockResolvedValue(true)}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Verify access' }));
    expect(onVerify).toHaveBeenCalledOnce();
  });

  it('shows the public key and verifies access', async () => {
    const onVerify = vi.fn();
    const user = userEvent.setup();
    render(
      <RepositoryCredentialPanel
        project={project}
        credential={credential}
        verification={null}
        onGenerate={vi.fn()}
        onVerify={onVerify}
        onUpdateRepository={vi.fn().mockResolvedValue(true)}
      />,
    );

    expect(screen.getByText(credential.publicKey)).toBeInTheDocument();
    expect(screen.getByText(/Allow write access/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Verify access' }));
    expect(onVerify).toHaveBeenCalledOnce();
  });

  it('edits repository settings', async () => {
    const onUpdateRepository = vi.fn().mockResolvedValue(true);
    const user = userEvent.setup();
    render(
      <RepositoryCredentialPanel
        project={project}
        credential={credential}
        verification={null}
        onGenerate={vi.fn()}
        onVerify={vi.fn()}
        onUpdateRepository={onUpdateRepository}
      />,
    );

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
    render(
      <RepositoryCredentialPanel
        project={project}
        credential={credential}
        verification={{
          ok: false,
          code: 'REPOSITORY_ACCESS_DENIED',
          message: 'Permission denied (publickey)',
          branch: 'main',
          remote: 'git@github.com:example/spec-lathe.git',
        }}
        onGenerate={vi.fn()}
        onVerify={vi.fn()}
        onUpdateRepository={vi.fn().mockResolvedValue(true)}
      />,
    );

    expect(screen.getByRole('alert')).toHaveTextContent('Permission denied');
  });
});
