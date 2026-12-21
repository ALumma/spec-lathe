import { buildTraceability, type IntegrationPolicy, type Plan } from '../../shared/plan';

interface PlanReviewProps {
  plan: Plan;
  effectiveIntegrationPolicy: IntegrationPolicy;
  canApprove?: boolean;
  busy?: boolean;
  onApprove?: () => void;
}

export function PlanReview({
  plan,
  effectiveIntegrationPolicy,
  canApprove = false,
  busy = false,
  onApprove,
}: PlanReviewProps) {
  const traceability = buildTraceability(plan);
  const deferred = plan.requirements.filter(
    (requirement) => requirement.disposition === 'deferred',
  );

  return (
    <section className="panel plan-review" aria-labelledby="plan-review-title">
      <div className="section-heading">
        <div>
          <p className="eyebrow">Design gate · v{plan.version}</p>
          <h2 id="plan-review-title">Plan review</h2>
        </div>
        <span className="count">{plan.tasks.length} tasks</span>
      </div>

      <p className="plan-review__summary">{plan.summary}</p>

      <p className="plan-review__policy">
        <strong>
          Integration policy:{' '}
          {effectiveIntegrationPolicy === 'review' ? 'Review branch' : 'Auto-merge'}.
        </strong>{' '}
        {effectiveIntegrationPolicy === 'review'
          ? 'The orchestrator pushes the run branch and stops for your review before merging into the base branch.'
          : 'After tests and reviewer sign-off, the orchestrator merges the run branch into the base branch and pushes.'}
        {plan.integrationPolicy !== effectiveIntegrationPolicy
          ? ' Overridden after review remediation exhaustion; auto-merge is disabled for this run.'
          : ''}{' '}
        Force-push and automatic branch deletion are prohibited.
      </p>

      {plan.assumptions.length > 0 ? (
        <section className="plan-review__assumptions" aria-label="Plan assumptions">
          <h3>Assumptions</h3>
          <ul>
            {plan.assumptions.map((assumption) => (
              <li key={assumption}>{assumption}</li>
            ))}
          </ul>
        </section>
      ) : null}

      {plan.blockingQuestions.length > 0 ? (
        <section className="plan-review__questions" aria-label="Plan blocking questions">
          <h3>Blocking questions</h3>
          <ul>
            {plan.blockingQuestions.map((question) => (
              <li key={question.id}>
                <strong>{question.id}</strong>: {question.question}
                {question.reason ? (
                  <span className="table-subtitle"> — {question.reason}</span>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <div className="metric-grid">
        <div className="metric">
          <span className="metric__value">{plan.requirements.length}</span>
          <span className="metric__label">requirements</span>
        </div>
        <div className="metric">
          <span className="metric__value">{traceability.filter((row) => row.mapped).length}</span>
          <span className="metric__label">mapped</span>
        </div>
        <div className="metric">
          <span className="metric__value">{deferred.length}</span>
          <span className="metric__label">deferred</span>
        </div>
        <div className="metric">
          <span className="metric__value">{plan.tasks.length}</span>
          <span className="metric__label">tasks</span>
        </div>
      </div>

      <div className="table-wrap">
        <table>
          <caption>Requirement traceability</caption>
          <thead>
            <tr>
              <th scope="col">Requirement</th>
              <th scope="col">Disposition</th>
              <th scope="col">Tasks</th>
            </tr>
          </thead>
          <tbody>
            {traceability.map((row) => (
              <tr key={row.requirement.id}>
                <td>
                  <strong>{row.requirement.id}</strong>
                  <span className="table-subtitle">{row.requirement.title}</span>
                </td>
                <td>
                  <span className={`tag tag--${row.requirement.disposition}`}>
                    {row.requirement.disposition}
                  </span>
                  {row.requirement.note ? (
                    <span className="table-subtitle">{row.requirement.note}</span>
                  ) : null}
                </td>
                <td>
                  {row.tasks.length > 0 ? (
                    <span>{row.tasks.map((task) => task.id).join(', ')}</span>
                  ) : (
                    <span className="muted">None</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <details className="disclosure">
        <summary>Design document</summary>
        <pre className="design-document">{plan.designMarkdown}</pre>
      </details>

      <details className="disclosure">
        <summary>Task breakdown</summary>
        <ol className="task-list">
          {plan.tasks.map((task) => (
            <li key={task.id}>
              <div className="task-list__heading">
                <strong>
                  {task.id} · {task.title}
                </strong>
                <span className="tag">{task.role}</span>
              </div>
              <p>{task.description}</p>
              <p className="task-list__meta">
                Requirements: {task.requirementIds.join(', ')}
                {task.dependsOn.length > 0 ? ` · Depends on: ${task.dependsOn.join(', ')}` : ''}
              </p>
              <ul>
                {task.acceptanceCriteria.map((criterion) => (
                  <li key={criterion}>{criterion}</li>
                ))}
              </ul>
            </li>
          ))}
        </ol>
      </details>

      {canApprove ? (
        <div className="approval-gate">
          <div>
            <strong>Design approval required</strong>
            <p className="muted">
              Execution cannot begin until you explicitly approve this plan. You remain the final
              authority on completion.
            </p>
          </div>
          <button
            className="button button--primary"
            type="button"
            onClick={onApprove}
            disabled={busy}
          >
            {busy ? 'Approving…' : 'Approve design'}
          </button>
        </div>
      ) : null}
    </section>
  );
}
