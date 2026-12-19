import { useEffect, useState } from 'react';
import type { Plan } from '../../shared/plan';
import type { QuestionAnswer, QuestionOverride } from '../../shared/types';

interface BlockingQuestionsPanelProps {
  plan: Plan;
  answers: QuestionAnswer[];
  override: QuestionOverride | null;
  unresolvedQuestionIds: string[];
  canAnswer: boolean;
  canOverride: boolean;
  busy: boolean;
  onAnswer: (questionId: string, answer: string) => Promise<void>;
  onOverride: (reason: string) => Promise<void>;
}

export function BlockingQuestionsPanel({
  plan,
  answers,
  override,
  unresolvedQuestionIds,
  canAnswer,
  canOverride,
  busy,
  onAnswer,
  onOverride,
}: BlockingQuestionsPanelProps) {
  const [drafts, setDrafts] = useState<Record<string, string>>(() =>
    Object.fromEntries(answers.map((entry) => [entry.questionId, entry.answer])),
  );
  const [overrideReason, setOverrideReason] = useState('');
  const answersKey = answers
    .map((entry) => `${entry.questionId}:${entry.updatedAt}:${entry.answer}`)
    .join('|');

  useEffect(() => {
    setDrafts((current) => {
      const next = { ...current };
      for (const entry of answers) {
        if (!next[entry.questionId]) next[entry.questionId] = entry.answer;
      }
      return next;
    });
    // Only refresh drafts when the persisted answer content changes, not on
    // every unrelated RunDetail refresh.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [answersKey]);

  if (plan.blockingQuestions.length === 0) return null;

  const answersById = new Map(answers.map((entry) => [entry.questionId, entry.answer]));

  return (
    <section className="panel blocking-questions" aria-labelledby="blocking-questions-title">
      <div className="section-heading">
        <div>
          <p className="eyebrow">Clarification gate</p>
          <h2 id="blocking-questions-title">Blocking questions</h2>
        </div>
        <span className="count">
          {override
            ? `overridden · ${plan.blockingQuestions.length} total`
            : `${unresolvedQuestionIds.length} unresolved · ${plan.blockingQuestions.length} total`}
        </span>
      </div>

      <p className="planner-chat__hint">
        Answer each blocking question, or explicitly override them to move the plan to review. Plan
        approval and execution stay blocked while questions remain unresolved and unoverridden.
      </p>

      {override ? (
        <p className="notice notice--info">
          Blocking questions were explicitly overridden
          {override.reason ? `: ${override.reason}` : '.'}
        </p>
      ) : null}

      <ol className="blocking-questions__list">
        {plan.blockingQuestions.map((question) => {
          const answer = answersById.get(question.id);
          const status = answer ? 'answered' : override ? 'overridden' : 'unresolved';
          return (
            <li key={question.id} className="blocking-questions__item">
              <div className="task-list__heading">
                <strong>
                  {question.id} · {question.question}
                </strong>
                <span
                  className={`tag ${status === 'unresolved' || status === 'overridden' ? 'tag--deferred' : ''}`}
                >
                  {status}
                </span>
              </div>
              {question.reason ? <p className="table-subtitle">{question.reason}</p> : null}
              {question.options.length > 0 ? (
                <p className="task-list__meta">Options: {question.options.join(' · ')}</p>
              ) : null}
              {answer ? <p className="blocking-questions__answer">Answer: {answer}</p> : null}
              {canAnswer ? (
                <form
                  className="blocking-questions__form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const draft = drafts[question.id]?.trim() ?? '';
                    if (!draft) return;
                    void onAnswer(question.id, draft);
                  }}
                >
                  <label className="field">
                    <span className="field__label">Answer {question.id}</span>
                    <textarea
                      rows={2}
                      value={drafts[question.id] ?? ''}
                      onChange={(event) =>
                        setDrafts((current) => ({
                          ...current,
                          [question.id]: event.target.value,
                        }))
                      }
                      disabled={busy}
                      placeholder="Your answer to this blocking question"
                    />
                  </label>
                  <button
                    className="button"
                    type="submit"
                    disabled={busy || !(drafts[question.id]?.trim() ?? '')}
                  >
                    {busy ? 'Saving…' : `Save answer ${question.id}`}
                  </button>
                </form>
              ) : null}
            </li>
          );
        })}
      </ol>

      {canOverride && unresolvedQuestionIds.length > 0 ? (
        <div className="approval-gate blocking-questions__override">
          <div>
            <strong>Explicit override</strong>
            <p className="muted">
              Override unresolved questions to move this plan to review. The override and its reason
              are recorded in the event log.
            </p>
            <label className="field">
              <span className="field__label">Override reason (optional)</span>
              <input
                type="text"
                value={overrideReason}
                onChange={(event) => setOverrideReason(event.target.value)}
                disabled={busy}
                placeholder="Why is it safe to proceed without these answers?"
              />
            </label>
          </div>
          <button
            className="button button--danger"
            type="button"
            onClick={() => void onOverride(overrideReason)}
            disabled={busy}
          >
            {busy ? 'Overriding…' : 'Override blocking questions'}
          </button>
        </div>
      ) : null}
    </section>
  );
}
