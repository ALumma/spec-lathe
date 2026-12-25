import { createHash } from 'node:crypto';
import type {
  PullRequestCheck,
  PullRequestComment,
  PullRequestFeedback,
  PullRequestReview,
  RunTask,
} from '../../shared/types';
import type { Store, SyntheticTaskInput } from '../persistence/store';

export const MAX_PR_FEEDBACK_REMEDIATION_ROUNDS = 4;

const PASS_CHECK_CONCLUSIONS = new Set(['success', 'neutral', 'skipped']);
const CHANGES_REQUESTED_STATES = new Set(['CHANGES_REQUESTED', 'REQUEST_CHANGES']);
const MAX_FEEDBACK_DETAIL_CHARS = 4_000;

export type PrFeedbackIssueKind = 'failing_check' | 'change_requested_review' | 'comment';

export interface PrFeedbackIssue {
  key: string;
  kind: PrFeedbackIssueKind;
  source: string;
  summary: string;
  detail: string | null;
  state?: string | null;
  conclusion?: string | null;
}

export interface PrFeedbackAnalysis {
  actionable: boolean;
  issues: PrFeedbackIssue[];
}

export interface PrFeedbackRemediationState {
  processedKeys: Set<string>;
  rounds: number;
}

function truncate(value: string, limit: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= limit) return trimmed;
  return `${trimmed.slice(0, limit)}… [truncated ${trimmed.length - limit} characters]`;
}

function stableKey(kind: string, parts: unknown[]): string {
  const hash = createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 20);
  return `${kind}:${hash}`;
}

function hasIdentifier(value: unknown): value is string | number {
  return (
    (typeof value === 'number' && Number.isFinite(value)) ||
    (typeof value === 'string' && value.trim().length > 0)
  );
}

function failingCheck(check: PullRequestCheck, headCommit: string | null): PrFeedbackIssue | null {
  const conclusion = check.conclusion?.trim().toLowerCase() ?? '';
  if (!conclusion || PASS_CHECK_CONCLUSIONS.has(conclusion)) return null;
  const source = check.name || 'check';
  const key = hasIdentifier(check.id)
    ? `failing_check:id:${check.id}`
    : stableKey('failing_check', [headCommit ?? '', source, check.status, conclusion]);
  return {
    key,
    kind: 'failing_check',
    source,
    summary: `${source} failed (${conclusion})`,
    detail: `status: ${check.status}; conclusion: ${conclusion}`,
    conclusion,
  };
}

function changeRequestedReview(review: PullRequestReview): PrFeedbackIssue | null {
  const state = review.state?.trim().toUpperCase() ?? '';
  if (!CHANGES_REQUESTED_STATES.has(state)) return null;
  const author = review.author?.trim() || 'reviewer';
  const key = hasIdentifier(review.id)
    ? `change_requested_review:id:${review.id}`
    : stableKey('change_requested_review', [
        author,
        state,
        review.body ?? '',
        review.submittedAt ?? '',
      ]);
  const body = review.body?.trim() ?? '';
  return {
    key,
    kind: 'change_requested_review',
    source: author,
    summary: `Changes requested by ${author}`,
    detail: body || null,
    state,
  };
}

function prComment(comment: PullRequestComment): PrFeedbackIssue | null {
  const body = comment.body?.trim() ?? '';
  if (!body) return null;
  const author = comment.author?.trim() || 'commenter';
  const key = hasIdentifier(comment.id)
    ? `comment:id:${comment.id}`
    : stableKey('comment', [author, body, comment.createdAt ?? '']);
  return {
    key,
    kind: 'comment',
    source: author,
    summary: `Comment from ${author}`,
    detail: body,
  };
}

/**
 * Converts PR checks, reviews, and comments into structured remediation
 * issues. Pending checks and approving reviews are not failures. Unstructured
 * comments are treated as actionable only when the PR has no approving review,
 * unless a failing check or change-requested review already makes the feedback
 * actionable (in which case comments are included as context).
 */
export function analyzePullRequestFeedback(
  feedback: PullRequestFeedback | null,
  headCommit: string | null,
): PrFeedbackAnalysis {
  if (!feedback) return { actionable: false, issues: [] };
  const failedChecks = feedback.checks
    .map((check) => failingCheck(check, headCommit))
    .filter((issue): issue is PrFeedbackIssue => issue !== null);
  const changesRequested = feedback.reviews
    .map(changeRequestedReview)
    .filter((issue): issue is PrFeedbackIssue => issue !== null);
  const comments = feedback.comments
    .map(prComment)
    .filter((issue): issue is PrFeedbackIssue => issue !== null);
  const hasApprovedReview = feedback.reviews.some(
    (review) => review.state?.trim().toUpperCase() === 'APPROVED',
  );
  const commentsActionable = comments.length > 0 && !hasApprovedReview;
  if (failedChecks.length === 0 && changesRequested.length === 0 && !commentsActionable) {
    return { actionable: false, issues: [] };
  }
  return {
    actionable: true,
    issues: [...failedChecks, ...changesRequested, ...comments],
  };
}

export function loadPrFeedbackRemediationState(
  store: Store,
  runId: string,
): PrFeedbackRemediationState {
  const processedKeys = new Set<string>();
  let rounds = 0;
  for (const event of store.listEventsByType(runId, 'run.pr_feedback.remediation_started')) {
    const payload =
      typeof event.payload === 'object' && event.payload !== null
        ? (event.payload as Record<string, unknown>)
        : {};
    if (Array.isArray(payload.issueKeys)) {
      for (const key of payload.issueKeys) {
        if (typeof key === 'string') processedKeys.add(key);
      }
    }
    if (typeof payload.round === 'number' && Number.isFinite(payload.round)) {
      rounds = Math.max(rounds, payload.round);
    }
  }
  return { processedKeys, rounds };
}

export function selectPrFeedbackRemediationRole(store: Store, runId: string): string | null {
  const agents = store
    .listRunAgents(runId)
    .filter(
      (agent) =>
        agent.role !== 'planner' && agent.role !== 'reviewer' && agent.status !== 'retired',
    );
  const writableRoles: string[] = [];
  for (const agent of agents) {
    const config = store.getRunAgentConfig(runId, agent.id);
    const writable = config?.tools.some((tool) => tool.replaceAll('.', '_') === 'repo_write');
    if (writable && !writableRoles.includes(agent.role)) writableRoles.push(agent.role);
  }
  if (writableRoles.length === 0) return null;
  if (writableRoles.includes('worker')) return 'worker';
  const nonTester = writableRoles.find((role) => role !== 'tester');
  return nonTester ?? writableRoles[0] ?? null;
}

function issueLabel(issue: PrFeedbackIssue): string {
  if (issue.kind === 'failing_check') return 'Failing PR check';
  if (issue.kind === 'change_requested_review') return 'Change-requested PR review';
  return 'PR comment';
}

function issueAcceptanceCriterion(issue: PrFeedbackIssue): string {
  if (issue.kind === 'failing_check') {
    return `Resolve failing PR check ${issue.source}${issue.conclusion ? ` (${issue.conclusion})` : ''}`;
  }
  if (issue.kind === 'change_requested_review') {
    const detail = issue.detail ? `: ${truncate(issue.detail, 300)}` : '';
    return `Address changes requested by ${issue.source}${detail}`;
  }
  return `Address PR comment from ${issue.source}: ${truncate(issue.detail ?? issue.summary, 300)}`;
}

function issueTaskLine(issue: PrFeedbackIssue): string {
  const header = `- [${issueLabel(issue)}] ${issue.summary}`;
  if (!issue.detail) return header;
  return `${header}: ${truncate(issue.detail, MAX_FEEDBACK_DETAIL_CHARS)}`;
}

export function buildPrFeedbackRemediationTaskInput(input: {
  runId: string;
  planVersion: number;
  planTaskId: string;
  round: number;
  role: string;
  prNumber: number | null;
  prUrl: string | null;
  headCommit: string | null;
  issues: PrFeedbackIssue[];
}): SyntheticTaskInput {
  const prLabel = input.prNumber ? `Pull request #${input.prNumber}` : 'The pull request';
  const lines = [
    `Address ${prLabel}${input.prUrl ? ` (${input.prUrl})` : ''} feedback for Spec Lathe run ${input.runId}.`,
    `This is PR feedback remediation round ${input.round} of ${MAX_PR_FEEDBACK_REMEDIATION_ROUNDS} at integration head ${input.headCommit ?? 'unknown'}.`,
    '',
    'Structured PR feedback:',
  ];
  const sections: [PrFeedbackIssueKind, string][] = [
    ['failing_check', 'Failing PR checks:'],
    ['change_requested_review', 'Change-requested PR reviews:'],
    ['comment', 'PR comments:'],
  ];
  for (const [kind, heading] of sections) {
    const issues = input.issues.filter((issue) => issue.kind === kind);
    if (issues.length === 0) continue;
    lines.push(heading, ...issues.map(issueTaskLine));
  }
  lines.push(
    '',
    'Inspect the integrated repository changes, implement every required fix in this task worktree, run relevant tests, and commit the result. The orchestrator will update the pull request, re-fetch checks/reviews/comments, and merge only when the approved integration policy and PR feedback allow it.',
  );
  return {
    runId: input.runId,
    planVersion: input.planVersion,
    planTaskId: input.planTaskId,
    taskKind: 'pr_remediation',
    remediationRound: input.round,
    supersedesTaskId: null,
    title: `Address PR feedback round ${input.round}${input.prNumber ? ` (PR #${input.prNumber})` : ''}`,
    description: lines.join('\n'),
    role: input.role,
    dependsOn: [],
    requirementIds: [],
    acceptanceCriteria: input.issues.map(issueAcceptanceCriterion),
    fileScopes: [],
  };
}

export function findExistingPrFeedbackTask(
  tasks: readonly RunTask[],
  planTaskId: string,
): RunTask | null {
  return (
    tasks.find((task) => task.taskKind === 'pr_remediation' && task.planTaskId === planTaskId) ??
    null
  );
}

/**
 * Picks a deterministic PR-feedback remediation task ID for a round without
 * colliding with planner-authored or previously created task IDs. An existing
 * pr_remediation task for the same round is reused for crash idempotency.
 */
export function nextPrFeedbackRemediationPlanTaskId(
  tasks: readonly RunTask[],
  round: number,
): string {
  const existing = tasks.find(
    (task) => task.taskKind === 'pr_remediation' && task.remediationRound === round,
  );
  if (existing) return existing.planTaskId;
  const base = `PR-FEEDBACK-R${round}`;
  const used = new Set(tasks.map((task) => task.planTaskId));
  if (!used.has(base)) return base;
  let suffix = 2;
  while (used.has(`${base}-${suffix}`)) suffix += 1;
  return `${base}-${suffix}`;
}

export function serializePrFeedbackIssue(issue: PrFeedbackIssue): Record<string, unknown> {
  return {
    key: issue.key,
    kind: issue.kind,
    source: issue.source,
    summary: issue.summary,
    detail: issue.detail,
    ...(issue.state !== undefined ? { state: issue.state } : {}),
    ...(issue.conclusion !== undefined ? { conclusion: issue.conclusion } : {}),
  };
}
