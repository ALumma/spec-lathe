import { describe, expect, it } from 'vitest';
import {
  analyzePullRequestFeedback,
  MAX_PR_FEEDBACK_REMEDIATION_ROUNDS,
} from './pr-feedback-remediation';

const HEAD = 'a'.repeat(40);

describe('PR feedback remediation analysis', () => {
  it('treats approved reviews, passing checks, and positive comments as non-actionable', () => {
    const analysis = analyzePullRequestFeedback(
      {
        checks: [{ name: 'ci', status: 'completed', conclusion: 'success' }],
        reviews: [{ author: 'reviewer', state: 'APPROVED', body: 'LGTM' }],
        comments: [{ author: 'reviewer', body: 'Looks good' }],
      },
      HEAD,
    );

    expect(analysis).toEqual({ actionable: false, issues: [] });
  });

  it('ignores pending and neutral checks while detecting failing checks and change requests', () => {
    const analysis = analyzePullRequestFeedback(
      {
        checks: [
          { id: 1, name: 'pending', status: 'in_progress', conclusion: null },
          { id: 2, name: 'skipped', status: 'completed', conclusion: 'skipped' },
          { id: 3, name: 'ci', status: 'completed', conclusion: 'failure' },
        ],
        reviews: [
          {
            id: 10,
            author: 'reviewer',
            state: 'CHANGES_REQUESTED',
            body: 'Fix the failing login test.',
          },
        ],
        comments: [{ id: 20, author: 'reviewer', body: 'Please update the docs too.' }],
      },
      HEAD,
    );

    expect(analysis.actionable).toBe(true);
    expect(analysis.issues.map((issue) => issue.kind)).toEqual([
      'failing_check',
      'change_requested_review',
      'comment',
    ]);
    expect(analysis.issues[0]).toMatchObject({
      key: 'failing_check:id:3',
      source: 'ci',
      conclusion: 'failure',
    });
    expect(analysis.issues[1]).toMatchObject({
      key: 'change_requested_review:id:10',
      source: 'reviewer',
      detail: 'Fix the failing login test.',
    });
    expect(analysis.issues[2]).toMatchObject({
      key: 'comment:id:20',
      source: 'reviewer',
      detail: 'Please update the docs too.',
    });
  });

  it('treats comments as actionable when there is no approving review', () => {
    const analysis = analyzePullRequestFeedback(
      {
        checks: [],
        reviews: [{ author: 'reviewer', state: 'COMMENTED', body: null }],
        comments: [{ author: 'reviewer', body: 'Please rename the endpoint.' }],
      },
      HEAD,
    );

    expect(analysis.actionable).toBe(true);
    expect(analysis.issues).toEqual([
      expect.objectContaining({
        kind: 'comment',
        source: 'reviewer',
        detail: 'Please rename the endpoint.',
      }),
    ]);
  });

  it('uses head-aware keys for checks without API ids', () => {
    const first = analyzePullRequestFeedback(
      {
        checks: [{ name: 'ci', status: 'completed', conclusion: 'failure' }],
        reviews: [],
        comments: [],
      },
      HEAD,
    );
    const second = analyzePullRequestFeedback(
      {
        checks: [{ name: 'ci', status: 'completed', conclusion: 'failure' }],
        reviews: [],
        comments: [],
      },
      'b'.repeat(40),
    );

    expect(first.issues[0]?.key).not.toBe(second.issues[0]?.key);
    expect(MAX_PR_FEEDBACK_REMEDIATION_ROUNDS).toBe(4);
  });
});
