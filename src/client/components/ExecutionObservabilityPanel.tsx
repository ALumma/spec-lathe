import { useCallback, useEffect, useRef, useState } from 'react';
import type { TaskStatus } from '../../shared/status';
import type { RunAgent, RunExecutionHistory, RunTask } from '../../shared/types';
import { api } from '../api';
import { StatusBadge } from './StatusBadge';

interface ExecutionObservabilityPanelProps {
  runId: string;
  selectedAgentId: string | null;
  latestEventSeq: number;
  tasks: RunTask[];
  agents?: RunAgent[];
  onRefresh?: () => void | Promise<void>;
}

const TASK_STATUS_LABELS: Record<TaskStatus, string> = {
  queued: 'Queued',
  running: 'Running',
  succeeded: 'Succeeded',
  failed: 'Failed',
  blocked: 'Blocked',
};

function agentFiltered<T extends { agentId: string | null }>(
  items: T[],
  agentId: string | null,
): T[] {
  return agentId ? items.filter((item) => item.agentId === agentId) : items;
}

function formatTime(value: string | null): string {
  return value ? new Date(value).toLocaleString() : '—';
}

function JsonDetails({ label, value }: { label: string; value: unknown }) {
  return (
    <details className="observability-details">
      <summary>{label}</summary>
      <pre>{JSON.stringify(value, null, 2)}</pre>
    </details>
  );
}

export function ExecutionObservabilityPanel({
  runId,
  selectedAgentId,
  latestEventSeq,
  tasks,
  agents = [],
  onRefresh,
}: ExecutionObservabilityPanelProps) {
  const [history, setHistory] = useState<RunExecutionHistory | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const requestIdRef = useRef(0);
  const latestSeqRef = useRef(latestEventSeq);
  const refreshTimerRef = useRef<number | null>(null);
  const onRefreshRef = useRef(onRefresh);

  useEffect(() => {
    onRefreshRef.current = onRefresh;
  }, [onRefresh]);

  const loadHistory = useCallback(async () => {
    const requestId = ++requestIdRef.current;
    try {
      const result = await api.getRunHistory(runId);
      if (requestId !== requestIdRef.current) return;
      setHistory(result);
      setError(null);
    } catch (caught) {
      if (requestId !== requestIdRef.current) return;
      setError(caught instanceof Error ? caught.message : 'Could not load execution history.');
    } finally {
      if (requestId === requestIdRef.current) setLoading(false);
    }
  }, [runId]);

  useEffect(() => {
    latestSeqRef.current = latestEventSeq;
    setHistory(null);
    setLoading(true);
    setError(null);
    void loadHistory();
    // The initial event cursor is only captured when the run changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runId, loadHistory]);

  useEffect(() => {
    if (typeof EventSource === 'undefined') return;
    const source = new EventSource(
      `/api/runs/${runId}/events/stream?after=${latestSeqRef.current}`,
    );
    const scheduleRefresh = () => {
      if (refreshTimerRef.current !== null) return;
      refreshTimerRef.current = window.setTimeout(() => {
        refreshTimerRef.current = null;
        void loadHistory();
        try {
          void Promise.resolve(onRefreshRef.current?.()).catch(() => undefined);
        } catch {
          // Parent refresh failures must not break live history updates.
        }
      }, 100);
    };
    source.onmessage = (event) => {
      try {
        const parsed = JSON.parse(event.data) as { seq?: unknown };
        if (typeof parsed.seq === 'number') {
          latestSeqRef.current = Math.max(latestSeqRef.current, parsed.seq);
        }
      } catch {
        // Ignore malformed SSE data and still refresh.
      }
      scheduleRefresh();
    };
    return () => {
      source.close();
      if (refreshTimerRef.current !== null) {
        window.clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
    };
  }, [runId, loadHistory]);

  const inferenceRequests = history
    ? agentFiltered(history.inferenceRequests, selectedAgentId)
    : [];
  const messages = history ? agentFiltered(history.messages, selectedAgentId) : [];
  const agentMessages = history
    ? (history.agentMessages ?? []).filter(
        (message) =>
          !selectedAgentId ||
          message.senderAgentId === selectedAgentId ||
          message.recipientAgentId === selectedAgentId,
      )
    : [];
  const agentNames = new Map(agents.map((agent) => [agent.id, agent.name]));
  const toolCalls = history ? agentFiltered(history.toolCalls, selectedAgentId) : [];
  const terminalCommands = history ? agentFiltered(history.terminalCommands, selectedAgentId) : [];
  const checkpoints = history ? agentFiltered(history.checkpoints, selectedAgentId) : [];
  const artifacts = history ? agentFiltered(history.artifacts, selectedAgentId) : [];
  const compactions = history ? agentFiltered(history.compactions ?? [], selectedAgentId) : [];
  const workingNotes = history ? agentFiltered(history.workingNotes ?? [], selectedAgentId) : [];
  const usageEntries = history
    ? selectedAgentId
      ? history.usage.filter((entry) => entry.agentId === selectedAgentId)
      : history.usage
    : [];
  const totalTokens = usageEntries.reduce((total, entry) => total + entry.totalTokens, 0);

  return (
    <>
      <section className="panel task-board" aria-labelledby="task-board-title">
        <div className="section-heading">
          <div>
            <p className="eyebrow">Execution</p>
            <h2 id="task-board-title">Task board</h2>
          </div>
          <span className="count">{tasks.length}</span>
        </div>
        {tasks.length > 0 ? (
          <ul className="task-board__list">
            {tasks.map((task) => (
              <li key={task.id}>
                <div className="task-board__title">
                  <strong>
                    {task.planTaskId}: {task.title}
                  </strong>
                  <StatusBadge status={task.status} label={TASK_STATUS_LABELS[task.status]} />
                </div>
                <p className="muted">
                  {task.role} · {task.taskKind} · attempts {task.attemptCount}/{task.maxAttempts}
                  {task.branch ? ` · ${task.branch}` : ''}
                </p>
                {task.dependsOn.length > 0 ? (
                  <p className="fine-print">Depends on: {task.dependsOn.join(', ')}</p>
                ) : null}
                {task.error ? (
                  <p className="form-message form-message--error">{task.error}</p>
                ) : null}
              </li>
            ))}
          </ul>
        ) : (
          <p className="empty-state">No tasks materialized yet.</p>
        )}
      </section>

      <section className="panel execution-history" aria-labelledby="execution-history-title">
        <div className="section-heading">
          <div>
            <p className="eyebrow">Observability</p>
            <h2 id="execution-history-title">Agent history &amp; artifacts</h2>
          </div>
          <div className="credential-heading-actions">
            <span className="count">{totalTokens} tokens</span>
            <button
              className="button"
              type="button"
              onClick={() => void loadHistory()}
              disabled={loading}
            >
              {loading ? 'Refreshing…' : 'Refresh history'}
            </button>
          </div>
        </div>

        {error ? (
          <p className="form-message form-message--error" role="alert">
            {error}
          </p>
        ) : null}
        {!history && loading ? <p className="empty-state">Loading execution history…</p> : null}
        {history ? (
          <>
            <p className="fine-print">
              History refreshes automatically from the run SSE event stream. Showing{' '}
              {selectedAgentId ? 'the selected agent' : 'all agents'}.
            </p>
            <div className="observability-grid">
              <section>
                <h3>Inference requests ({inferenceRequests.length})</h3>
                {inferenceRequests.length > 0 ? (
                  <ol className="observability-list">
                    {inferenceRequests.map((request) => (
                      <li key={request.id}>
                        <div className="task-board__title">
                          <strong>
                            #{request.id} {request.purpose}
                          </strong>
                          <span className="count">{request.status}</span>
                        </div>
                        <p className="fine-print">
                          {request.model ?? 'unknown model'} ·{' '}
                          {request.finishReason ?? 'no finish reason'} · {request.totalTokens}{' '}
                          tokens
                          {request.durationMs !== null ? ` · ${request.durationMs} ms` : ''}
                        </p>
                        {request.error ? (
                          <p className="form-message form-message--error">{request.error}</p>
                        ) : null}
                        <JsonDetails label="Request & response" value={request} />
                      </li>
                    ))}
                  </ol>
                ) : (
                  <p className="empty-state">No inference requests recorded.</p>
                )}
              </section>

              <section>
                <h3>Conversation ({messages.length})</h3>
                {messages.length > 0 ? (
                  <ol className="observability-list">
                    {messages.map((message) => (
                      <li key={message.id}>
                        <div className="task-board__title">
                          <strong>
                            {message.role}
                            {message.name ? ` · ${message.name}` : ''}
                          </strong>
                          <time dateTime={message.createdAt}>
                            {new Date(message.createdAt).toLocaleTimeString()}
                          </time>
                        </div>
                        {message.content ? <pre>{message.content}</pre> : null}
                        {message.toolCalls.length > 0 ? (
                          <JsonDetails label="Tool calls" value={message.toolCalls} />
                        ) : null}
                      </li>
                    ))}
                  </ol>
                ) : (
                  <p className="empty-state">No conversation messages recorded.</p>
                )}
              </section>

              <section>
                <h3>Agent messages ({agentMessages.length})</h3>
                {agentMessages.length > 0 ? (
                  <ol className="observability-list">
                    {agentMessages.map((message) => (
                      <li key={message.id}>
                        <div className="task-board__title">
                          <strong>
                            {agentNames.get(message.senderAgentId ?? '') ??
                              message.senderAgentId?.slice(0, 8) ??
                              'unknown'}{' '}
                            →{' '}
                            {agentNames.get(message.recipientAgentId ?? '') ??
                              message.recipientAgentId?.slice(0, 8) ??
                              'unknown'}
                          </strong>
                          <time dateTime={message.createdAt}>
                            {new Date(message.createdAt).toLocaleTimeString()}
                          </time>
                        </div>
                        <pre>{message.content}</pre>
                        <p className="fine-print">
                          {message.deliveredAt
                            ? `Delivered ${new Date(message.deliveredAt).toLocaleString()}`
                            : 'Not delivered yet'}
                        </p>
                      </li>
                    ))}
                  </ol>
                ) : (
                  <p className="empty-state">No agent-to-agent messages recorded.</p>
                )}
              </section>

              <section>
                <h3>Tool calls ({toolCalls.length})</h3>
                {toolCalls.length > 0 ? (
                  <ol className="observability-list">
                    {toolCalls.map((call) => (
                      <li key={call.id}>
                        <div className="task-board__title">
                          <strong>{call.toolName}</strong>
                          <span className="count">{call.status}</span>
                        </div>
                        <p className="fine-print">
                          {call.toolCallId}
                          {call.exitCode !== null ? ` · exit ${call.exitCode}` : ''}
                          {call.durationMs !== null ? ` · ${call.durationMs} ms` : ''}
                        </p>
                        {call.error ? (
                          <p className="form-message form-message--error">{call.error}</p>
                        ) : null}
                        <JsonDetails label="Arguments & result" value={call} />
                      </li>
                    ))}
                  </ol>
                ) : (
                  <p className="empty-state">No tool calls recorded.</p>
                )}
              </section>

              <section>
                <h3>Terminal ({terminalCommands.length})</h3>
                {terminalCommands.length > 0 ? (
                  <ol className="observability-list">
                    {terminalCommands.map((command) => (
                      <li key={command.id}>
                        <div className="task-board__title">
                          <strong>{command.command}</strong>
                          <span className="count">
                            {command.exitCode === null ? 'pending' : `exit ${command.exitCode}`}
                          </span>
                        </div>
                        {command.stdout ? <pre>{command.stdout}</pre> : null}
                        {command.stderr ? (
                          <pre className="observability-stderr">{command.stderr}</pre>
                        ) : null}
                      </li>
                    ))}
                  </ol>
                ) : (
                  <p className="empty-state">No terminal commands recorded.</p>
                )}
              </section>

              <section>
                <h3>Checkpoints ({checkpoints.length})</h3>
                {checkpoints.length > 0 ? (
                  <ol className="observability-list">
                    {checkpoints.map((checkpoint) => (
                      <li key={checkpoint.id}>
                        <div className="task-board__title">
                          <strong>
                            #{checkpoint.id} {checkpoint.label}
                          </strong>
                          <time dateTime={checkpoint.createdAt}>
                            {new Date(checkpoint.createdAt).toLocaleTimeString()}
                          </time>
                        </div>
                        <p className="fine-print">{checkpoint.toolCallId ?? 'no tool call'}</p>
                        <JsonDetails label="Checkpoint state" value={checkpoint.state} />
                      </li>
                    ))}
                  </ol>
                ) : (
                  <p className="empty-state">No checkpoints recorded.</p>
                )}
              </section>

              <section>
                <h3>Context compactions ({compactions.length})</h3>
                {compactions.length > 0 ? (
                  <ol className="observability-list">
                    {compactions.map((compaction) => (
                      <li key={compaction.id}>
                        <div className="task-board__title">
                          <strong>
                            #{compaction.id} {compaction.scope}
                          </strong>
                          <span className="count">
                            {compaction.tokenCountBefore} → {compaction.tokenCountAfter} tokens
                          </span>
                        </div>
                        <p className="fine-print">
                          {compaction.compactedMessageCount} messages compacted ·{' '}
                          {formatTime(compaction.createdAt)}
                        </p>
                        <details className="observability-details">
                          <summary>Compaction summary</summary>
                          <pre>{compaction.summary}</pre>
                        </details>
                      </li>
                    ))}
                  </ol>
                ) : (
                  <p className="empty-state">No context compactions recorded.</p>
                )}
              </section>

              <section>
                <h3>Working notes ({workingNotes.length})</h3>
                {workingNotes.length > 0 ? (
                  <ol className="observability-list">
                    {workingNotes.map((note) => (
                      <li key={note.id}>
                        <div className="task-board__title">
                          <strong>{note.key}</strong>
                          <time dateTime={note.updatedAt}>
                            {new Date(note.updatedAt).toLocaleTimeString()}
                          </time>
                        </div>
                        {note.tags.length > 0 ? (
                          <p className="fine-print">Tags: {note.tags.join(', ')}</p>
                        ) : null}
                        <pre>{note.content}</pre>
                      </li>
                    ))}
                  </ol>
                ) : (
                  <p className="empty-state">No persistent working notes recorded.</p>
                )}
              </section>

              <section>
                <h3>Artifacts ({artifacts.length})</h3>
                {artifacts.length > 0 ? (
                  <ol className="observability-list">
                    {artifacts.map((artifact) => (
                      <li key={artifact.id}>
                        <div className="task-board__title">
                          <strong>{artifact.name}</strong>
                          <span className="count">{artifact.kind}</span>
                        </div>
                        <p className="fine-print">
                          {artifact.mediaType ?? 'unknown type'} · {formatTime(artifact.createdAt)}
                        </p>
                        {artifact.content ? (
                          <details className="observability-details">
                            <summary>Artifact content</summary>
                            <pre>{artifact.content}</pre>
                          </details>
                        ) : null}
                      </li>
                    ))}
                  </ol>
                ) : (
                  <p className="empty-state">No artifacts recorded.</p>
                )}
              </section>
            </div>
          </>
        ) : null}
      </section>
    </>
  );
}
