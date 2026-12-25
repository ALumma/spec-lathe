import type { RunIntegrationResult } from '../../shared/types';

interface IntegrationResultPanelProps {
  result: RunIntegrationResult;
  onRetry?: () => Promise<void> | void;
  retrying?: boolean;
  disabled?: boolean;
}

export function IntegrationResultPanel({
  result,
  onRetry,
  retrying = false,
  disabled = false,
}: IntegrationResultPanelProps) {
  const feedback = result.feedback;
  return (
    <section className="panel integration-result" aria-labelledby="integration-result-title">
      <div className="section-heading">
        <div>
          <p className="eyebrow">Integration</p>
          <h2 id="integration-result-title">Integration result</h2>
        </div>
        <span className="count">{result.policy}</span>
      </div>
      <dl className="inspector-list">
        <div>
          <dt>Status</dt>
          <dd>
            {result.status === 'merged'
              ? 'Merged into base branch'
              : result.status === 'pr_open'
                ? 'Pull request open for review'
                : result.status === 'remediating'
                  ? 'PR feedback remediation in progress'
                  : 'Integration blocked'}
          </dd>
        </div>
        <div>
          <dt>Branches</dt>
          <dd>
            {result.branch} → {result.baseBranch}
          </dd>
        </div>
        <div>
          <dt>Auto-merge</dt>
          <dd>{result.autoMergeAllowed ? 'allowed by policy' : 'disabled'}</dd>
        </div>
        {result.prNumber ? (
          <div>
            <dt>Pull request</dt>
            <dd>
              {result.prUrl ? (
                <a href={result.prUrl} target="_blank" rel="noreferrer">
                  PR #{result.prNumber}
                </a>
              ) : (
                `PR #${result.prNumber}`
              )}
              {result.prState ? ` (${result.prState})` : ''}
            </dd>
          </div>
        ) : null}
        {result.mergeCommit ? (
          <div>
            <dt>Merge commit</dt>
            <dd>{result.mergeCommit.slice(0, 12)}</dd>
          </div>
        ) : null}
        {result.remediation ? (
          <div>
            <dt>PR remediation</dt>
            <dd>
              Round {result.remediation.round}/{result.remediation.maxRounds} ·{' '}
              {result.remediation.planTaskId} ({result.remediation.issueCount} issue
              {result.remediation.issueCount === 1 ? '' : 's'})
            </dd>
          </div>
        ) : null}
      </dl>
      {result.error ? (
        <p className="form-message form-message--error" role="alert">
          {result.error}
        </p>
      ) : null}
      {result.status === 'blocked' && onRetry ? (
        <div className="integration-retry">
          <p className="fine-print">
            Retry reruns orchestrator-owned push, pull request, and merge finalization using the
            persisted idempotency records.
          </p>
          <button
            className="button button--primary"
            type="button"
            onClick={() => void onRetry()}
            disabled={disabled || retrying}
          >
            {retrying ? 'Retrying…' : 'Retry integration'}
          </button>
        </div>
      ) : null}
      {feedback ? (
        <div className="integration-feedback">
          <h3>PR checks ({feedback.checks.length})</h3>
          {feedback.checks.length > 0 ? (
            <ul className="observability-list">
              {feedback.checks.map((check, index) => (
                <li key={`${check.name}-${index}`}>
                  <div className="task-board__title">
                    <strong>{check.name}</strong>
                    <span className="count">
                      {check.status}
                      {check.conclusion ? ` · ${check.conclusion}` : ''}
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <p className="fine-print">No checks reported.</p>
          )}
          <h3>PR reviews ({feedback.reviews.length})</h3>
          {feedback.reviews.length > 0 ? (
            <ul className="observability-list">
              {feedback.reviews.map((review, index) => (
                <li key={`${review.author ?? 'reviewer'}-${index}`}>
                  <div className="task-board__title">
                    <strong>{review.author ?? 'Unknown author'}</strong>
                    <span className="count">{review.state}</span>
                  </div>
                  {review.body ? <pre>{review.body}</pre> : null}
                </li>
              ))}
            </ul>
          ) : (
            <p className="fine-print">No reviews reported.</p>
          )}
          <h3>PR comments ({feedback.comments.length})</h3>
          {feedback.comments.length > 0 ? (
            <ul className="observability-list">
              {feedback.comments.map((comment, index) => (
                <li key={`${comment.author ?? 'commenter'}-${index}`}>
                  <div className="task-board__title">
                    <strong>{comment.author ?? 'Unknown author'}</strong>
                  </div>
                  <pre>{comment.body}</pre>
                </li>
              ))}
            </ul>
          ) : (
            <p className="fine-print">No comments reported.</p>
          )}
        </div>
      ) : null}
    </section>
  );
}
