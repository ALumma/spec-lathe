import type { Project, RepoCredential, RepositoryAccessVerification } from '../../shared/types';

interface RepositoryCredentialPanelProps {
  project: Project;
  credential: RepoCredential | null;
  verification: RepositoryAccessVerification | null;
  busy?: string | null;
  onGenerate: () => void;
  onVerify: () => void;
}

export function RepositoryCredentialPanel({
  project,
  credential,
  verification,
  busy = null,
  onGenerate,
  onVerify,
}: RepositoryCredentialPanelProps) {
  const writeAccess = project.repoAccess === 'write';
  const working = busy === 'credential' || busy === 'verify-repo';

  return (
    <section className="panel credential-panel" aria-labelledby="repository-credential-title">
      <div className="section-heading">
        <div>
          <p className="eyebrow">Repository</p>
          <h2 id="repository-credential-title">Repository access</h2>
        </div>
        <span className="count">{project.repoAccess} access</span>
      </div>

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
      </dl>

      {!credential ? (
        <>
          <p className="muted">
            {writeAccess
              ? 'Write access requires an SSH deploy key with write permission. Spec Lathe generates the key inside the VM; the private half never leaves the guest.'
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
            {writeAccess ? ' Enable “Allow write access”.' : ''} The private key stays inside the
            VM.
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
    </section>
  );
}
