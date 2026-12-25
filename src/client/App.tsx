import { useCallback, useEffect, useMemo, useState } from 'react';
import type { EnvironmentState } from '../shared/environment';
import type { PlanContent } from '../shared/plan';
import { isActiveRunStatus } from '../shared/status';
import type { AgentTemplateInput, CreateAgentTemplateInput } from '../shared/templates';
import {
  filterTopologyForSlots,
  topologySlotsForCounts,
  type CommunicationEdge,
} from '../shared/topology';
import type {
  AgentTemplateSummary,
  CreateProjectInput,
  Project,
  ProjectDetail,
  RepositoryAccessVerification,
  Run,
  RunDetail,
  UpdateProjectRepositoryInput,
} from '../shared/types';
import { api, ApiRequestError } from './api';
import { AgentTemplateEditor } from './components/AgentTemplateEditor';
import { EnvironmentPanel } from './components/EnvironmentPanel';
import { ProjectForm } from './components/ProjectForm';
import { RepositoryCredentialPanel } from './components/RepositoryCredentialPanel';
import { RosterBuilder } from './components/RosterBuilder';
import { RunWorkspace } from './components/RunWorkspace';
import { TopologyEditor } from './components/TopologyEditor';

function formatError(error: unknown): string {
  if (error instanceof ApiRequestError) {
    const details = error.details as { issues?: { message?: string }[] } | undefined;
    const issues = details?.issues
      ?.map((issue) => issue.message)
      .filter((message): message is string => Boolean(message));
    return issues && issues.length > 0 ? `${error.message}: ${issues.join(' ')}` : error.message;
  }
  return error instanceof Error ? error.message : 'Something went wrong.';
}

function defaultCounts(templates: AgentTemplateSummary[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const template of templates) {
    if (template.role === 'planner' || template.locked) continue;
    counts[template.key] =
      template.role === 'worker'
        ? 2
        : template.role === 'reviewer' || template.role === 'tester'
          ? 1
          : 0;
  }
  return counts;
}

function plannerAgentId(detail: RunDetail): string | null {
  return (
    detail.roster.find((agent) => agent.role === 'planner')?.id ?? detail.roster[0]?.id ?? null
  );
}

export default function App() {
  const [templates, setTemplates] = useState<AgentTemplateSummary[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [environment, setEnvironment] = useState<EnvironmentState | null>(null);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [projectDetail, setProjectDetail] = useState<ProjectDetail | null>(null);
  const [runDetail, setRunDetail] = useState<RunDetail | null>(null);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [topology, setTopology] = useState<CommunicationEdge[]>([]);
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [repoVerification, setRepoVerification] = useState<RepositoryAccessVerification | null>(
    null,
  );
  const [patVerification, setPatVerification] = useState<RepositoryAccessVerification | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    const initialize = async () => {
      try {
        const [templateResponse, projectResponse, activeResponse, environmentResponse] =
          await Promise.all([
            api.listTemplates(),
            api.listProjects(),
            api.getActiveRun(),
            api.getEnvironment(),
          ]);
        if (cancelled) return;

        setTemplates(templateResponse.templates);
        setProjects(projectResponse.projects);
        setEnvironment(environmentResponse.environment);
        setCounts(defaultCounts(templateResponse.templates));

        const projectId = activeResponse.run?.projectId ?? projectResponse.projects[0]?.id ?? null;
        setSelectedProjectId(projectId);
      } catch (caught) {
        if (!cancelled) setError(formatError(caught));
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void initialize();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!selectedProjectId) {
      setProjectDetail(null);
      setRunDetail(null);
      setSelectedAgentId(null);
      return;
    }

    let cancelled = false;
    setProjectDetail(null);
    setRunDetail(null);
    setSelectedAgentId(null);
    setTopology([]);
    setRepoVerification(null);
    setPatVerification(null);

    const loadProject = async () => {
      try {
        const detail = await api.getProject(selectedProjectId);
        if (cancelled) return;
        setProjectDetail(detail);

        const active = detail.runs.find((run) => isActiveRunStatus(run.status));
        const target = active ?? detail.runs[0];
        if (target) {
          const run = await api.getRun(target.id);
          if (cancelled) return;
          setRunDetail(run);
          setSelectedAgentId(plannerAgentId(run));
        }
      } catch (caught) {
        if (!cancelled) setError(formatError(caught));
      }
    };

    void loadProject();
    return () => {
      cancelled = true;
    };
  }, [selectedProjectId]);

  const selectedProject =
    projectDetail?.project ?? projects.find((p) => p.id === selectedProjectId);

  const credentialReady = useMemo(() => {
    if (!selectedProject) return false;
    const credentialRef = projectDetail?.project.credentialRef ?? selectedProject.credentialRef;
    if (!credentialRef) return selectedProject.repoAccess !== 'write';
    const credential = [projectDetail?.credential, projectDetail?.patCredential].find(
      (candidate) => candidate?.id === credentialRef,
    );
    return credential?.status === 'verified';
  }, [projectDetail, selectedProject]);

  const totalAgents = useMemo(
    () => 1 + Object.values(counts).reduce((sum, count) => sum + count, 0),
    [counts],
  );

  const replaceRun = useCallback((run: Run) => {
    setProjectDetail((current) =>
      current
        ? {
            ...current,
            runs: current.runs.some((candidate) => candidate.id === run.id)
              ? current.runs.map((candidate) => (candidate.id === run.id ? run : candidate))
              : [run, ...current.runs],
          }
        : current,
    );
  }, []);

  const refreshRun = useCallback(
    async (runId: string) => {
      const [detail, environmentResponse] = await Promise.all([
        api.getRun(runId),
        api.getEnvironment(),
      ]);
      setRunDetail(detail);
      setEnvironment(environmentResponse.environment);
      setSelectedAgentId((current) => current ?? plannerAgentId(detail));
      replaceRun(detail.run);
      return detail;
    },
    [replaceRun],
  );

  const handleCreateProject = async (input: CreateProjectInput) => {
    setBusy('project');
    setError(null);
    setNotice(null);
    try {
      const { project } = await api.createProject(input);
      setProjects((current) => [project, ...current]);
      setSelectedProjectId(project.id);
      setNotice('Project saved. Configure the roster, then create a run.');
    } catch (caught) {
      setError(formatError(caught));
    } finally {
      setBusy(null);
    }
  };

  const handleCreateTemplate = async (input: CreateAgentTemplateInput): Promise<boolean> => {
    setBusy('template');
    setError(null);
    setNotice(null);
    try {
      const { template } = await api.createTemplate(input);
      setTemplates((current) =>
        [...current.filter((entry) => entry.key !== template.key), template].sort((left, right) =>
          left.key.localeCompare(right.key),
        ),
      );
      setCounts((current) => ({ ...current, [template.key]: current[template.key] ?? 0 }));
      setNotice(`Agent template ${template.name} created.`);
      return true;
    } catch (caught) {
      setError(formatError(caught));
      return false;
    } finally {
      setBusy(null);
    }
  };

  const handleUpdateTemplate = async (key: string, input: AgentTemplateInput): Promise<boolean> => {
    setBusy('template');
    setError(null);
    setNotice(null);
    try {
      const { template } = await api.updateTemplate(key, input);
      setTemplates((current) =>
        current.map((entry) => (entry.key === template.key ? template : entry)),
      );
      setNotice(`Agent template ${template.name} updated.`);
      return true;
    } catch (caught) {
      setError(formatError(caught));
      return false;
    } finally {
      setBusy(null);
    }
  };

  const handleRefreshEnvironment = async () => {
    setBusy('environment');
    setError(null);
    setNotice(null);
    try {
      const response = await api.getEnvironment();
      setEnvironment(response.environment);
    } catch (caught) {
      setError(formatError(caught));
    } finally {
      setBusy(null);
    }
  };

  const handleVmAction = async (
    label: string,
    action: () => Promise<{ environment: EnvironmentState }>,
    successMessage: string,
  ) => {
    setBusy(label);
    setError(null);
    setNotice(null);
    try {
      const response = await action();
      setEnvironment(response.environment);
      setNotice(successMessage);
    } catch (caught) {
      setError(formatError(caught));
      try {
        const response = await api.getEnvironment();
        setEnvironment(response.environment);
      } catch {
        // Keep the previous environment snapshot when refresh also fails.
      }
    } finally {
      setBusy(null);
    }
  };

  const handleSetEnvironmentVariable = async (name: string, value: string): Promise<boolean> => {
    setBusy('env-variable');
    setError(null);
    setNotice(null);
    try {
      const response = await api.setEnvironmentVariable(name, value);
      setEnvironment(response.environment);
      setNotice(`Environment variable ${name} saved.`);
      return true;
    } catch (caught) {
      setError(formatError(caught));
      return false;
    } finally {
      setBusy(null);
    }
  };

  const handleDeleteEnvironmentVariable = async (name: string): Promise<boolean> => {
    setBusy('env-variable');
    setError(null);
    setNotice(null);
    try {
      const response = await api.deleteEnvironmentVariable(name);
      setEnvironment(response.environment);
      setNotice(`Environment variable ${name} removed.`);
      return true;
    } catch (caught) {
      setError(formatError(caught));
      return false;
    } finally {
      setBusy(null);
    }
  };

  const handleSetEnvironmentSecret = async (name: string, value: string): Promise<boolean> => {
    setBusy('env-secret');
    setError(null);
    setNotice(null);
    try {
      const response = await api.setEnvironmentSecret(name, value);
      setEnvironment(response.environment);
      setNotice(`Secret ${name} stored inside the VM.`);
      return true;
    } catch (caught) {
      setError(formatError(caught));
      return false;
    } finally {
      setBusy(null);
    }
  };

  const handleDeleteEnvironmentSecret = async (name: string): Promise<boolean> => {
    setBusy('env-secret');
    setError(null);
    setNotice(null);
    try {
      const response = await api.deleteEnvironmentSecret(name);
      setEnvironment(response.environment);
      setNotice(`Secret ${name} removed from the VM.`);
      return true;
    } catch (caught) {
      setError(formatError(caught));
      return false;
    } finally {
      setBusy(null);
    }
  };

  const handleSaveConfiguration = async (
    agentCounts: Record<string, number>,
    communicationTopology: CommunicationEdge[],
  ) => {
    if (!runDetail) return;
    const runId = runDetail.run.id;
    setBusy('configuration');
    setError(null);
    setNotice(null);
    try {
      const detail = await api.updateRunConfiguration(runId, {
        agentCounts,
        communicationTopology,
      });
      setRunDetail(detail);
      replaceRun(detail.run);
      setNotice(
        detail.run.status === 'stopped'
          ? 'Configuration saved. Resume the run to apply and version the changes.'
          : 'Configuration saved. Start the run to apply and version the changes.',
      );
    } catch (caught) {
      setError(formatError(caught));
      await refreshRun(runId).catch(() => undefined);
    } finally {
      setBusy(null);
    }
  };

  const handleGenerateRepoCredential = async () => {
    if (!selectedProjectId) return;
    setBusy('credential');
    setError(null);
    setNotice(null);
    try {
      const { credential } = await api.generateRepoCredential(selectedProjectId);
      setProjectDetail((current) =>
        current
          ? {
              ...current,
              project: { ...current.project, credentialRef: credential.id },
              credential,
            }
          : current,
      );
      setRepoVerification(null);
      setNotice('Deploy key generated. Add the public key to GitHub, then verify access.');
    } catch (caught) {
      setError(formatError(caught));
    } finally {
      setBusy(null);
    }
  };

  const handleUpdateRepository = async (input: UpdateProjectRepositoryInput): Promise<boolean> => {
    if (!selectedProjectId) return false;
    setBusy('repository-settings');
    setError(null);
    setNotice(null);
    try {
      const result = await api.updateProjectRepository(selectedProjectId, input);
      setProjectDetail((current) =>
        current
          ? {
              ...current,
              project: result.project,
              credential: result.credential,
              patCredential: result.patCredential,
            }
          : current,
      );
      setRepoVerification(null);
      setPatVerification(null);
      setNotice(
        'Repository settings updated. Re-verify credentials if repository settings changed.',
      );
      return true;
    } catch (caught) {
      setError(formatError(caught));
      return false;
    } finally {
      setBusy(null);
    }
  };

  const handleVerifyRepoAccess = async () => {
    if (!selectedProjectId) return;
    setBusy('verify-repo');
    setError(null);
    setNotice(null);
    try {
      const result = await api.verifyRepoAccess(selectedProjectId);
      setProjectDetail((current) => {
        if (!current) return current;
        const project =
          result.verification.ok && result.credential && !current.project.credentialRef
            ? { ...current.project, credentialRef: result.credential.id }
            : current.project;
        return { ...current, project, credential: result.credential };
      });
      setRepoVerification(result.verification);
      setNotice(result.verification.message);
    } catch (caught) {
      setError(formatError(caught));
    } finally {
      setBusy(null);
    }
  };

  const handleConfigurePat = async (token: string): Promise<boolean> => {
    if (!selectedProjectId) return false;
    setBusy('pat');
    setError(null);
    setNotice(null);
    try {
      const { credential } = await api.configurePat(selectedProjectId, token);
      setProjectDetail((current) =>
        current
          ? {
              ...current,
              project: { ...current.project, credentialRef: credential.id },
              patCredential: credential,
            }
          : current,
      );
      setPatVerification(null);
      setNotice(
        'GitHub PAT stored inside the VM. Verify PAT to check repository and pull request permissions.',
      );
      return true;
    } catch (caught) {
      setError(formatError(caught));
      setPatVerification(null);
      return false;
    } finally {
      setBusy(null);
    }
  };

  const handleVerifyPat = async () => {
    if (!selectedProjectId) return;
    setBusy('verify-pat');
    setError(null);
    setNotice(null);
    try {
      const result = await api.verifyPat(selectedProjectId);
      setProjectDetail((current) => {
        if (!current) return current;
        const project =
          result.verification.ok && result.credential
            ? { ...current.project, credentialRef: result.credential.id }
            : current.project;
        return { ...current, project, patCredential: result.credential };
      });
      setPatVerification(result.verification);
      setNotice(result.verification.message);
    } catch (caught) {
      setError(formatError(caught));
    } finally {
      setBusy(null);
    }
  };

  const handleCreateRun = async () => {
    if (!selectedProjectId) return;
    setBusy('run');
    setError(null);
    setNotice(null);
    try {
      const { run } = await api.createRun(selectedProjectId, {
        agentCounts: counts,
        communicationTopology: topology,
      });
      const detail = await refreshRun(run.id);
      setSelectedAgentId(plannerAgentId(detail));
      setTopology([]);
      setNotice('Run created with an immutable roster snapshot. Start planning when ready.');
    } catch (caught) {
      setError(formatError(caught));
    } finally {
      setBusy(null);
    }
  };

  const withRunAction = async (label: string, action: () => Promise<Run>) => {
    setBusy(label);
    setError(null);
    setNotice(null);
    try {
      const run = await action();
      await refreshRun(run.id);
    } catch (caught) {
      setError(formatError(caught));
      if (runDetail) {
        await refreshRun(runDetail.run.id).catch(() => undefined);
      }
    } finally {
      setBusy(null);
    }
  };

  const handlePlan = async (plan: PlanContent) => {
    if (!runDetail) return;
    setBusy('plan');
    setError(null);
    setNotice(null);
    try {
      const detail = await api.submitPlan(runDetail.run.id, plan);
      setRunDetail(detail);
      replaceRun(detail.run);
      setNotice('Plan validated and stored. Review the traceability matrix before approving.');
    } catch (caught) {
      setError(formatError(caught));
    } finally {
      setBusy(null);
    }
  };

  const handleSendPlannerMessage = async (message: string) => {
    if (!runDetail) return;
    const runId = runDetail.run.id;
    setBusy('chat');
    setError(null);
    setNotice(null);
    try {
      const detail = await api.sendPlannerMessage(runId, message);
      setRunDetail(detail);
      replaceRun(detail.run);
      setSelectedAgentId((current) => current ?? plannerAgentId(detail));
    } catch (caught) {
      setError(formatError(caught));
      await refreshRun(runId).catch(() => undefined);
    } finally {
      setBusy(null);
    }
  };

  const handleGeneratePlan = async () => {
    if (!runDetail) return;
    const runId = runDetail.run.id;
    setBusy('generate-plan');
    setError(null);
    setNotice(null);
    try {
      const detail = await api.generatePlan(runId);
      setRunDetail(detail);
      replaceRun(detail.run);
      setSelectedAgentId((current) => current ?? plannerAgentId(detail));
      setNotice(
        detail.run.status === 'awaiting_answers'
          ? 'Plan drafted with blocking questions. Answer or override them before approval.'
          : 'Plan drafted. Review the summary, traceability, and tasks before approving.',
      );
    } catch (caught) {
      setError(formatError(caught));
      await refreshRun(runId).catch(() => undefined);
    } finally {
      setBusy(null);
    }
  };

  const handleAnswerQuestion = async (questionId: string, answer: string) => {
    if (!runDetail) return;
    const runId = runDetail.run.id;
    setBusy('answer-question');
    setError(null);
    setNotice(null);
    try {
      const detail = await api.answerBlockingQuestion(runId, questionId, answer);
      setRunDetail(detail);
      replaceRun(detail.run);
      setNotice(
        detail.unresolvedQuestionIds.length === 0
          ? 'All blocking questions are answered. The plan is ready for review.'
          : `Answer saved. ${detail.unresolvedQuestionIds.length} blocking question(s) still unresolved.`,
      );
    } catch (caught) {
      setError(formatError(caught));
      await refreshRun(runId).catch(() => undefined);
    } finally {
      setBusy(null);
    }
  };

  const handleOverrideQuestions = async (reason: string) => {
    if (!runDetail) return;
    const runId = runDetail.run.id;
    setBusy('override-questions');
    setError(null);
    setNotice(null);
    try {
      const detail = await api.overrideBlockingQuestions(runId, reason);
      setRunDetail(detail);
      replaceRun(detail.run);
      setNotice('Blocking questions explicitly overridden. The plan is ready for review.');
    } catch (caught) {
      setError(formatError(caught));
      await refreshRun(runId).catch(() => undefined);
    } finally {
      setBusy(null);
    }
  };

  const handleProceedWithoutAutoMerge = async (reason: string) => {
    if (!runDetail) return;
    const runId = runDetail.run.id;
    setBusy('remediation-decision');
    setError(null);
    setNotice(null);
    try {
      const detail = await api.proceedWithoutAutoMerge(runId, reason);
      setRunDetail(detail);
      replaceRun(detail.run);
      setNotice(
        detail.run.status === 'approved'
          ? 'Recorded: proceed without auto-merge. Start execution when ready; automatic merging is disabled.'
          : detail.run.status === 'stopped'
            ? 'Recorded: proceed without auto-merge. Resume the run when ready; automatic merging is disabled.'
            : 'Recorded: proceed without auto-merge. Automatic merging is disabled and human review is required.',
      );
    } catch (caught) {
      setError(formatError(caught));
      await refreshRun(runId).catch(() => undefined);
    } finally {
      setBusy(null);
    }
  };

  const handleCompleteRun = async (note: string) => {
    if (!runDetail) return;
    const runId = runDetail.run.id;
    setBusy('complete');
    setError(null);
    setNotice(null);
    try {
      await api.completeRun(runId, note || undefined);
      await refreshRun(runId);
      setNotice('Run accepted and marked complete.');
    } catch (caught) {
      setError(formatError(caught));
      await refreshRun(runId).catch(() => undefined);
    } finally {
      setBusy(null);
    }
  };

  const handleRetryIntegration = async () => {
    if (!runDetail) return;
    const runId = runDetail.run.id;
    setBusy('retry-integration');
    setError(null);
    setNotice(null);
    try {
      const result = await api.retryIntegration(runId);
      await refreshRun(runId);
      if (result.integrationResult.status === 'blocked') {
        setError(result.integrationResult.error ?? 'Integration is still blocked.');
      } else if (result.integrationResult.status === 'remediating') {
        setNotice(
          result.integrationResult.remediation
            ? `PR feedback remediation started (round ${result.integrationResult.remediation.round}/${result.integrationResult.remediation.maxRounds}).`
            : 'PR feedback remediation tasks started.',
        );
      } else {
        setNotice(
          result.integrationResult.status === 'merged'
            ? 'Integration retried and merged into the base branch.'
            : 'Integration retried: the pull request is open for review.',
        );
      }
    } catch (caught) {
      setError(formatError(caught));
      await refreshRun(runId).catch(() => undefined);
    } finally {
      setBusy(null);
    }
  };

  const handleRequestCleanup = async (worktreeId: string) => {
    if (!runDetail) return;
    const runId = runDetail.run.id;
    setBusy('request-cleanup');
    setError(null);
    setNotice(null);
    try {
      await api.requestWorktreeCleanup(runId, worktreeId);
      await refreshRun(runId);
      setNotice('Cleanup confirmation requested. Confirm to remove the preserved worktree.');
    } catch (caught) {
      setError(formatError(caught));
      await refreshRun(runId).catch(() => undefined);
    } finally {
      setBusy(null);
    }
  };

  const handleConfirmCleanup = async (confirmationId: string) => {
    if (!runDetail) return;
    const runId = runDetail.run.id;
    setBusy('confirm-cleanup');
    setError(null);
    setNotice(null);
    try {
      await api.confirmWorktreeCleanup(runId, confirmationId);
      await refreshRun(runId);
      setNotice('Preserved worktree and local task branch removed.');
    } catch (caught) {
      setError(formatError(caught));
      await refreshRun(runId).catch(() => undefined);
    } finally {
      setBusy(null);
    }
  };

  const handleCancelCleanup = async (confirmationId: string) => {
    if (!runDetail) return;
    const runId = runDetail.run.id;
    setBusy('cancel-cleanup');
    setError(null);
    setNotice(null);
    try {
      await api.cancelWorktreeCleanup(runId, confirmationId);
      await refreshRun(runId);
      setNotice('Preserved worktree cleanup request cancelled.');
    } catch (caught) {
      setError(formatError(caught));
      await refreshRun(runId).catch(() => undefined);
    } finally {
      setBusy(null);
    }
  };

  const handleApprove = async () => {
    if (!runDetail) return;
    setBusy('approve');
    setError(null);
    setNotice(null);
    try {
      const detail = await api.approvePlan(runDetail.run.id);
      setRunDetail(detail);
      replaceRun(detail.run);
      setSelectedAgentId((current) => current ?? plannerAgentId(detail));
      setNotice('Design approved. Execution remains stopped at the foundation boundary.');
    } catch (caught) {
      setError(formatError(caught));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="app-shell">
      <header className="app-header">
        <div className="brand">
          <span className="brand__mark" aria-hidden="true">
            SL
          </span>
          <div>
            <h1>Spec Lathe</h1>
            <p>Local-first software orchestration</p>
          </div>
        </div>
        <div className="app-header__status">
          <span className="pulse" aria-hidden="true" />
          <span>control plane online</span>
          <span className="app-header__divider">·</span>
          <span>127.0.0.1</span>
        </div>
      </header>

      <main className="app-main">
        <aside className="sidebar">
          <section className="panel project-list" aria-labelledby="projects-title">
            <div className="section-heading">
              <div>
                <p className="eyebrow">Workspace</p>
                <h2 id="projects-title">Projects</h2>
              </div>
              <span className="count">{projects.length}</span>
            </div>
            {projects.length > 0 ? (
              <ul>
                {projects.map((project) => (
                  <li key={project.id}>
                    <button
                      type="button"
                      className={
                        project.id === selectedProjectId
                          ? 'project-list__item project-list__item--active'
                          : 'project-list__item'
                      }
                      onClick={() => {
                        setSelectedProjectId(project.id);
                        setError(null);
                        setNotice(null);
                      }}
                    >
                      <span>{project.name}</span>
                      <span className="project-list__meta">
                        {new Date(project.createdAt).toLocaleDateString()}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="empty-state">No projects yet.</p>
            )}
          </section>

          <ProjectForm onCreate={handleCreateProject} busy={busy === 'project'} />

          <p className="sidebar__footnote">
            Local core only. Remote access should be exposed through Tailscale, never a public
            listener.
          </p>
        </aside>

        <section className="workspace" aria-live="polite">
          {error ? (
            <div className="notice notice--error" role="alert">
              <strong>Request failed.</strong> {error}
              <button
                type="button"
                className="notice__close"
                aria-label="Dismiss error"
                onClick={() => setError(null)}
              >
                ×
              </button>
            </div>
          ) : null}
          {notice ? (
            <div className="notice notice--success">
              {notice}
              <button
                type="button"
                className="notice__close"
                aria-label="Dismiss notice"
                onClick={() => setNotice(null)}
              >
                ×
              </button>
            </div>
          ) : null}

          {loading ? <p className="empty-state">Loading workspace…</p> : null}

          {environment ? (
            <EnvironmentPanel
              environment={environment}
              busy={busy}
              onRefresh={() => void handleRefreshEnvironment()}
              onVmStart={() => void handleVmAction('vm-start', () => api.startVm(), 'VM started.')}
              onVmStop={() => void handleVmAction('vm-stop', () => api.stopVm(), 'VM stopped.')}
              onVmHealth={() =>
                void handleVmAction('vm-health', () => api.checkVmHealth(), 'VM health refreshed.')
              }
              onSetVariable={handleSetEnvironmentVariable}
              onDeleteVariable={handleDeleteEnvironmentVariable}
              onSetSecret={handleSetEnvironmentSecret}
              onDeleteSecret={handleDeleteEnvironmentSecret}
            />
          ) : null}

          {!loading && !selectedProject ? (
            <section className="empty-hero">
              <p className="eyebrow">No active project</p>
              <h2>Save a Markdown PRD to begin.</h2>
              <p>
                Spec Lathe snapshots the agent roster, validates planner output against requirement
                traceability, and gates execution on explicit design approval.
              </p>
            </section>
          ) : null}

          {selectedProject ? (
            <>
              <section className="project-header">
                <div>
                  <p className="eyebrow">Project</p>
                  <h2>{selectedProject.name}</h2>
                  <p className="project-header__meta">
                    {selectedProject.repoUrl ? (
                      <>
                        {selectedProject.repoUrl} · {selectedProject.baseBranch} ·{' '}
                        {selectedProject.repoAccess} access
                      </>
                    ) : (
                      'repository not configured'
                    )}
                    {' · '}PRD {selectedProject.prdHash.slice(0, 12)} · saved{' '}
                    {new Date(selectedProject.createdAt).toLocaleDateString()}
                  </p>
                </div>
                <details className="prd-disclosure">
                  <summary>View PRD</summary>
                  <pre>{selectedProject.prdMarkdown}</pre>
                </details>
              </section>

              {projectDetail ? (
                <RepositoryCredentialPanel
                  project={selectedProject}
                  credential={projectDetail.credential}
                  patCredential={projectDetail.patCredential}
                  verification={repoVerification}
                  patVerification={patVerification}
                  busy={busy}
                  onGenerate={() => void handleGenerateRepoCredential()}
                  onVerify={() => void handleVerifyRepoAccess()}
                  onConfigurePat={handleConfigurePat}
                  onVerifyPat={() => void handleVerifyPat()}
                  onUpdateRepository={handleUpdateRepository}
                />
              ) : null}

              {runDetail ? (
                <RunWorkspace
                  detail={runDetail}
                  templates={templates}
                  busy={busy}
                  selectedAgentId={selectedAgentId}
                  onSelectAgent={setSelectedAgentId}
                  onStart={() =>
                    void withRunAction('start', () =>
                      api.startRun(runDetail.run.id).then((r) => r.run),
                    )
                  }
                  onStartExecution={() =>
                    void withRunAction('execute', () =>
                      api.startExecution(runDetail.run.id).then((r) => r.run),
                    )
                  }
                  onStop={() =>
                    void withRunAction('stop', () =>
                      api.stopRun(runDetail.run.id).then((r) => r.run),
                    )
                  }
                  onResume={() =>
                    void withRunAction('resume', () =>
                      api.resumeRun(runDetail.run.id).then((r) => r.run),
                    )
                  }
                  onApprove={() => void handleApprove()}
                  onSendMessage={handleSendPlannerMessage}
                  onGeneratePlan={handleGeneratePlan}
                  onImportPlan={handlePlan}
                  onAnswerQuestion={handleAnswerQuestion}
                  onOverrideQuestions={handleOverrideQuestions}
                  onProceedWithoutAutoMerge={handleProceedWithoutAutoMerge}
                  onCompleteRun={handleCompleteRun}
                  onRetryIntegration={handleRetryIntegration}
                  onRequestCleanup={handleRequestCleanup}
                  onConfirmCleanup={handleConfirmCleanup}
                  onCancelCleanup={handleCancelCleanup}
                  onSaveConfiguration={handleSaveConfiguration}
                  onRefreshRun={() => {
                    if (runDetail) {
                      void refreshRun(runDetail.run.id).catch(() => undefined);
                    }
                  }}
                />
              ) : projectDetail ? (
                <section className="panel run-setup">
                  <RosterBuilder
                    templates={templates}
                    counts={counts}
                    onChange={(key, count) => {
                      const nextCounts = { ...counts, [key]: count };
                      setCounts(nextCounts);
                      setTopology((current) => {
                        const slots = topologySlotsForCounts(templates, nextCounts);
                        const filtered = filterTopologyForSlots(current, slots);
                        return filtered.length === current.length ? current : filtered;
                      });
                    }}
                  />
                  <TopologyEditor
                    templates={templates}
                    counts={counts}
                    edges={topology}
                    disabled={busy !== null}
                    onChange={setTopology}
                  />
                  <div className="run-setup__footer">
                    <p className="muted">
                      Creating a run freezes this roster and the effective template versions.
                      Configuration changes during execution require stopping the run.
                      {!credentialReady
                        ? ' Generate and verify a deploy key before creating this run, or configure and verify a fine-grained GitHub PAT.'
                        : ''}
                    </p>
                    <button
                      className="button button--primary"
                      type="button"
                      onClick={() => void handleCreateRun()}
                      disabled={
                        busy !== null ||
                        totalAgents > 8 ||
                        templates.length === 0 ||
                        !credentialReady
                      }
                    >
                      {busy === 'run' ? 'Creating…' : 'Create run'}
                    </button>
                  </div>
                </section>
              ) : (
                <p className="empty-state">Loading project…</p>
              )}
            </>
          ) : null}

          {!loading ? (
            <AgentTemplateEditor
              templates={templates}
              busy={
                busy !== null || (runDetail !== null && isActiveRunStatus(runDetail.run.status))
              }
              onCreate={handleCreateTemplate}
              onUpdate={handleUpdateTemplate}
            />
          ) : null}
        </section>
      </main>
    </div>
  );
}
