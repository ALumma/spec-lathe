import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ProjectForm } from './ProjectForm';

describe('ProjectForm', () => {
  it('validates required fields before calling the API', async () => {
    const onCreate = vi.fn();
    const user = userEvent.setup();
    render(<ProjectForm onCreate={onCreate} />);

    await user.click(screen.getByRole('button', { name: 'Save project' }));

    expect(screen.getByRole('alert')).toHaveTextContent('Give the project a name.');
    expect(onCreate).not.toHaveBeenCalled();
  });

  it('requires a valid GitHub repository remote', async () => {
    const onCreate = vi.fn();
    const user = userEvent.setup();
    render(<ProjectForm onCreate={onCreate} />);

    await user.type(screen.getByLabelText('Project name'), 'Spec Lathe foundation');
    await user.type(screen.getByLabelText('PRD Markdown'), '# Requirements\n\nBuild a thing.');
    await user.type(screen.getByLabelText(/Repository URL/), 'https://gitlab.com/example/repo.git');
    await user.click(screen.getByRole('button', { name: 'Save project' }));

    expect(screen.getByRole('alert')).toHaveTextContent(
      'Use an HTTPS or SSH GitHub remote URL without embedded credentials.',
    );
    expect(onCreate).not.toHaveBeenCalled();
  });

  it('requires a credential reference for write access', async () => {
    const onCreate = vi.fn();
    const user = userEvent.setup();
    render(<ProjectForm onCreate={onCreate} />);

    await user.type(screen.getByLabelText('Project name'), 'Spec Lathe foundation');
    await user.type(
      screen.getByLabelText(/Repository URL/),
      'https://github.com/example/spec-lathe.git',
    );
    await user.type(screen.getByLabelText('PRD Markdown'), '# Requirements\n\nBuild a thing.');
    await user.selectOptions(screen.getByLabelText('Repository access'), 'write');
    await user.click(screen.getByRole('button', { name: 'Save project' }));

    expect(screen.getByRole('alert')).toHaveTextContent(
      'Write access requires a reference to a credential held in the VM.',
    );
    expect(onCreate).not.toHaveBeenCalled();
  });

  it('submits the project, repository, and PRD fields', async () => {
    const onCreate = vi.fn();
    const user = userEvent.setup();
    render(<ProjectForm onCreate={onCreate} />);

    await user.type(screen.getByLabelText('Project name'), 'Spec Lathe foundation');
    await user.type(
      screen.getByLabelText(/Repository URL/),
      'https://github.com/example/spec-lathe.git',
    );
    await user.clear(screen.getByLabelText('Base branch'));
    await user.type(screen.getByLabelText('Base branch'), 'release/v1');
    await user.type(screen.getByLabelText('PRD Markdown'), '# Requirements\n\nBuild a thing.');
    await user.click(screen.getByRole('button', { name: 'Save project' }));

    await waitFor(() => {
      expect(onCreate).toHaveBeenCalledWith({
        name: 'Spec Lathe foundation',
        prdMarkdown: '# Requirements\n\nBuild a thing.',
        repoUrl: 'https://github.com/example/spec-lathe.git',
        baseBranch: 'release/v1',
        repoAccess: 'read',
      });
    });
  });
});
