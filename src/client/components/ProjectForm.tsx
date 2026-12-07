import { useState, type FormEvent } from 'react';
import type { CreateProjectInput } from '../../shared/types';

interface ProjectFormProps {
  onCreate: (input: CreateProjectInput) => Promise<void> | void;
  busy?: boolean;
}

export function ProjectForm({ onCreate, busy = false }: ProjectFormProps) {
  const [name, setName] = useState('');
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
    setFormError(null);
    await onCreate({ name: name.trim(), prdMarkdown });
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
