import { useEffect, useMemo, useState } from 'react';
import type { PlanContent } from '../../shared/plan';
import { AGENT_STATUS_LABELS, RUN_STATUS_LABELS } from '../../shared/status';
import { resolveCommunicationTopology, type CommunicationEdge } from '../../shared/topology';
import type { AgentTemplateSummary, GraphConnection, RunDetail } from '../../shared/types';
import { AgentEdgeInspector } from './AgentEdgeInspector';
import { AgentGraph, connectionKey } from './AgentGraph';
import { BlockingQuestionsPanel } from './BlockingQuestionsPanel';
import { ExecutionObservabilityPanel } from './ExecutionObservabilityPanel';
import { PlanImport } from './PlanImport';
import { PlanReview } from './PlanReview';
import { PlannerChat } from './PlannerChat';
import { PreservedWorktreesPanel } from './PreservedWorktreesPanel';
import { RemediationDecisionPanel } from './RemediationDecisionPanel';
import { RunConfigurationPanel } from './RunConfigurationPanel';
import { RunReportPanel } from './RunReportPanel';
import { StatusBadge } from './StatusBadge';

interface RunWorkspaceProps {
  detail: RunDetail;
  templates: AgentTemplateSummary[];
  busy: string | null;
  selectedAgentId: string | null;
  onSelectAgent: (agentId: string) => void;
  onStart: () => void;
  onStartExecution: () => void;
  onStop: () => void;
  onResume: () => void;
  onApprove: () => void;
  onSendMessage: (message: string) => Promise<void>;
  onGeneratePlan: () => Promise<void>;
  onImportPlan: (plan: PlanContent) => Promise<void> | void;
  onAnswerQuestion: (questionId: string, answer: string) => Promise<void>;
  onOverrideQuestions: (reason: string) => Promise<void>;
  onProceedWithoutAutoMerge: (reason: string) => Promise<void>;
  onCompleteRun: (note: string) => Promise<void>;
  onRetryIntegration: () => Promise<void>;
  onRequestCleanup: (worktreeId: string) => Promise<void>;
  onConfirmCleanup: (confirmationId: string) => Promise<void>;
  onCancelCleanup: (confirmationId: string) => Promise<void>;
  onSaveConfiguration: (
    agentCounts: Record<string, number>,
    communicationTopology: CommunicationEdge[],
  ) => Promise<void>;
  onRefreshRun: () => void | Promise<void>;
}

const ACTIVE_STATUSES = new Set([
  'planning',
  'awaiting_answers',
  'plan_review',
  'approved',
  'executing',
  'waiting_for_user',
]);

export function RunWorkspace({
  detail,
  templates,
  busy,
  selectedAgentId,
  onSelectAgent,
  onStart,
  onStartExecution,
  onStop,
  onResume,
  onApprove,
  onSendMessage,
  onGeneratePlan,
  onImportPlan,
  onAnswerQuestion,
  onOverrideQuestions,
  onProceedWithoutAutoMerge,
  onCompleteRun,
  onRetryIntegration,
  onRequestCleanup,
  onConfirmCleanup,
  onCancelCleanup,
  onSaveConfiguration,
  onRefreshRun,
}: RunWorkspaceProps) {
  const {
    run,
    roster,
    plan,
    workspace,
    messages,
    events,
    questionAnswers,
    questionOverride,
    unresolvedQuestionIds,
    remediationExhaustion,
  } = detail;
  const selectedAgent = roster.find((agent) => agent.id === selectedAgentId) ?? roster[0] ?? null;
  const [selectedConnectionKey, setSelectedConnectionKey] = useState<string | null>(null);
  useEffect(() => {
    setSelectedConnectionKey(null);
  }, [run.id]);
  const agentMessages = detail.agentMessages ?? [];
  const configuredConnections = useMemo<GraphConnection[]>(
    () =>
      resolveCommunicationTopology(detail.configuration.communicationTopology ?? [], roster).map(
        (edge) => {
          const edgeMessages = agentMessages.filter(
            (message) =>
              message.senderAgentId === edge.source && message.recipientAgentId === edge.target,
          );
          return {
            ...edge,
            active: edgeMessages.length > 0,
            messageCount: edgeMessages.length,
            lastMessageAt: edgeMessages.at(-1)?.createdAt ?? null,
          };
        },
      ),
    [agentMessages, detail.configuration.communicationTopology, roster],
  );
  const selectedConnection =
    configuredConnections.find(
      (connection) => connectionKey(connection) === selectedConnectionKey,
    ) ?? null;
  const selectedConnectionMessages = selectedConnection
    ? agentMessages.filter(
        (message) =>
          message.senderAgentId === selectedConnection.source &&
          message.recipientAgentId === selectedConnection.target,
      )
    : [];
  const selectedConnectionSource = selectedConnection
    ? (roster.find((agent) => agent.id === selectedConnection.source) ?? null)
    : null;
  const selectedConnectionTarget = selectedConnection
    ? (roster.find((agent) => agent.id === selectedConnection.target) ?? null)
    : null;
  const isActive = ACTIVE_STATUSES.has(run.status);
  const canChat = ['planning', 'awaiting_answers', 'plan_review', 'stopped'].includes(run.status);
  const canGeneratePlan = ['planning', 'awaiting_answers', 'plan_review'].includes(run.status);
  const canImportPlan = canGeneratePlan;
  const canAnswerQuestions = ['awaiting_answers', 'plan_review', 'stopped'].includes(run.status);
  const canOverrideQuestions =
    ['awaiting_answers', 'plan_review', 'stopped'].includes(run.status) &&
    unresolvedQuestionIds.length > 0;
  const plannerDisabledReason =
    run.status === 'draft'
      ? 'Start planning to open the planner chat.'
      : run.status === 'approved'
        ? 'The design is approved. Start a new run to change it.'
        : run.status === 'executing' || run.status === 'waiting_for_user'
          ? 'Stop the run before giving the planner new instructions.'
          : run.status === 'stopped'
            ? 'Chat is available. Resume the run to draft or update a plan.'
            : run.status === 'completed'
              ? 'This run is complete.'
              : run.status === 'failed'
                ? 'This run failed.'
                : null;

  return (
    <div className="run-workspace">
      <section className="panel run-header">
        <div>
          <p className="eyebrow">Current run</p>
          <div className="run-header__title">
            <h2>{RUN_STATUS_LABELS[run.status]}</h2>
            <StatusBadge status={run.status} label={RUN_STATUS_LABELS[run.status]} />
          </div>
          <p className="run-header__meta">
            <span>run {run.id.slice(0, 8)}</span>
            {run.repository ? (
              <span>
                {run.repository.repoUrl} @ {run.repository.baseBranch}
              </span>
            ) : null}
            {workspace ? (
              <span>
                workspace {workspace.cloneStatus}
                {workspace.baseCommit ? ` @ ${workspace.baseCommit.slice(0, 8)}` : ''}
              </span>
            ) : null}
            <span>plan v{run.planVersion}</span>
            <span>config v{detail.configuration.version}</span>
            {run.designApprovedAt ? (
              <span>approved {new Date(run.designApprovedAt).toLocaleString()}</span>
            ) : null}
          </p>
        </div>

        <div className="run-header__actions">
          {run.status === 'draft' ? (
            <button
              className="button button--primary"
              type="button"
              onClick={onStart}
              disabled={busy !== null}
            >
              {busy === 'start' ? 'Starting…' : 'Start planning'}
            </button>
          ) : null}
          {run.status === 'stopped' ? (
            <button
              className="button button--primary"
              type="button"
              onClick={onResume}
              disabled={busy !== null}
            >
              {busy === 'resume' ? 'Resuming…' : 'Resume run'}
            </button>
          ) : null}
          {run.status === 'approved' ? (
            <button
              className="button button--primary"
              type="button"
              onClick={onStartExecution}
              disabled={busy !== null}
            >
              {busy === 'execute' ? 'Starting execution…' : 'Start execution'}
            </button>
          ) : null}
          {isActive ? (
            <button
              className="button button--danger"
              type="button"
              onClick={onStop}
              disabled={busy !== null}
            >
              {busy === 'stop' ? 'Stopping…' : 'Stop run'}
            </button>
          ) : null}
        </div>
      </section>

      {workspace?.cloneStatus === 'error' ? (
        <p className="notice notice--error">
          Repository workspace provisioning failed. Inspect the `run.workspace.failed` event before
          retrying.
        </p>
      ) : null}

      {run.status === 'approved' ? (
        <p className="notice notice--info">
          The design is approved. Starting execution creates the integration worktree and dispatches
          tasks when the VM is configured. Progress appears in the task board and final report
          below.
        </p>
      ) : null}

      {run.status === 'draft' ? (
        <p className="notice">
          This run is a draft. Starting it activates the planner slot and makes it the single active
          project run.
        </p>
      ) : null}

      <RunConfigurationPanel
        runStatus={run.status}
        configuration={detail.configuration}
        templates={templates}
        busy={busy !== null}
        onSave={onSaveConfiguration}
      />

      <PlannerChat
        messages={messages}
        canChat={canChat}
        canGeneratePlan={canGeneratePlan}
        hasPlan={Boolean(plan)}
        busy={busy}
        disabledReason={plannerDisabledReason}
        onSend={onSendMessage}
        onGeneratePlan={onGeneratePlan}
      />

      {plan && plan.blockingQuestions.length > 0 ? (
        <BlockingQuestionsPanel
          key={plan.version}
          plan={plan}
          answers={questionAnswers}
          override={questionOverride}
          unresolvedQuestionIds={unresolvedQuestionIds}
          canAnswer={canAnswerQuestions}
          canOverride={canOverrideQuestions}
          busy={busy !== null}
          onAnswer={onAnswerQuestion}
          onOverride={onOverrideQuestions}
        />
      ) : null}

      {remediationExhaustion ? (
        <RemediationDecisionPanel
          exhaustion={remediationExhaustion}
          decision={run.remediationDecision}
          canDecide={['waiting_for_user', 'stopped'].includes(run.status)}
          busy={busy !== null}
          onProceed={onProceedWithoutAutoMerge}
        />
      ) : null}

      <ExecutionObservabilityPanel
        runId={run.id}
        selectedAgentId={selectedAgentId ?? selectedAgent?.id ?? null}
        latestEventSeq={events.at(-1)?.seq ?? 0}
        tasks={detail.tasks}
        agents={roster}
        onRefresh={onRefreshRun}
      />

      <PreservedWorktreesPanel
        runStatus={run.status}
        worktrees={detail.worktrees}
        tasks={detail.tasks}
        confirmations={detail.confirmations}
        busy={busy}
        onRequestCleanup={onRequestCleanup}
        onConfirmCleanup={onConfirmCleanup}
        onCancelCleanup={onCancelCleanup}
      />

      {run.status === 'waiting_for_user' ||
      run.status === 'completed' ||
      detail.tasks.length > 0 ? (
        <RunReportPanel
          runId={run.id}
          runStatus={run.status}
          latestEventSeq={events.at(-1)?.seq ?? 0}
          disabled={busy !== null}
          completing={busy === 'complete'}
          onComplete={onCompleteRun}
          onRetryIntegration={onRetryIntegration}
          retryingIntegration={busy === 'retry-integration'}
        />
      ) : null}

      <div className="workspace-grid">
        <section className="panel graph-panel" aria-labelledby="graph-title">
          <div className="section-heading">
            <div>
              <p className="eyebrow">Topology</p>
              <h2 id="graph-title">Agent graph</h2>
            </div>
            <span className="count">{roster.length} agents</span>
          </div>
          <AgentGraph
            agents={roster}
            connections={configuredConnections}
            selectedAgentId={selectedConnection ? null : (selectedAgent?.id ?? null)}
            selectedConnectionKey={selectedConnectionKey}
            onSelectAgent={(agentId) => {
              setSelectedConnectionKey(null);
              onSelectAgent(agentId);
            }}
            onSelectConnection={(connection) => setSelectedConnectionKey(connectionKey(connection))}
          />
        </section>

        <section className="panel inspector" aria-labelledby="inspector-title">
          {selectedConnection ? (
            <AgentEdgeInspector
              connection={selectedConnection}
              sourceAgent={selectedConnectionSource}
              targetAgent={selectedConnectionTarget}
              messages={selectedConnectionMessages}
              onClose={() => setSelectedConnectionKey(null)}
            />
          ) : (
            <>
              <div className="section-heading">
                <div>
                  <p className="eyebrow">Selected agent</p>
                  <h2 id="inspector-title">{selectedAgent?.name ?? 'None'}</h2>
                </div>
              </div>
              {selectedAgent ? (
                <dl className="inspector-list">
                  <div>
                    <dt>Role</dt>
                    <dd>{selectedAgent.role}</dd>
                  </div>
                  <div>
                    <dt>Status</dt>
                    <dd>{AGENT_STATUS_LABELS[selectedAgent.status]}</dd>
                  </div>
                  <div>
                    <dt>Template</dt>
                    <dd>{selectedAgent.templateKey}</dd>
                  </div>
                  <div>
                    <dt>Identity</dt>
                    <dd>{selectedAgent.id.slice(0, 8)}</dd>
                  </div>
                </dl>
              ) : (
                <p className="muted">Select an agent in the graph.</p>
              )}
              <p className="fine-print">
                Permissions are advisory in the shared-VM model. They describe expected behavior,
                not a security boundary.
              </p>
            </>
          )}
        </section>
      </div>

      {plan ? (
        <PlanReview
          plan={plan}
          effectiveIntegrationPolicy={detail.effectiveIntegrationPolicy ?? plan.integrationPolicy}
          canApprove={run.status === 'plan_review'}
          busy={busy === 'approve'}
          onApprove={onApprove}
        />
      ) : null}

      {canImportPlan ? <PlanImport onImport={onImportPlan} busy={busy === 'plan'} /> : null}

      <section className="panel event-panel" aria-labelledby="event-title">
        <div className="section-heading">
          <div>
            <p className="eyebrow">Observability</p>
            <h2 id="event-title">Event log</h2>
          </div>
          <span className="count">{events.length}</span>
        </div>
        {events.length > 0 ? (
          <ol className="event-list">
            {[...events]
              .reverse()
              .slice(0, 12)
              .map((event) => (
                <li key={event.seq}>
                  <span className="event-list__seq">#{event.seq}</span>
                  <span className="event-list__type">{event.type}</span>
                  <time dateTime={event.createdAt}>
                    {new Date(event.createdAt).toLocaleTimeString()}
                  </time>
                </li>
              ))}
          </ol>
        ) : (
          <p className="empty-state">No events recorded.</p>
        )}
      </section>
    </div>
  );
}
