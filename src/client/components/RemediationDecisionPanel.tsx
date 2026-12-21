import { useState } from 'react';
import type { RemediationDecision } from '../../shared/remediation';
import type { RemediationExhaustion } from '../../shared/types';

interface RemediationDecisionPanelProps {
  exhaustion: RemediationExhaustion;
  decision: RemediationDecision | null;
  canDecide: boolean;
  busy: boolean;
  onProceed: (reason: string) => Promise<void>;
}

export function RemediationDecisionPanel({
  exhaustion,
  decision,
  canDecide,
  busy,
  onProceed,
}: RemediationDecisionPanelProps) {
  const [reason, setReason] = useState('');

  return (
    <section className="panel remediation-decision" aria-labelledby="remediation-decision-title">
      <div className="section-heading">
        <div>
          <p className="eyebrow">Human consultation</p>
          <h2 id="remediation-decision-title">Review remediation exhausted</h2>
        </div>
        <span className="count">auto-merge disabled</span>
      </div>

      {decision ? (
        <p className="notice notice--info">
          Proceeding without auto-merge
          {decision.reason ? `: ${decision.reason}` : '.'} Failed reviews remain on record; this run
          requires human review and cannot merge automatically. Resume or start execution when ready
          to continue without auto-merge.
        </p>
      ) : (
        <>
          <p className="planner-chat__hint">
            Reviewer remediation reached its {exhaustion.maxRemediationRounds}-round limit. The
            planner stopped for human consultation. You can keep the run on hold to investigate, or
            explicitly proceed without auto-merge. Auto-merge stays disabled and the failed reviews
            remain on record.
          </p>
          {exhaustion.requiredChanges.length > 0 ? (
            <div>
              <strong>Outstanding reviewer-required changes</strong>
              <ul className="task-list">
                {exhaustion.requiredChanges.map((change, index) => (
                  <li key={`${index}-${change}`}>{change}</li>
                ))}
              </ul>
            </div>
          ) : null}
          {canDecide ? (
            <form
              className="approval-gate remediation-decision__form"
              onSubmit={(event) => {
                event.preventDefault();
                void onProceed(reason.trim());
              }}
            >
              <div>
                <strong>Continue without auto-merge</strong>
                <p className="muted">
                  Record an explicit human decision to proceed with the failed reviews still
                  outstanding. Automatic merging will not be allowed.
                </p>
                <label className="field">
                  <span className="field__label">Decision reason (optional)</span>
                  <input
                    type="text"
                    value={reason}
                    onChange={(event) => setReason(event.target.value)}
                    disabled={busy}
                    placeholder="Why is it safe to continue without auto-merge?"
                  />
                </label>
              </div>
              <button className="button button--danger" type="submit" disabled={busy}>
                {busy ? 'Recording…' : 'Proceed without auto-merge'}
              </button>
            </form>
          ) : null}
        </>
      )}
    </section>
  );
}
