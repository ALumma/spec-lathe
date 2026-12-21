import type { IntegrationPolicy } from './plan';

export const REMEDIATION_DECISION_KINDS = ['proceed_without_auto_merge'] as const;

export type RemediationDecisionKind = (typeof REMEDIATION_DECISION_KINDS)[number];

export interface RemediationDecision {
  kind: RemediationDecisionKind;
  decidedBy: 'human';
  reason: string | null;
  decidedAt: string;
}

export function hasProceededWithoutAutoMerge(decision: RemediationDecision | null): boolean {
  return decision?.kind === 'proceed_without_auto_merge';
}

/**
 * A post-exhaustion human decision to proceed always forces the review
 * integration policy. It must never enable automatic merging of a run whose
 * failed reviews were not signed off.
 */
export function effectiveIntegrationPolicy(
  policy: IntegrationPolicy,
  decision: RemediationDecision | null,
): IntegrationPolicy {
  return hasProceededWithoutAutoMerge(decision) ? 'review' : policy;
}

export function isAutoMergeAllowed(
  policy: IntegrationPolicy,
  decision: RemediationDecision | null,
): boolean {
  return effectiveIntegrationPolicy(policy, decision) === 'auto-merge';
}
