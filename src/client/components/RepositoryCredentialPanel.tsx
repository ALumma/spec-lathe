import { useEffect, useState, type FormEvent } from 'react';
import {
  DEFAULT_BASE_BRANCH,
  isAllowedGitHubRemoteUrl,
  isValidBranchName,
  isValidGitHubPatToken,
  type RepoAccess,
  type RepoPullRequestAccess,
} from '../../shared/repository';
import type {
  Project,
  RepoCredential,
  RepositoryAccessVerification,
  UpdateProjectRepositoryInput,
} from '../../shared/types';

interface RepositoryCredentialPanelProps {
  project: Project;
  credential: RepoCredential | null;
  patCredential: RepoCredential | null;
  verification: RepositoryAccessVerification | null;
  patVerification: RepositoryAccessVerification | null;
  busy?: string | null;
  onGenerate: () => void;
  onVerify: () => void;
  onConfigurePat: (token: string) => Promise<boolean>;
  onVerifyPat: () => void;
  onUpdateRepository: (input: UpdateProjectRepositoryInput) => Promise<boolean>;
}

function pullRequestAccessLabel(value: RepoPullRequestAccess): string {
  switch (value) {
    case 'verified':
      return 'verified (read/write)';
    case 'unchecked':
      return 'not verified';
    case 'unavailable':
      return 'unavailable';
    default:
      return 'not applicable';
  }
}

export function RepositoryCredentialPanel({
  project,
  credential,
  patCredential,
  verification,
  patVerification,
  busy = null,
  onGenerate,
  onVerify,
  onConfigurePat,
  onVerifyPat,
  onUpdateRepository,
}: RepositoryCredentialPanelProps) {
  const writeAccess = project.repoAccess === 'write';
  const working =
    busy === 'credential' ||
    busy === 'verify-repo' ||
    busy === 'repository-settings' ||
    busy === 'pat' ||
    busy === 'verify-pat';
  const [editing, setEditing] = useState(false);
  const [repoUrl, setRepoUrl] = useState(project.repoUrl ?? '');
  const [baseBranch, setBaseBranch] = useState(project.baseBranch);
  const [repoAccess, setRepoAccess] = useState<RepoAccess>(project.repoAccess);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [patToken, setPatToken] = useState('');
  const [patError, setPatError] = useState<string | null>(null);
  const [savingPat, setSavingPat] = useState(false);

  useEffect(() => {
    setRepoUrl(project.repoUrl ?? '');
    setBaseBranch(project.baseBranch);
    setRepoAccess(project.repoAccess);
  }, [project]);

  const resetForm = () => {
    setRepoUrl(project.repoUrl ?? '');
    setBaseBranch(project.baseBranch);
    setRepoAccess(project.repoAccess);
    setFormError(null);
    setEditing(false);
  };

  const handleSave = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmedUrl = repoUrl.trim();
    const trimmedBranch = baseBranch.trim() || DEFAULT_BASE_BRANCH;

    if (!isAllowedGitHubRemoteUrl(trimmedUrl)) {
      setFormError('Use an HTTPS or SSH GitHub remote URL without embedded credentials.');
      return;
    }
    if (!isValidBranchName(trimmedBranch)) {
      setFormError('Use a valid Git base branch name.');
      return;
    }

    setFormError(null);
    setSaving(true);
    try {
      const saved = await onUpdateRepository({
        repoUrl: trimmedUrl,
        baseBranch: trimmedBranch,
        repoAccess,
      });
      if (saved) setEditing(false);
    } finally {
      setSaving(false);
    }
  };

  const handleSavePat = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const token = patToken.trim();
    if (!isValidGitHubPatToken(token)) {
      setPatError('Enter a fine-grained GitHub token beginning with github_pat_.');
      return;
    }
    setPatError(null);
    setSavingPat(true);
    try {
      const saved = await onConfigurePat(token);
      if (saved) {
        setPatToken('');
      } else {
        setPatError('The GitHub token was not saved. Check the error details and try again.');
      }
    } finally {
      setSavingPat(false);
    }
  };

  return (
    <section className="panel credential-panel" aria-labelledby="repository-credential-title">
      <div className="section-heading">
        <div>
          <p className="eyebrow">Repository</p>
          <h2 id="repository-credential-title">Repository access</h2>
        </div>
        <div className="credential-heading-actions">
          <span className="count">{project.repoAccess} access</span>
          <button
            className="button"
            type="button"
            onClick={() => (editing ? resetForm() : setEditing(true))}
            disabled={working || saving}
          >
            {editing ? 'Cancel edit' : 'Edit repository'}
          </button>
        </div>
      </div>

      {editing ? (
        <form className="credential-form" onSubmit={handleSave}>
          <label className="field">
            <span className="field__label">Repository URL</span>
            <input
              name="repoUrl"
              value={repoUrl}
              onChange={(event) => setRepoUrl(event.target.value)}
              placeholder="git@github.com:owner/repository.git"
              autoComplete="off"
              spellCheck={false}
            />
            <span className="field__hint">
              HTTPS or SSH GitHub remote. Do not put credentials in the URL.
            </span>
          </label>

          <label className="field">
            <span className="field__label">Base branch</span>
            <input
              name="baseBranch"
              value={baseBranch}
              onChange={(event) => setBaseBranch(event.target.value)}
              placeholder={DEFAULT_BASE_BRANCH}
              autoComplete="off"
              spellCheck={false}
            />
          </label>

          <label className="field">
            <span className="field__label">Repository access</span>
            <select
              name="repoAccess"
              value={repoAccess}
              onChange={(event) => setRepoAccess(event.target.value as RepoAccess)}
            >
              <option value="read">Read-only</option>
              <option value="write">Read-write</option>
            </select>
            <span className="field__hint">
              Changing the remote, branch, or access level requires re-verifying credentials.
            </span>
          </label>

          {formError ? (
            <p className="form-message form-message--error" role="alert">
              {formError}
            </p>
          ) : null}

          <div className="credential-actions">
            <button className="button button--primary" type="submit" disabled={saving || working}>
              {saving ? 'Saving…' : 'Save repository settings'}
            </button>
            <button className="button" type="button" onClick={resetForm} disabled={saving}>
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <>
          <dl className="inspector-list credential-meta">
            <div>
              <dt>Remote</dt>
              <dd>{project.repoUrl ?? 'not configured'}</dd>
            </div>
            <div>
              <dt>Base branch</dt>
              <dd>{project.baseBranch}</dd>
            </div>
            <div>
              <dt>Deploy key</dt>
              <dd>{credential ? credential.status : 'not generated'}</dd>
            </div>
            <div>
              <dt>GitHub PAT</dt>
              <dd>{patCredential ? patCredential.status : 'not configured'}</dd>
            </div>
            <div>
              <dt>Pull requests</dt>
              <dd>{pullRequestAccessLabel(patCredential?.pullRequestAccess ?? 'unchecked')}</dd>
            </div>
          </dl>

          {!credential ? (
            <>
              <p className="muted">
                {writeAccess
                  ? 'Write access requires a verified repository credential. Spec Lathe generates deploy keys inside the VM; the private half never leaves the guest. PR automation needs a fine-grained GitHub PAT.'
                  : 'Public read-only repositories can be verified without a key. Generate a deploy key for a private repository.'}
              </p>
              <div className="credential-actions">
                <button
                  className={writeAccess ? 'button button--primary' : 'button'}
                  type="button"
                  onClick={onGenerate}
                  disabled={working}
                >
                  {busy === 'credential' ? 'Generating…' : 'Generate deploy key'}
                </button>
                {!writeAccess ? (
                  <button
                    className="button button--primary"
                    type="button"
                    onClick={onVerify}
                    disabled={working}
                  >
                    {busy === 'verify-repo' ? 'Verifying…' : 'Verify access'}
                  </button>
                ) : null}
              </div>
            </>
          ) : (
            <>
              <p className="muted">
                Add this public key to the GitHub repository under{' '}
                <strong>Settings → Deploy keys → Add deploy key</strong>.
                {writeAccess ? ' Enable “Allow write access”.' : ''} The private key stays inside
                the VM.
              </p>
              <pre className="credential-public-key">{credential.publicKey}</pre>
              <button
                className="button button--primary"
                type="button"
                onClick={onVerify}
                disabled={working}
              >
                {busy === 'verify-repo' ? 'Verifying…' : 'Verify access'}
              </button>
            </>
          )}

          {verification ? (
            <p
              className={
                verification.ok
                  ? 'form-message form-message--success'
                  : 'form-message form-message--error'
              }
              role={verification.ok ? 'status' : 'alert'}
            >
              {verification.message}
            </p>
          ) : null}

          <div className="pat-credential">
            <h3>GitHub PAT automation</h3>
            <p className="muted">
              PR creation and automatic merging require a fine-grained GitHub PAT with Metadata
              read, Contents read/write, and Pull requests read/write permissions. The token is
              stored only inside the VM and is never shown again.
            </p>
            <form className="credential-form" onSubmit={handleSavePat}>
              <label className="field">
                <span className="field__label">GitHub fine-grained PAT</span>
                <input
                  name="patToken"
                  type="password"
                  value={patToken}
                  onChange={(event) => setPatToken(event.target.value)}
                  placeholder="github_pat_…"
                  autoComplete="off"
                  spellCheck={false}
                />
                <span className="field__hint">
                  {patCredential
                    ? `PAT status: ${patCredential.status}. Saving a new token replaces it and requires verification.`
                    : 'Saving stores the token in the VM and sets it as the active project credential.'}
                </span>
              </label>
              {patError ? (
                <p className="form-message form-message--error" role="alert">
                  {patError}
                </p>
              ) : null}
              <div className="credential-actions">
                <button
                  className="button button--primary"
                  type="submit"
                  disabled={savingPat || working}
                >
                  {savingPat || busy === 'pat' ? 'Saving token…' : 'Save GitHub token'}
                </button>
                {patCredential ? (
                  <button className="button" type="button" onClick={onVerifyPat} disabled={working}>
                    {busy === 'verify-pat' ? 'Verifying PAT…' : 'Verify PAT'}
                  </button>
                ) : null}
              </div>
            </form>
            {patVerification ? (
              <p
                className={
                  patVerification.ok
                    ? 'form-message form-message--success'
                    : 'form-message form-message--error'
                }
                role={patVerification.ok ? 'status' : 'alert'}
              >
                {patVerification.message}
              </p>
            ) : null}
          </div>
        </>
      )}
    </section>
  );
}
