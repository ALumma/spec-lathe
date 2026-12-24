import type { AgentMessage, GraphConnection, RunAgent } from '../../shared/types';

interface AgentEdgeInspectorProps {
  connection: GraphConnection;
  sourceAgent: RunAgent | null;
  targetAgent: RunAgent | null;
  messages: AgentMessage[];
  onClose: () => void;
}

export function AgentEdgeInspector({
  connection,
  sourceAgent,
  targetAgent,
  messages,
  onClose,
}: AgentEdgeInspectorProps) {
  const count = messages.length;
  return (
    <>
      <div className="section-heading">
        <div>
          <p className="eyebrow">Selected edge</p>
          <h2 id="inspector-title">
            {sourceAgent?.name ?? connection.source} → {targetAgent?.name ?? connection.target}
          </h2>
        </div>
        <button className="button" type="button" onClick={onClose}>
          Close edge
        </button>
      </div>
      <p className="fine-print">
        Configured directed edge · {count} message{count === 1 ? '' : 's'}
        {count > 0 ? ' · active' : ''}
      </p>
      {messages.length > 0 ? (
        <ol className="agent-message-list">
          {messages.map((message) => (
            <li key={message.id}>
              <div className="task-board__title">
                <strong>#{message.id}</strong>
                <time dateTime={message.createdAt}>
                  {new Date(message.createdAt).toLocaleTimeString()}
                </time>
              </div>
              <p className="agent-message-list__content">{message.content}</p>
              <p className="fine-print">
                {message.deliveredAt
                  ? `Delivered ${new Date(message.deliveredAt).toLocaleString()}`
                  : 'Not delivered yet'}
              </p>
            </li>
          ))}
        </ol>
      ) : (
        <p className="empty-state">No messages sent along this edge yet.</p>
      )}
    </>
  );
}
