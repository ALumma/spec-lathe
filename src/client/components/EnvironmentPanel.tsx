import { useState, type FormEvent } from 'react';
import type { EnvironmentState } from '../../shared/environment';
import {
  environmentSecretValueSchema,
  isValidEnvironmentVariableName,
} from '../../shared/environment';
import { StatusBadge } from './StatusBadge';

interface EnvironmentPanelProps {
  environment: EnvironmentState;
  busy: string | null;
  onRefresh: () => void | Promise<void>;
  onVmStart: () => void | Promise<void>;
  onVmStop: () => void | Promise<void>;
  onVmHealth: () => void | Promise<void>;
  onSetVariable: (name: string, value: string) => Promise<boolean>;
  onDeleteVariable: (name: string) => Promise<boolean>;
  onSetSecret: (name: string, value: string) => Promise<boolean>;
  onDeleteSecret: (name: string) => Promise<boolean>;
}

function formatDate(value: string | null): string {
  return value ? new Date(value).toLocaleString() : 'never';
}

export function EnvironmentPanel({
  environment,
  busy,
  onRefresh,
  onVmStart,
  onVmStop,
  onVmHealth,
  onSetVariable,
  onDeleteVariable,
  onSetSecret,
  onDeleteSecret,
}: EnvironmentPanelProps) {
  const working = busy !== null;
  const canEdit = environment.canEdit && !working;
  const vmConfigured = environment.vm.configured;
  const instance = environment.vm.instance;
  const config = environment.vm.config;
  const [variableName, setVariableName] = useState('');
  const [variableValue, setVariableValue] = useState('');
  const [variableError, setVariableError] = useState<string | null>(null);
  const [secretName, setSecretName] = useState('');
  const [secretValue, setSecretValue] = useState('');
  const [secretError, setSecretError] = useState<string | null>(null);

  const handleVariableSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const name = variableName.trim();
    if (!isValidEnvironmentVariableName(name)) {
      setVariableError(
        'Use a name that starts with a letter or underscore and contains only letters, digits, and underscores.',
      );
      return;
    }
    setVariableError(null);
    const saved = await onSetVariable(name, variableValue);
    if (saved) {
      setVariableName('');
      setVariableValue('');
    } else {
      setVariableError(
        'The environment variable was not saved. Check the error details and retry.',
      );
    }
  };

  const handleSecretSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const name = secretName.trim();
    if (!isValidEnvironmentVariableName(name)) {
      setSecretError(
        'Use a name that starts with a letter or underscore and contains only letters, digits, and underscores.',
      );
      return;
    }
    const validation = environmentSecretValueSchema.safeParse(secretValue);
    if (!validation.success) {
      setSecretError(validation.error.issues[0]?.message ?? 'Enter a valid secret value.');
      return;
    }
    setSecretError(null);
    const saved = await onSetSecret(name, secretValue);
    if (saved) {
      setSecretName('');
      setSecretValue('');
    } else {
      setSecretError(
        'The secret was not saved. Check the error details and retry; the entered value was kept.',
      );
    }
  };

  return (
    <section className="panel environment-panel" aria-labelledby="environment-title">
      <div className="section-heading">
        <div>
          <p className="eyebrow">Environment</p>
          <h2 id="environment-title">VM and environment</h2>
        </div>
        <div className="environment-heading-actions">
          <span className="count">
            {environment.variables.length} vars · {environment.secrets.length} secrets
          </span>
          <button
            className="button"
            type="button"
            onClick={() => void onRefresh()}
            disabled={working}
          >
            Refresh environment
          </button>
        </div>
      </div>

      {!environment.canEdit ? (
        <p className="notice notice--info">
          Environment configuration is frozen while run {environment.activeRunId?.slice(0, 8)} is
          active. Stop the run to edit variables or secrets.
        </p>
      ) : null}

      <div className="environment-section">
        <div className="environment-section__heading">
          <h3>VM lifecycle</h3>
          {instance ? (
            <StatusBadge status={instance.status} label={instance.status} />
          ) : (
            <span className="count">{vmConfigured ? 'not reconciled' : 'not configured'}</span>
          )}
        </div>

        {vmConfigured ? (
          <dl className="inspector-list credential-meta environment-meta">
            <div>
              <dt>Provider</dt>
              <dd>{config?.provider ?? instance?.provider ?? 'tart'}</dd>
            </div>
            <div>
              <dt>VM</dt>
              <dd>{config?.vmName ?? instance?.vmName ?? 'unknown'}</dd>
            </div>
            <div>
              <dt>SSH</dt>
              <dd>
                {config
                  ? `${config.sshUser}@port ${config.sshPort}`
                  : (instance?.sshUser ?? 'unknown')}
              </dd>
            </div>
            <div>
              <dt>SSH key path</dt>
              <dd>{config?.sshKeyPath ?? 'configured on host'}</dd>
            </div>
            <div>
              <dt>Workspace root</dt>
              <dd>{config?.workspaceRoot ?? instance?.workspaceRoot ?? 'unknown'}</dd>
            </div>
            <div>
              <dt>IP address</dt>
              <dd>{instance?.ipAddress ?? 'not assigned'}</dd>
            </div>
            <div>
              <dt>Health</dt>
              <dd>{instance?.healthState ?? 'unknown'}</dd>
            </div>
            <div>
              <dt>Last started</dt>
              <dd>{formatDate(instance?.lastStartedAt ?? null)}</dd>
            </div>
            <div>
              <dt>Last stopped</dt>
              <dd>{formatDate(instance?.lastStoppedAt ?? null)}</dd>
            </div>
          </dl>
        ) : (
          <p className="notice">
            Tart VM is not configured. Set SPEC_LATHE_TART_VM_NAME and SPEC_LATHE_VM_SSH_KEY_PATH in
            the host .env file to enable VM lifecycle controls and VM-stored secrets.
          </p>
        )}

        {instance?.error ? <p className="notice notice--error">{instance.error}</p> : null}

        <div className="credential-actions environment-actions">
          <button
            className="button button--primary"
            type="button"
            onClick={() => void onVmStart()}
            disabled={working || !vmConfigured}
          >
            {busy === 'vm-start' ? 'Starting VM…' : 'Start VM'}
          </button>
          <button
            className="button"
            type="button"
            onClick={() => void onVmHealth()}
            disabled={working || !vmConfigured}
          >
            {busy === 'vm-health' ? 'Checking health…' : 'Check VM health'}
          </button>
          <button
            className="button button--danger"
            type="button"
            onClick={() => void onVmStop()}
            disabled={working || !vmConfigured || !environment.canEdit}
          >
            {busy === 'vm-stop' ? 'Stopping VM…' : 'Stop VM'}
          </button>
        </div>
        {!environment.canEdit ? (
          <p className="fine-print">
            Stop the active run before stopping the VM. Start and health checks remain available.
          </p>
        ) : null}
      </div>

      <div className="environment-section">
        <div className="environment-section__heading">
          <h3>Environment variables</h3>
          <span className="count">{environment.variables.length}</span>
        </div>
        <p className="fine-print">
          Non-secret variables are exposed to agent shell and test commands in the shared VM.
        </p>
        {environment.variables.length === 0 ? (
          <p className="empty-state">No environment variables configured.</p>
        ) : (
          <ul className="environment-list">
            {environment.variables.map((variable) => (
              <li key={variable.name}>
                <div className="environment-list__entry">
                  <code>{variable.name}</code>
                  <span>{variable.value || '(empty)'}</span>
                </div>
                <button
                  className="button button--danger"
                  type="button"
                  aria-label={`Remove variable ${variable.name}`}
                  onClick={() => void onDeleteVariable(variable.name)}
                  disabled={!canEdit}
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>
        )}
        <form className="environment-form" onSubmit={(event) => void handleVariableSubmit(event)}>
          <label className="field">
            <span className="field__label">Environment variable name</span>
            <input
              name="environmentVariableName"
              value={variableName}
              onChange={(event) => setVariableName(event.target.value)}
              placeholder="API_BASE_URL"
              autoComplete="off"
              spellCheck={false}
              disabled={!canEdit}
            />
          </label>
          <label className="field">
            <span className="field__label">Environment variable value</span>
            <input
              name="environmentVariableValue"
              value={variableValue}
              onChange={(event) => setVariableValue(event.target.value)}
              placeholder="https://example.test"
              autoComplete="off"
              spellCheck={false}
              disabled={!canEdit}
            />
          </label>
          <button className="button button--primary" type="submit" disabled={!canEdit}>
            {busy === 'env-variable' ? 'Saving variable…' : 'Save variable'}
          </button>
        </form>
        {variableError ? (
          <p className="form-message form-message--error" role="alert">
            {variableError}
          </p>
        ) : null}
      </div>

      <div className="environment-section">
        <div className="environment-section__heading">
          <h3>Secrets</h3>
          <span className="count">{environment.secrets.length}</span>
        </div>
        <p className="fine-print">
          Secret values (at least 8 characters, no trailing newline) are sent to the VM over stdin,
          stored in restricted files, and never persisted in SQLite or displayed here. Agent shell
          and test commands receive them as environment variables.
        </p>
        {!vmConfigured ? (
          <p className="notice notice--info">Secrets require a configured Tart VM.</p>
        ) : null}
        {environment.secrets.length === 0 ? (
          <p className="empty-state">No secrets configured.</p>
        ) : (
          <ul className="environment-list">
            {environment.secrets.map((secret) => (
              <li key={secret.name}>
                <div className="environment-list__entry">
                  <code>{secret.name}</code>
                  <span>{secret.vmPath}</span>
                  <span className="environment-list__meta">
                    updated {formatDate(secret.updatedAt)}
                  </span>
                </div>
                <button
                  className="button button--danger"
                  type="button"
                  aria-label={`Remove secret ${secret.name}`}
                  onClick={() => void onDeleteSecret(secret.name)}
                  disabled={!canEdit || !vmConfigured}
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>
        )}
        <form className="environment-form" onSubmit={(event) => void handleSecretSubmit(event)}>
          <label className="field">
            <span className="field__label">Secret name</span>
            <input
              name="environmentSecretName"
              value={secretName}
              onChange={(event) => setSecretName(event.target.value)}
              placeholder="DEPLOY_API_TOKEN"
              autoComplete="off"
              spellCheck={false}
              disabled={!canEdit || !vmConfigured}
            />
          </label>
          <label className="field">
            <span className="field__label">Secret value</span>
            <input
              name="environmentSecretValue"
              type="password"
              value={secretValue}
              onChange={(event) => setSecretValue(event.target.value)}
              autoComplete="new-password"
              disabled={!canEdit || !vmConfigured}
            />
          </label>
          <button
            className="button button--primary"
            type="submit"
            disabled={!canEdit || !vmConfigured}
          >
            {busy === 'env-secret' ? 'Saving secret…' : 'Save secret'}
          </button>
        </form>
        {secretError ? (
          <p className="form-message form-message--error" role="alert">
            {secretError}
          </p>
        ) : null}
      </div>
    </section>
  );
}
