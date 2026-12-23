import { useState, type FormEvent } from 'react';
import type { AgentTemplateInput, CreateAgentTemplateInput } from '../../shared/templates';
import type { AgentTemplateSummary } from '../../shared/types';

interface AgentTemplateEditorProps {
  templates: AgentTemplateSummary[];
  busy: boolean;
  onCreate: (input: CreateAgentTemplateInput) => Promise<boolean>;
  onUpdate: (key: string, input: AgentTemplateInput) => Promise<boolean>;
}

interface Draft {
  key: string;
  name: string;
  role: string;
  description: string;
  tools: string;
  permissions: string;
  maxTurns: string;
  systemPrompt: string;
}

type EditorMode = { kind: 'create' } | { kind: 'edit'; key: string } | null;

function emptyDraft(): Draft {
  return {
    key: '',
    name: '',
    role: 'worker',
    description: '',
    tools: '',
    permissions: '',
    maxTurns: '40',
    systemPrompt: '',
  };
}

function draftFromTemplate(template: AgentTemplateSummary): Draft {
  return {
    key: template.key,
    name: template.name,
    role: template.role,
    description: template.description,
    tools: template.tools.join(', '),
    permissions: template.permissions.join(', '),
    maxTurns: String(template.maxTurns),
    systemPrompt: template.systemPrompt,
  };
}

function parseList(value: string): string[] {
  return [
    ...new Set(
      value
        .split(/[\n,]+/)
        .map((entry) => entry.trim())
        .filter(Boolean),
    ),
  ];
}

function parseDraft(draft: Draft): { input: AgentTemplateInput | null; error: string | null } {
  const maxTurnsText = draft.maxTurns.trim();
  const parsedMaxTurns = Number(maxTurnsText);
  if (
    maxTurnsText === '' ||
    !Number.isFinite(parsedMaxTurns) ||
    !Number.isInteger(parsedMaxTurns) ||
    parsedMaxTurns < 1 ||
    parsedMaxTurns > 1000
  ) {
    return {
      input: null,
      error: 'Max turns must be a whole number between 1 and 1000.',
    };
  }
  return {
    input: {
      name: draft.name.trim(),
      role: draft.role.trim(),
      description: draft.description.trim(),
      tools: parseList(draft.tools),
      permissions: parseList(draft.permissions),
      maxTurns: parsedMaxTurns,
      systemPrompt: draft.systemPrompt,
    },
    error: null,
  };
}

export function AgentTemplateEditor({
  templates,
  busy,
  onCreate,
  onUpdate,
}: AgentTemplateEditorProps) {
  const [mode, setMode] = useState<EditorMode>(null);
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [formError, setFormError] = useState<string | null>(null);

  const updateDraft = (field: keyof Draft, value: string) => {
    setDraft((current) => ({ ...current, [field]: value }));
    if (formError) setFormError(null);
  };

  const startCreate = () => {
    setDraft(emptyDraft());
    setFormError(null);
    setMode({ kind: 'create' });
  };

  const startEdit = (template: AgentTemplateSummary) => {
    setDraft(draftFromTemplate(template));
    setFormError(null);
    setMode({ kind: 'edit', key: template.key });
  };

  const cancel = () => {
    setFormError(null);
    setMode(null);
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!mode || busy) return;
    const parsed = parseDraft(draft);
    if (!parsed.input) {
      setFormError(parsed.error);
      return;
    }
    setFormError(null);
    const saved =
      mode.kind === 'create'
        ? await onCreate({ key: draft.key.trim(), ...parsed.input })
        : await onUpdate(mode.key, parsed.input);
    if (saved) {
      setFormError(null);
      setMode(null);
    }
  };

  const form = (
    <form className="template-editor__form" noValidate onSubmit={(event) => void submit(event)}>
      {mode?.kind === 'create' ? (
        <div className="field">
          <label className="field__label" htmlFor="template-key">
            Template key
          </label>
          <input
            id="template-key"
            value={draft.key}
            placeholder="custom-worker"
            disabled={busy}
            onChange={(event) => updateDraft('key', event.target.value)}
          />
          <span className="field__hint">Lowercase kebab-case; used as the template filename.</span>
        </div>
      ) : null}
      <div className="field">
        <label className="field__label" htmlFor="template-name">
          Template name
        </label>
        <input
          id="template-name"
          value={draft.name}
          disabled={busy}
          onChange={(event) => updateDraft('name', event.target.value)}
        />
      </div>
      <div className="field">
        <label className="field__label" htmlFor="template-role">
          Template role
        </label>
        <input
          id="template-role"
          value={draft.role}
          disabled={busy}
          onChange={(event) => updateDraft('role', event.target.value)}
        />
        <span className="field__hint">Role used by plan validation and scheduling.</span>
      </div>
      <div className="field">
        <label className="field__label" htmlFor="template-description">
          Template description
        </label>
        <input
          id="template-description"
          value={draft.description}
          disabled={busy}
          onChange={(event) => updateDraft('description', event.target.value)}
        />
      </div>
      <div className="field">
        <label className="field__label" htmlFor="template-max-turns">
          Max turns
        </label>
        <input
          id="template-max-turns"
          type="number"
          min={1}
          max={1000}
          step={1}
          value={draft.maxTurns}
          disabled={busy}
          aria-invalid={formError ? true : undefined}
          aria-describedby={formError ? 'template-max-turns-error' : undefined}
          onChange={(event) => updateDraft('maxTurns', event.target.value)}
        />
        {formError ? (
          <p
            id="template-max-turns-error"
            className="form-message form-message--error"
            role="alert"
          >
            {formError}
          </p>
        ) : null}
      </div>
      <div className="field">
        <label className="field__label" htmlFor="template-tools">
          Template tools
        </label>
        <textarea
          id="template-tools"
          rows={2}
          value={draft.tools}
          disabled={busy}
          onChange={(event) => updateDraft('tools', event.target.value)}
        />
        <span className="field__hint">Comma or newline separated.</span>
      </div>
      <div className="field">
        <label className="field__label" htmlFor="template-permissions">
          Template permissions
        </label>
        <textarea
          id="template-permissions"
          rows={2}
          value={draft.permissions}
          disabled={busy}
          onChange={(event) => updateDraft('permissions', event.target.value)}
        />
        <span className="field__hint">Comma or newline separated; advisory only.</span>
      </div>
      <div className="field">
        <label className="field__label" htmlFor="template-system-prompt">
          System prompt
        </label>
        <textarea
          id="template-system-prompt"
          rows={7}
          value={draft.systemPrompt}
          disabled={busy}
          onChange={(event) => updateDraft('systemPrompt', event.target.value)}
        />
      </div>
      <div className="template-editor__actions">
        <button className="button button--primary" type="submit" disabled={busy}>
          {mode?.kind === 'create' ? 'Create template' : 'Save template'}
        </button>
        <button className="button" type="button" onClick={cancel} disabled={busy}>
          Cancel
        </button>
      </div>
    </form>
  );

  return (
    <section className="panel template-editor" aria-labelledby="agent-templates-title">
      <div className="section-heading">
        <div>
          <p className="eyebrow">Configuration</p>
          <h2 id="agent-templates-title">Agent templates</h2>
        </div>
        <div className="template-editor__heading-actions">
          <span className="count">{templates.length}</span>
          <button
            className="button"
            type="button"
            onClick={startCreate}
            disabled={busy || mode?.kind === 'create'}
          >
            New template
          </button>
        </div>
      </div>
      <p className="fine-print">
        Configure agent templates before creating a run. Runs snapshot their effective template
        versions. The planner is locked and inspect-only.
      </p>

      {mode?.kind === 'create' ? (
        <div className="template-editor__create">
          <h3>New agent template</h3>
          {form}
        </div>
      ) : null}

      <ul className="observability-list template-editor__list">
        {templates.map((template) => {
          const readOnly = template.locked || template.role === 'planner';
          const editing = mode?.kind === 'edit' && mode.key === template.key;
          return (
            <li key={template.key}>
              {editing ? (
                <>
                  <div className="task-board__title">
                    <strong>Editing {template.name}</strong>
                    <span className="count">{template.key}</span>
                  </div>
                  {form}
                </>
              ) : (
                <>
                  <div className="task-board__title">
                    <strong>{template.name}</strong>
                    <span className="count">
                      {template.role}
                      {readOnly ? ' · locked' : ''}
                    </span>
                  </div>
                  <p className="muted">{template.description || 'No description.'}</p>
                  <p className="fine-print">
                    {template.key} · tools: {template.tools.join(', ') || 'none'} · permissions:{' '}
                    {template.permissions.join(', ') || 'none'} · max {template.maxTurns} turns ·
                    hash {template.hash.slice(0, 12)}
                  </p>
                  {readOnly ? (
                    <details className="observability-details">
                      <summary>Inspect locked template</summary>
                      <pre>{template.systemPrompt}</pre>
                    </details>
                  ) : (
                    <button
                      className="button"
                      type="button"
                      aria-label={`Edit ${template.name} template`}
                      onClick={() => startEdit(template)}
                      disabled={busy}
                    >
                      Edit template
                    </button>
                  )}
                </>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
