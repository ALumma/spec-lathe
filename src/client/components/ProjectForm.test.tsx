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

  it('submits the project name and PRD', async () => {
    const onCreate = vi.fn();
    const user = userEvent.setup();
    render(<ProjectForm onCreate={onCreate} />);

    await user.type(screen.getByLabelText('Project name'), 'Spec Lathe foundation');
    await user.type(screen.getByLabelText('PRD Markdown'), '# Requirements\n\nBuild a thing.');
    await user.click(screen.getByRole('button', { name: 'Save project' }));

    await waitFor(() => {
      expect(onCreate).toHaveBeenCalledWith({
        name: 'Spec Lathe foundation',
        prdMarkdown: '# Requirements\n\nBuild a thing.',
      });
    });
  });
});
