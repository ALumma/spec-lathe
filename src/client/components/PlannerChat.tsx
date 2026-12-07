import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { PlannerMessage } from '../../shared/types';

interface PlannerChatProps {
  messages: PlannerMessage[];
  canChat: boolean;
  canGeneratePlan: boolean;
  hasPlan: boolean;
  busy: string | null;
  disabledReason?: string | null;
  onSend: (message: string) => Promise<void>;
  onGeneratePlan: () => Promise<void>;
}

export function PlannerChat({
  messages,
  canChat,
  canGeneratePlan,
  hasPlan,
  busy,
  disabledReason,
  onSend,
  onGeneratePlan,
}: PlannerChatProps) {
  const [message, setMessage] = useState('');
  const transcriptRef = useRef<HTMLDivElement>(null);
  const chatBusy = busy === 'chat';
  const planBusy = busy === 'generate-plan';
  const locked = busy !== null;

  useEffect(() => {
    const transcript = transcriptRef.current;
    if (transcript) {
      transcript.scrollTop = transcript.scrollHeight;
    }
  }, [messages]);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const content = message.trim();
    if (!content || !canChat || locked) return;
    setMessage('');
    await onSend(content);
  };

  return (
    <section className="panel planner-chat" aria-labelledby="planner-chat-title">
      <div className="section-heading">
        <div>
          <p className="eyebrow">Conversation</p>
          <h2 id="planner-chat-title">Planner chat</h2>
        </div>
        <span className="count">{messages.length} messages</span>
      </div>

      <p className="planner-chat__hint">
        Chat with the planner in natural language. When the design is ready, Draft plan runs a
        separate synthesis step and creates a structured plan for review.
      </p>

      <div className="planner-chat__transcript" ref={transcriptRef} aria-live="polite">
        {messages.length > 0 ? (
          messages.map((entry) => (
            <article
              key={entry.id}
              className={`planner-chat__message planner-chat__message--${entry.role}`}
            >
              <span className="planner-chat__role">
                {entry.role === 'user' ? 'You' : 'Planner'}
              </span>
              <div className="planner-chat__content">{entry.content}</div>
            </article>
          ))
        ) : (
          <p className="empty-state">
            Ask about the PRD, architecture, scope, or acceptance criteria. The planner will not
            create a plan artifact until you select Draft plan.
          </p>
        )}
        {chatBusy ? <p className="planner-chat__thinking">Planner is thinking…</p> : null}
        {planBusy ? <p className="planner-chat__thinking">Drafting plan…</p> : null}
      </div>

      {disabledReason ? <p className="planner-chat__disabled">{disabledReason}</p> : null}

      <form className="planner-chat__composer" onSubmit={handleSubmit}>
        <label className="field">
          <span className="field__label">Message the planner</span>
          <textarea
            name="plannerMessage"
            value={message}
            onChange={(event) => setMessage(event.target.value)}
            rows={3}
            disabled={!canChat || locked}
            placeholder="For example: Should we use SQLite or Postgres for the first version?"
          />
        </label>
        <div className="planner-chat__actions">
          <span className="muted planner-chat__action-note">
            Chat is freeform. The plan schema is only applied during Draft plan.
          </span>
          <div className="planner-chat__buttons">
            <button
              className="button"
              type="submit"
              disabled={!canChat || locked || !message.trim()}
            >
              {chatBusy ? 'Sending…' : 'Send'}
            </button>
            <button
              className="button button--primary"
              type="button"
              onClick={() => void onGeneratePlan()}
              disabled={!canGeneratePlan || locked}
            >
              {planBusy ? 'Drafting…' : hasPlan ? 'Redraft plan' : 'Draft plan'}
            </button>
          </div>
        </div>
      </form>
    </section>
  );
}
