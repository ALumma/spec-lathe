import { useState, type FormEvent } from 'react';
import {
  DEFAULT_BASE_BRANCH,
  isAllowedGitHubRemoteUrl,
  isValidBranchName,
  type RepoAccess,
} from '../../shared/repository';
import type { CreateProjectInput } from '../../shared/types';

interface ProjectFormProps {
  onCreate: (input: CreateProjectInput) => Promise<void> | void;
  busy?: boolean;
}

export function ProjectForm({ onCreate, busy = false }: ProjectFormProps) {
  const [name, setName] = useState('');
  const [repoUrl, setRepoUrl] = useState('');
  const [baseBranch, setBaseBranch] = useState(DEFAULT_BASE_BRANCH);
  const [repoAccess, setRepoAccess] = useState<RepoAccess>('read');
  const [credentialRef, setCredentialRef] = useState('');
  const [prdMarkdown, setPrdMarkdown] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [readingFile, setReadingFile] = useState(false);

  const handleFile = async (file: File | undefined) => {
    if (!file) return;
    setReadingFile(true);
    setFormError(null);
    try {
      const text = await file.text();
      setPrdMarkdown(text);
      if (!name) {
        setName(file.name.replace(/\.(md|markdown|txt)$/i, ''));
      }
    } catch {
      setFormError('Could not read that file.');
    } finally {
      setReadingFile(false);
    }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!name.trim()) {
      setFormError('Give the project a name.');
      return;
    }
    if (!prdMarkdown.trim()) {
      setFormError('Paste or upload a Markdown PRD.');
      return;
    }

    const trimmedRepoUrl = repoUrl.trim();
    if (!trimmedRepoUrl) {
      setFormError('Enter the GitHub repository URL.');
      return;
    }
    if (!isAllowedGitHubRemoteUrl(trimmedRepoUrl)) {
      setFormError('Use an HTTPS or SSH GitHub remote URL without embedded credentials.');
      return;
    }

    const trimmedBranch = baseBranch.trim() || DEFAULT_BASE_BRANCH;
    if (!isValidBranchName(trimmedBranch)) {
      setFormError('Use a valid Git base branch name.');
      return;
    }

    const trimmedCredentialRef = credentialRef.trim();
    if (repoAccess === 'write' && !trimmedCredentialRef) {
      setFormError('Write access requires a reference to a credential held in the VM.');
      return;
    }

    setFormError(null);
    await onCreate({
      name: name.trim(),
      prdMarkdown,
      repoUrl: trimmedRepoUrl,
      baseBranch: trimmedBranch,
      repoAccess,
      ...(trimmedCredentialRef ? { credentialRef: trimmedCredentialRef } : {}),
    });
  };

  return (
    <form className="panel project-form" onSubmit={handleSubmit}>
      <div className="panel__heading">
        <div>
          <p className="eyebrow">New project</p>
          <h2>Start from a PRD</h2>
        </div>
      </div>

      <label className="field">
        <span className="field__label">Project name</span>
        <input
          name="projectName"
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="Internal tools overhaul"
          autoComplete="off"
        />
      </label>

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
      </label>

      <label className="field">
        <span className="field__label">Credential reference</span>
        <input
          name="credentialRef"
          value={credentialRef}
          onChange={(event) => setCredentialRef(event.target.value)}
          placeholder="vm:spec-lathe/project-deploy-key"
          autoComplete="off"
          spellCheck={false}
        />
        <span className="field__hint">
          Reference only, never a private key or token. Required for read-write access.
        </span>
      </label>

      <label className="field">
        <span className="field__label">PRD file</span>
        <input
          name="prdFile"
          type="file"
          accept=".md,.markdown,.txt,text/markdown,text/plain"
          onChange={(event) => void handleFile(event.target.files?.[0])}
          disabled={readingFile}
        />
      </label>

      <label className="field">
        <span className="field__label">PRD Markdown</span>
        <textarea
          name="prdMarkdown"
          value={prdMarkdown}
          onChange={(event) => setPrdMarkdown(event.target.value)}
          placeholder="# Requirements&#10;&#10;Describe the product, constraints, and acceptance criteria…"
          rows={12}
        />
      </label>

      {formError ? (
        <p className="form-message form-message--error" role="alert">
          {formError}
        </p>
      ) : null}

      <button className="button button--primary" type="submit" disabled={busy || readingFile}>
        {busy ? 'Creating…' : 'Save project'}
      </button>
    </form>
  );
}
