import { useState, type FormEvent } from 'react';
import { validatePlanContent, type PlanContent } from '../../shared/plan';

interface PlanImportProps {
  onImport: (plan: PlanContent) => Promise<void> | void;
  busy?: boolean;
}

export function PlanImport({ onImport, busy = false }: PlanImportProps) {
  const [raw, setRaw] = useState('');
  const [message, setMessage] = useState<string | null>(null);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setMessage(null);

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      setMessage('That is not valid JSON.');
      return;
    }

    const validation = validatePlanContent(parsed);
    if (!validation.plan || !validation.valid) {
      setMessage(validation.issues.map((issue) => issue.message).join(' '));
      return;
    }

    await onImport(validation.plan);
    setRaw('');
  };

  return (
    <details className="panel plan-import">
      <summary>Development bridge: import a plan</summary>
      <p className="muted">
        Fallback bridge for development. Paste a plan that follows the plan contract to exercise
        approval, traceability, and persistence without the planner synthesis call.
      </p>
      <form onSubmit={handleSubmit}>
        <label className="field">
          <span className="field__label">Plan JSON</span>
          <textarea
            name="planJson"
            value={raw}
            onChange={(event) => setRaw(event.target.value)}
            rows={10}
            spellCheck={false}
            placeholder={
              '{\n  "summary": "…",\n  "designMarkdown": "…",\n  "integrationPolicy": "auto-merge",\n  "requirements": [],\n  "tasks": []\n}'
            }
          />
        </label>
        {message ? (
          <p className="form-message form-message--error" role="alert">
            {message}
          </p>
        ) : null}
        <button className="button" type="submit" disabled={busy || !raw.trim()}>
          {busy ? 'Submitting…' : 'Submit plan'}
        </button>
      </form>
    </details>
  );
}
