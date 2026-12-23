import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { AgentTemplateSummary } from '../../shared/types';
import { AgentTemplateEditor } from './AgentTemplateEditor';

const templates: AgentTemplateSummary[] = [
  {
    key: 'planner',
    name: 'Planner',
    role: 'planner',
    description: 'Fixed project planner.',
    locked: true,
    tools: ['user_chat', 'repo_inspect'],
    permissions: ['project.read'],
    maxTurns: 120,
    hash: 'a'.repeat(64),
    systemPrompt: 'Plan the project carefully.',
  },
  {
    key: 'worker',
    name: 'Worker',
    role: 'worker',
    description: 'Implements scoped changes.',
    locked: false,
    tools: ['repo_read', 'repo_write'],
    permissions: ['workspace.read', 'workspace.write'],
    maxTurns: 80,
    hash: 'b'.repeat(64),
    systemPrompt: 'Implement the task.',
  },
];

describe('AgentTemplateEditor', () => {
  it('keeps the planner inspect-only and makes configurable templates editable', async () => {
    const user = userEvent.setup();
    render(
      <AgentTemplateEditor
        templates={templates}
        busy={false}
        onCreate={vi.fn().mockResolvedValue(true)}
        onUpdate={vi.fn().mockResolvedValue(true)}
      />,
    );

    expect(screen.getByText('planner · locked')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Edit Planner template' })).not.toBeInTheDocument();
    expect(screen.getByText('Plan the project carefully.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit Worker template' })).toBeEnabled();

    await user.click(screen.getByRole('button', { name: 'Edit Worker template' }));
    expect(screen.getByText('Editing Worker')).toBeInTheDocument();
    expect(screen.getByLabelText('Template name')).toHaveValue('Worker');
    expect(screen.getByLabelText('Template role')).toHaveValue('worker');
  });

  it('creates a template from the form with parsed list fields', async () => {
    const onCreate = vi.fn().mockResolvedValue(true);
    const user = userEvent.setup();
    render(
      <AgentTemplateEditor
        templates={templates}
        busy={false}
        onCreate={onCreate}
        onUpdate={vi.fn().mockResolvedValue(true)}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'New template' }));
    await user.type(screen.getByLabelText('Template key'), 'builder');
    await user.type(screen.getByLabelText('Template name'), 'Builder');
    await user.clear(screen.getByLabelText('Template role'));
    await user.type(screen.getByLabelText('Template role'), 'builder');
    await user.type(screen.getByLabelText('Template description'), 'Builds scoped changes.');
    await user.clear(screen.getByLabelText('Max turns'));
    await user.type(screen.getByLabelText('Max turns'), '42');
    await user.type(screen.getByLabelText('Template tools'), 'repo_read, repo_write\nrepo_read');
    await user.type(screen.getByLabelText('Template permissions'), 'workspace.read');
    await user.type(screen.getByLabelText('System prompt'), 'You are a builder.');
    await user.click(screen.getByRole('button', { name: 'Create template' }));

    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith({
        key: 'builder',
        name: 'Builder',
        role: 'builder',
        description: 'Builds scoped changes.',
        tools: ['repo_read', 'repo_write'],
        permissions: ['workspace.read'],
        maxTurns: 42,
        systemPrompt: 'You are a builder.',
      }),
    );
    await waitFor(() => expect(screen.queryByText('New agent template')).not.toBeInTheDocument());
  });

  it('rejects empty, fractional, and out-of-range maxTurns instead of coercing them', async () => {
    const onUpdate = vi.fn().mockResolvedValue(true);
    const user = userEvent.setup();
    render(
      <AgentTemplateEditor
        templates={templates}
        busy={false}
        onCreate={vi.fn().mockResolvedValue(true)}
        onUpdate={onUpdate}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Edit Worker template' }));
    const maxTurns = screen.getByLabelText('Max turns');
    await user.clear(maxTurns);
    await user.click(screen.getByRole('button', { name: 'Save template' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Max turns must be a whole number between 1 and 1000.',
    );
    expect(onUpdate).not.toHaveBeenCalled();

    await user.type(maxTurns, '12.5');
    await user.click(screen.getByRole('button', { name: 'Save template' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Max turns must be a whole number between 1 and 1000.',
    );
    expect(onUpdate).not.toHaveBeenCalled();

    await user.clear(maxTurns);
    await user.type(maxTurns, '1001');
    await user.click(screen.getByRole('button', { name: 'Save template' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Max turns must be a whole number between 1 and 1000.',
    );
    expect(onUpdate).not.toHaveBeenCalled();

    await user.clear(maxTurns);
    await user.type(maxTurns, '50');
    await user.click(screen.getByRole('button', { name: 'Save template' }));
    await waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(1));
    expect(onUpdate.mock.calls[0]?.[1]).toMatchObject({ maxTurns: 50 });
  });

  it('updates an editable template and keeps the form open when saving fails', async () => {
    const onUpdate = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const user = userEvent.setup();
    render(
      <AgentTemplateEditor
        templates={templates}
        busy={false}
        onCreate={vi.fn().mockResolvedValue(true)}
        onUpdate={onUpdate}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Edit Worker template' }));
    const nameInput = screen.getByLabelText('Template name');
    await user.clear(nameInput);
    await user.type(nameInput, 'Senior Worker');
    const prompt = screen.getByLabelText('System prompt');
    await user.clear(prompt);
    await user.type(prompt, 'Do senior work.');
    await user.click(screen.getByRole('button', { name: 'Save template' }));

    await waitFor(() =>
      expect(onUpdate).toHaveBeenLastCalledWith('worker', {
        name: 'Senior Worker',
        role: 'worker',
        description: 'Implements scoped changes.',
        tools: ['repo_read', 'repo_write'],
        permissions: ['workspace.read', 'workspace.write'],
        maxTurns: 80,
        systemPrompt: 'Do senior work.',
      }),
    );
    expect(screen.getByText('Editing Worker')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Save template' }));
    await waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByText('Editing Worker')).not.toBeInTheDocument());
  });
});
