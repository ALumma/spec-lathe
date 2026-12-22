import { useCallback, useEffect, useState } from 'react';
import type { RunStatus, TaskStatus } from '../../shared/status';
import type { RunReport } from '../../shared/types';
import { api } from '../api';
import { IntegrationResultPanel } from './IntegrationResultPanel';
import { StatusBadge } from './StatusBadge';

interface RunReportPanelProps {
  runId: string;
  runStatus: RunStatus;
  latestEventSeq: number;
  disabled: boolean;
  completing: boolean;
  onComplete: (note: string) => Promise<void> | void;
  onRetryIntegration?: () => Promise<void> | void;
  retryingIntegration?: boolean;
}

const TASK_STATUS_LABELS: Record<TaskStatus, string> = {
  queued: 'Queued',
  running: 'Running',
  succeeded: 'Succeeded',
  failed: 'Failed',
  blocked: 'Blocked',
};

function formatTime(value: string | null): string {
  return value ? new Date(value).toLocaleString() : '—';
}

export function RunReportPanel({
  runId,
  runStatus,
  latestEventSeq,
  disabled,
  completing,
  onComplete,
  onRetryIntegration,
  retryingIntegration = false,
}: RunReportPanelProps) {
  const [report, setReport] = useState<RunReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState('');

  const loadReport = useCallback(
    async (signal?: { cancelled: boolean }) => {
      try {
        const result = await api.getRunReport(runId);
        if (signal?.cancelled) return;
        setReport(result);
        setError(null);
      } catch (caught) {
        if (signal?.cancelled) return;
        setError(caught instanceof Error ? caught.message : 'Could not load the run report.');
      } finally {
        if (!signal?.cancelled) setLoading(false);
      }
    },
    [runId],
  );

  useEffect(() => {
    setReport(null);
    setLoading(true);
    setError(null);
    setNote('');
  }, [runId]);

  useEffect(() => {
    const signal = { cancelled: false };
    const timer = window.setTimeout(() => {
      void loadReport(signal);
    }, 100);
    return () => {
      signal.cancelled = true;
      window.clearTimeout(timer);
    };
  }, [runId, runStatus, latestEventSeq, loadReport]);

  const completion = report?.completion;
  const readyToAccept = completion?.canComplete === true && runStatus === 'waiting_for_user';

  return (
    <section className="panel run-report" aria-labelledby="run-report-title">
      <div className="section-heading">
        <div>
          <p className="eyebrow">Acceptance</p>
          <h2 id="run-report-title">Final run report</h2>
        </div>
        <div className="credential-heading-actions">
          {report ? (
            <span className="count">
              {report.implementation.succeededTasks}/{report.implementation.totalTasks} tasks
            </span>
          ) : null}
          <button
            className="button"
            type="button"
            onClick={() => {
              setLoading(true);
              void loadReport();
            }}
            disabled={loading}
          >
            {loading ? 'Refreshing…' : 'Refresh report'}
          </button>
        </div>
      </div>

      {error ? (
        <p className="form-message form-message--error" role="alert">
          {error}
        </p>
      ) : null}
      {!report && loading ? <p className="empty-state">Loading final run report…</p> : null}

      {report ? (
        <>
          <section className="run-report__section" aria-labelledby="run-report-acceptance-title">
            <h3 id="run-report-acceptance-title">Completion acceptance</h3>
            {runStatus === 'completed' ? (
              <p className="notice notice--success">
                Run accepted and completed
                {report.completion.acceptedAt
                  ? ` at ${formatTime(report.completion.acceptedAt)}`
                  : ''}
                {report.completion.note ? ` — ${report.completion.note}` : '.'}
              </p>
            ) : runStatus === 'waiting_for_user' ? (
              <>
                {completion && completion.blockers.length > 0 ? (
                  <div className="run-report__blockers">
                    <strong>Completion blockers</strong>
                    <ul>
                      {completion.blockers.map((blocker) => (
                        <li key={blocker}>{blocker}</li>
                      ))}
                    </ul>
                  </div>
                ) : null}
                <form
                  className="run-report__acceptance"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (!readyToAccept || disabled) return;
                    void onComplete(note);
                  }}
                >
                  <label>
                    Acceptance note (optional)
                    <textarea
                      value={note}
                      rows={2}
                      maxLength={20_000}
                      disabled={!readyToAccept || disabled}
                      onChange={(event) => setNote(event.target.value)}
                    />
                  </label>
                  <button
                    className="button button--primary"
                    type="submit"
                    disabled={!readyToAccept || disabled}
                  >
                    {completing ? 'Completing…' : 'Accept and complete run'}
                  </button>
                </form>
              </>
            ) : (
              <p className="fine-print">
                Completion acceptance becomes available when execution pauses for user acceptance.
              </p>
            )}
          </section>

          <section className="run-report__section" aria-labelledby="run-report-summary-title">
            <h3 id="run-report-summary-title">Summary</h3>
            <dl className="inspector-list">
              <div>
                <dt>Plan</dt>
                <dd>
                  {report.plan
                    ? `v${report.plan.version} — ${report.plan.summary}`
                    : 'No plan recorded'}
                </dd>
              </div>
              <div>
                <dt>Integration policy</dt>
                <dd>
                  {report.plan
                    ? `${report.plan.integrationPolicy} (effective: ${report.plan.effectiveIntegrationPolicy})`
                    : '—'}
                </dd>
              </div>
              <div>
                <dt>Tasks</dt>
                <dd>
                  {report.implementation.succeededTasks} succeeded,{' '}
                  {report.implementation.failedTasks} failed, {report.implementation.blockedTasks}{' '}
                  blocked of {report.implementation.totalTasks}
                </dd>
              </div>
              <div>
                <dt>Usage</dt>
                <dd>
                  {report.usage.totalTokens} tokens across {report.usage.requestCount} request(s)
                  {report.usage.models.length > 0 ? ` · ${report.usage.models.join(', ')}` : ''}
                </dd>
              </div>
            </dl>
          </section>

          <section className="run-report__section" aria-labelledby="run-report-tasks-title">
            <h3 id="run-report-tasks-title">
              Implementation results ({report.implementation.tasks.length})
            </h3>
            {report.implementation.tasks.length > 0 ? (
              <ul className="observability-list run-report__tasks">
                {report.implementation.tasks.map((entry) => {
                  const task = entry.task;
                  const latestAttempt = entry.attempts.at(-1);
                  const summary = entry.completion?.summary ?? latestAttempt?.resultSummary ?? null;
                  return (
                    <li key={task.id}>
                      <div className="task-board__title">
                        <strong>
                          {task.planTaskId}: {task.title}
                        </strong>
                        <StatusBadge status={task.status} label={TASK_STATUS_LABELS[task.status]} />
                      </div>
                      <p className="muted">
                        {task.role} · {task.taskKind} · attempts {entry.attempts.length}/
                        {task.maxAttempts}
                        {task.branch ? ` · ${task.branch}` : ''}
                      </p>
                      {summary ? <p>{summary}</p> : null}
                      {task.error ? (
                        <p className="form-message form-message--error">{task.error}</p>
                      ) : null}

                      <details className="observability-details">
                        <summary>Attempts ({entry.attempts.length})</summary>
                        {entry.attempts.length > 0 ? (
                          <ol className="observability-list">
                            {entry.attempts.map((attempt) => (
                              <li key={attempt.id}>
                                <div className="task-board__title">
                                  <strong>Attempt {attempt.attemptNumber}</strong>
                                  <span className="count">{attempt.status}</span>
                                </div>
                                <p className="fine-print">
                                  {formatTime(attempt.startedAt)} → {formatTime(attempt.endedAt)} ·{' '}
                                  {attempt.inferenceUsage.totalTokens} tokens
                                </p>
                                {attempt.resultSummary ? <p>{attempt.resultSummary}</p> : null}
                                {attempt.error ? (
                                  <p className="form-message form-message--error">
                                    {attempt.error}
                                  </p>
                                ) : null}
                              </li>
                            ))}
                          </ol>
                        ) : (
                          <p className="empty-state">No attempts recorded.</p>
                        )}
                      </details>

                      <details className="observability-details">
                        <summary>Evidence ({entry.evidence.length})</summary>
                        {entry.evidence.length > 0 ? (
                          <ol className="observability-list">
                            {entry.evidence.map((evidence) => (
                              <li key={evidence.id}>
                                <div className="task-board__title">
                                  <strong>{evidence.kind}</strong>
                                  <time dateTime={evidence.createdAt}>
                                    {new Date(evidence.createdAt).toLocaleTimeString()}
                                  </time>
                                </div>
                                {evidence.summary ? <p>{evidence.summary}</p> : null}
                                <pre>{JSON.stringify(evidence.payload, null, 2)}</pre>
                              </li>
                            ))}
                          </ol>
                        ) : (
                          <p className="empty-state">No evidence recorded.</p>
                        )}
                      </details>

                      <details className="observability-details">
                        <summary>Diff ({entry.diffs.length})</summary>
                        {entry.diffs.length > 0 ? (
                          <ol className="observability-list">
                            {entry.diffs.map((diff) => (
                              <li key={diff.toolCallId}>
                                <p className="fine-print">
                                  {diff.toolCallId} · {formatTime(diff.capturedAt)}
                                </p>
                                <pre>{diff.diff}</pre>
                              </li>
                            ))}
                          </ol>
                        ) : (
                          <p className="empty-state">No git_diff output recorded for this task.</p>
                        )}
                      </details>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="empty-state">No tasks have been materialized for this run.</p>
            )}
          </section>

          <div className="run-report__grid">
            <section className="run-report__section" aria-labelledby="run-report-tests-title">
              <h3 id="run-report-tests-title">Automated tests ({report.tests.length})</h3>
              {report.tests.length > 0 ? (
                <ul className="observability-list">
                  {report.tests.map((test, index) => (
                    <li key={`${test.taskId}-${test.createdAt}-${index}`}>
                      <div className="task-board__title">
                        <strong>{test.command}</strong>
                        <span className="count">
                          {test.exitCode === 0 ? 'passed' : `exit ${test.exitCode}`}
                        </span>
                      </div>
                      <p className="fine-print">
                        {test.planTaskId}
                        {test.attemptNumber !== null
                          ? ` · attempt ${test.attemptNumber}`
                          : ''} · {formatTime(test.createdAt)}
                      </p>
                      {test.stdout ? <pre>{test.stdout}</pre> : null}
                      {test.stderr ? (
                        <pre className="observability-stderr">{test.stderr}</pre>
                      ) : null}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="empty-state">No test evidence recorded.</p>
              )}
            </section>

            <section className="run-report__section" aria-labelledby="run-report-reviews-title">
              <h3 id="run-report-reviews-title">Reviewer sign-off ({report.reviews.length})</h3>
              {report.reviews.length > 0 ? (
                <ul className="observability-list">
                  {report.reviews.map((review, index) => (
                    <li key={`${review.taskId}-${review.createdAt}-${index}`}>
                      <div className="task-board__title">
                        <strong>
                          {review.planTaskId} · verdict {review.verdict}
                        </strong>
                        <span className="count">
                          {review.active ? 'active' : 'superseded'} · round{' '}
                          {review.remediationRound}
                        </span>
                      </div>
                      {review.findings.length > 0 ? (
                        <div>
                          <p className="fine-print">Findings</p>
                          <ul>
                            {review.findings.map((finding) => (
                              <li key={finding}>{finding}</li>
                            ))}
                          </ul>
                        </div>
                      ) : null}
                      {review.requiredChanges.length > 0 ? (
                        <div>
                          <p className="fine-print">Required changes</p>
                          <ul>
                            {review.requiredChanges.map((change) => (
                              <li key={change}>{change}</li>
                            ))}
                          </ul>
                        </div>
                      ) : null}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="empty-state">No reviewer verdicts recorded.</p>
              )}
            </section>
          </div>

          <section className="run-report__section" aria-labelledby="run-report-issues-title">
            <h3 id="run-report-issues-title">
              Outstanding issues ({report.outstandingIssues.length})
            </h3>
            {report.outstandingIssues.length > 0 ? (
              <ul className="run-report__issues">
                {report.outstandingIssues.map((issue) => (
                  <li key={issue}>{issue}</li>
                ))}
              </ul>
            ) : (
              <p className="empty-state">No outstanding issues recorded.</p>
            )}
          </section>

          <section className="run-report__section" aria-labelledby="run-report-integration-title">
            <h3 id="run-report-integration-title">Pull request &amp; integration</h3>
            {report.integration ? (
              <IntegrationResultPanel
                result={report.integration}
                onRetry={runStatus === 'waiting_for_user' ? onRetryIntegration : undefined}
                retrying={retryingIntegration}
                disabled={disabled}
              />
            ) : (
              <p className="empty-state">No integration result recorded.</p>
            )}
          </section>
        </>
      ) : null}
    </section>
  );
}
