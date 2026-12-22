import type { PlanContent } from '../../shared/plan';
import { AGENT_STATUS_LABELS, RUN_STATUS_LABELS } from '../../shared/status';
import type { RunDetail } from '../../shared/types';
import { AgentGraph } from './AgentGraph';
import { BlockingQuestionsPanel } from './BlockingQuestionsPanel';
import { ExecutionObservabilityPanel } from './ExecutionObservabilityPanel';
import { PlanImport } from './PlanImport';
import { PlanReview } from './PlanReview';
import { PlannerChat } from './PlannerChat';
import { RemediationDecisionPanel } from './RemediationDecisionPanel';
import { StatusBadge } from './StatusBadge';

interface RunWorkspaceProps {
  detail: RunDetail;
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
  const integrationResult = detail.integrationResult ?? null;
  const selectedAgent = roster.find((agent) => agent.id === selectedAgentId) ?? roster[0] ?? null;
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
          tasks when the VM is configured. Progress is recorded in the event log; refresh to see new
          events until the execution board is implemented.
        </p>
      ) : null}

      {run.status === 'draft' ? (
        <p className="notice">
          This run is a draft. Starting it activates the planner slot and makes it the single active
          project run.
        </p>
      ) : null}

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

      {integrationResult ? (
        <section className="panel integration-result" aria-labelledby="integration-result-title">
          <div className="section-heading">
            <div>
              <p className="eyebrow">Integration</p>
              <h2 id="integration-result-title">Integration result</h2>
            </div>
            <span className="count">{integrationResult.policy}</span>
          </div>
          <dl className="inspector-list">
            <div>
              <dt>Status</dt>
              <dd>
                {integrationResult.status === 'merged'
                  ? 'Merged into base branch'
                  : integrationResult.status === 'pr_open'
                    ? 'Pull request open for review'
                    : 'Integration blocked'}
              </dd>
            </div>
            <div>
              <dt>Branches</dt>
              <dd>
                {integrationResult.branch} → {integrationResult.baseBranch}
              </dd>
            </div>
            <div>
              <dt>Auto-merge</dt>
              <dd>{integrationResult.autoMergeAllowed ? 'allowed by policy' : 'disabled'}</dd>
            </div>
            {integrationResult.prNumber ? (
              <div>
                <dt>Pull request</dt>
                <dd>
                  {integrationResult.prUrl ? (
                    <a href={integrationResult.prUrl} target="_blank" rel="noreferrer">
                      PR #{integrationResult.prNumber}
                    </a>
                  ) : (
                    `PR #${integrationResult.prNumber}`
                  )}
                  {integrationResult.prState ? ` (${integrationResult.prState})` : ''}
                </dd>
              </div>
            ) : null}
            {integrationResult.mergeCommit ? (
              <div>
                <dt>Merge commit</dt>
                <dd>{integrationResult.mergeCommit.slice(0, 12)}</dd>
              </div>
            ) : null}
            {integrationResult.feedback ? (
              <div>
                <dt>PR feedback</dt>
                <dd>
                  {integrationResult.feedback.checks.length} check(s),{' '}
                  {integrationResult.feedback.reviews.length} review(s),{' '}
                  {integrationResult.feedback.comments.length} comment(s)
                </dd>
              </div>
            ) : null}
          </dl>
          {integrationResult.error ? (
            <p className="form-message form-message--error" role="alert">
              {integrationResult.error}
            </p>
          ) : null}
        </section>
      ) : null}

      <ExecutionObservabilityPanel
        runId={run.id}
        selectedAgentId={selectedAgentId ?? selectedAgent?.id ?? null}
        latestEventSeq={events.at(-1)?.seq ?? 0}
        tasks={detail.tasks}
        onRefresh={onRefreshRun}
      />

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
            selectedAgentId={selectedAgent?.id ?? null}
            onSelectAgent={onSelectAgent}
          />
        </section>

        <section className="panel inspector" aria-labelledby="inspector-title">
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
            Permissions are advisory in the shared-VM model. They describe expected behavior, not a
            security boundary.
          </p>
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
