import { expect, test, type Page } from '@playwright/test';

test.describe.configure({ mode: 'serial' });

function uniqueName(prefix: string): string {
  return `${prefix} ${Date.now()} ${Math.random().toString(36).slice(2, 6)}`;
}

async function createProject(
  page: Page,
  options: {
    name: string;
    access?: 'read' | 'write';
    repoUrl?: string;
  },
): Promise<void> {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Start from a PRD' })).toBeVisible();

  const form = page.locator('.project-form');
  await form.getByLabel('Project name').fill(options.name);
  await form
    .getByLabel(/Repository URL/)
    .fill(options.repoUrl ?? 'https://github.com/example/e2e-repo.git');
  await form.getByLabel('Base branch').fill('main');
  if (options.access) {
    await form.getByLabel(/Repository access/).selectOption(options.access);
  }
  await form.getByLabel('PRD Markdown').fill('# PRD\n\nBuild a deterministic E2E feature.');
  await page.getByRole('button', { name: 'Save project' }).click();

  const heading = page.getByRole('heading', { name: options.name, exact: true });
  await heading.scrollIntoViewIfNeeded();
  await expect(heading).toBeVisible();
}

test('project intake validates required fields', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Start from a PRD' })).toBeVisible();

  await page.getByRole('button', { name: 'Save project' }).click();
  await expect(page.getByRole('alert')).toContainText('Give the project a name.');

  const form = page.locator('.project-form');
  await form.getByLabel('Project name').fill('Invalid repository test');
  await form.getByLabel(/Repository URL/).fill('https://gitlab.com/example/repo.git');
  await form.getByLabel('PRD Markdown').fill('# PRD\n\nInvalid repository URL.');
  await page.getByRole('button', { name: 'Save project' }).click();
  await expect(page.getByRole('alert')).toContainText('Use an HTTPS or SSH GitHub remote URL');
});

test('editing a write project to read-only unlocks run creation', async ({ page }) => {
  const name = uniqueName('E2E repository settings');
  await createProject(page, { name, access: 'write' });

  await expect(page.locator('.credential-heading-actions .count')).toHaveText('write access');
  const createRun = page.getByRole('button', { name: 'Create run' });
  await expect(createRun).toBeDisabled();
  await expect(
    page.getByText(/Generate and verify a deploy key before creating this run/),
  ).toBeVisible();

  await page.getByRole('button', { name: 'Edit repository' }).click();
  await page
    .locator('.credential-form')
    .getByLabel(/Repository access/)
    .selectOption('read');
  await page.getByRole('button', { name: 'Save repository settings' }).click();

  await expect(page.locator('.notice--success')).toContainText('Repository settings updated');
  await expect(page.locator('.credential-heading-actions .count')).toHaveText('read access');
  await expect(createRun).toBeEnabled();
});

test('read-only verification reports missing VM configuration', async ({ page }) => {
  const name = uniqueName('E2E public verification');
  await createProject(page, { name, access: 'read' });

  await page.getByRole('button', { name: 'Verify access' }).click();
  await expect(page.locator('.notice--error')).toContainText('Tart VM access is not configured');
});

test('PAT setup reports missing VM configuration and retains the token for retry', async ({
  page,
}) => {
  const name = uniqueName('E2E PAT setup');
  await createProject(page, { name, access: 'write' });

  await expect(page.getByText('GitHub PAT automation')).toBeVisible();
  const patInput = page.getByLabel('GitHub fine-grained PAT');
  const token = 'github_pat_e2e_test_token_123456';
  await patInput.fill(token);
  await page.getByRole('button', { name: 'Save GitHub token' }).click();

  await expect(page.locator('.notice--error')).toContainText('Tart VM access is not configured');
  await expect(page.locator('.pat-credential .form-message--error')).toContainText('was not saved');
  await expect(patInput).toHaveValue(token);
});

test('environment panel manages non-secret variables without a configured VM', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'VM and environment' })).toBeVisible();
  await expect(page.getByText(/Tart VM is not configured/)).toBeVisible();

  await page.getByLabel('Environment variable name').fill('E2E_API_BASE_URL');
  await page.getByLabel('Environment variable value').fill('https://e2e.example.test');
  await page.getByRole('button', { name: 'Save variable' }).click();

  await expect(page.locator('.notice--success')).toContainText(
    'Environment variable E2E_API_BASE_URL saved',
  );
  await expect(page.getByText('https://e2e.example.test')).toBeVisible();

  await page.getByRole('button', { name: 'Remove variable E2E_API_BASE_URL' }).click();
  await expect(page.locator('.notice--success')).toContainText(
    'Environment variable E2E_API_BASE_URL removed',
  );
  await expect(page.getByText('https://e2e.example.test')).toHaveCount(0);
});

test('task board and observability history refresh from live SSE events', async ({ page }) => {
  const name = uniqueName('E2E observability');
  await createProject(page, { name });

  const runResponsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      /\/api\/projects\/[^/]+\/runs$/.test(response.url()),
  );
  await page.getByRole('button', { name: 'Create run' }).click();
  const created = (await (await runResponsePromise).json()) as {
    run: { id: string };
    roster: { id: string; role: string }[];
  };
  const runId = created.run.id;
  const plannerId =
    created.roster.find((agent) => agent.role === 'planner')?.id ?? created.roster[0]?.id ?? null;
  let historyCalls = 0;
  let exposeArtifact = false;

  await page.route(`**/api/runs/${runId}/history`, async (route) => {
    historyCalls += 1;
    return route.fulfill({
      json: {
        runId,
        inferenceRequests: [],
        messages: [],
        toolCalls: [],
        terminalCommands: [],
        checkpoints: [],
        artifacts: exposeArtifact
          ? [
              {
                id: 1,
                runId,
                agentId: plannerId,
                taskId: null,
                attemptId: null,
                kind: 'completion',
                name: 'live-artifact.json',
                mediaType: 'application/json',
                path: null,
                content: '{"ok":true}',
                metadata: {},
                createdAt: '2026-12-21T00:00:00.000Z',
              },
            ]
          : [],
        compactions: [],
        workingNotes: [],
        usage: [],
      },
    });
  });

  await page.reload();
  await page.locator('.project-list__item').filter({ hasText: name }).click();

  await expect(page.getByRole('heading', { name: 'Task board' })).toBeVisible();
  await expect(page.getByText('No artifacts recorded.')).toBeVisible();
  const historyCallsBefore = historyCalls;
  exposeArtifact = true;

  await page.getByRole('button', { name: 'Start planning' }).click();
  await expect(page.locator('.run-header h2')).toHaveText('Planning');
  await expect(page.getByText('live-artifact.json')).toBeVisible();
  expect(historyCalls).toBeGreaterThan(historyCallsBefore);

  await page.getByRole('button', { name: 'Stop run' }).click();
  await expect(page.locator('.run-header h2')).toHaveText('Stopped');
});

test('configures communication topology and inspects a graph edge', async ({ page }) => {
  const name = uniqueName('E2E topology');
  await createProject(page, { name });

  await page.getByLabel('From agent').selectOption('planner:1');
  await page.getByLabel('To agent').selectOption('worker:1');
  await page.getByRole('button', { name: 'Add connection' }).click();
  await expect(page.locator('.topology-editor')).toContainText(
    'Planner (planner) → Worker 1 (worker)',
  );

  await page.getByRole('button', { name: 'Create run' }).click();
  await expect(page.locator('.run-header h2')).toHaveText('Draft');

  const edge = page.getByRole('button', {
    name: /Communication edge from Planner to Worker 1, configured, 0 messages/,
  });
  await expect(edge).toBeVisible();
  await edge.click();
  await expect(page.getByText('Selected edge')).toBeVisible();
  await expect(page.getByText('No messages sent along this edge yet.')).toBeVisible();
  await page.getByRole('button', { name: 'Close edge' }).click();
  await expect(page.getByText('Selected agent', { exact: true })).toBeVisible();

  await page.getByLabel('From agent').selectOption('worker:1');
  await page.getByLabel('To agent').selectOption('planner:1');
  await page.getByRole('button', { name: 'Add connection' }).click();
  await page.getByRole('button', { name: 'Save configuration' }).click();
  await expect(page.locator('.notice--success')).toContainText('Configuration saved');
  await expect(
    page.getByRole('button', {
      name: /Communication edge from Worker 1 to Planner, configured, 0 messages/,
    }),
  ).toBeVisible();
});

test('manual plan import, approval, and stop flow', async ({ page }) => {
  const name = uniqueName('E2E plan import');
  await createProject(page, { name });

  await page.getByRole('button', { name: 'Create run' }).click();
  await expect(page.locator('.run-header h2')).toHaveText('Draft');
  await page.getByRole('button', { name: 'Start planning' }).click();
  await expect(page.locator('.run-header h2')).toHaveText('Planning');

  await page.locator('.plan-import summary').click();
  await page.getByLabel('Plan JSON').fill(
    JSON.stringify({
      summary: 'Manual plan from the development bridge.',
      designMarkdown: '# Design\n\nImported without inference.',
      integrationPolicy: 'review',
      requirements: [
        {
          id: 'R-1',
          title: 'Imported requirement',
          source: 'E2E',
          disposition: 'planned',
        },
      ],
      tasks: [
        {
          id: 'T-1',
          title: 'Implement imported work',
          description: 'Implement the imported requirement.',
          role: 'worker',
          requirementIds: ['R-1'],
          dependsOn: [],
          acceptanceCriteria: ['The imported requirement is implemented'],
          fileScopes: ['src'],
        },
        {
          id: 'T-2',
          title: 'Review imported work',
          description: 'Review the imported implementation.',
          role: 'reviewer',
          requirementIds: ['R-1'],
          dependsOn: ['T-1'],
          acceptanceCriteria: ['Review evidence is recorded'],
          fileScopes: [],
        },
      ],
    }),
  );
  await page.getByRole('button', { name: 'Submit plan' }).click();

  await expect(page.locator('#plan-review-title')).toBeVisible();
  await expect(page.locator('.plan-review__summary')).toHaveText(
    'Manual plan from the development bridge.',
  );
  await expect(page.getByText(/Integration policy: Review branch/)).toBeVisible();

  await page.getByRole('button', { name: 'Approve design' }).click();
  await expect(page.locator('.run-header h2')).toHaveText('Approved');

  await page.getByRole('button', { name: 'Start execution' }).click();
  await expect(page.locator('.run-header h2')).toHaveText('Executing');

  await page.getByRole('button', { name: 'Stop run' }).click();
  await expect(page.locator('.run-header h2')).toHaveText('Stopped');
});

test('blocking questions must be answered before plan approval', async ({ page }) => {
  const name = uniqueName('E2E blocking questions');
  await createProject(page, { name });

  await page.getByRole('button', { name: 'Create run' }).click();
  await page.getByRole('button', { name: 'Start planning' }).click();
  await expect(page.locator('.run-header h2')).toHaveText('Planning');

  await page.locator('.plan-import summary').click();
  await page.getByLabel('Plan JSON').fill(
    JSON.stringify({
      summary: 'Plan with a blocking question.',
      designMarkdown: '# Design\n\nAsk about persistence before approval.',
      integrationPolicy: 'auto-merge',
      assumptions: ['Use SQLite locally.'],
      blockingQuestions: [
        {
          id: 'Q-1',
          question: 'Which persistence engine should be used?',
          reason: 'The choice changes the architecture.',
          options: ['SQLite', 'Postgres'],
        },
      ],
      requirements: [{ id: 'R-1', title: 'Persist data', source: 'E2E', disposition: 'planned' }],
      tasks: [
        {
          id: 'T-1',
          title: 'Implement persistence',
          description: 'Persist data.',
          role: 'worker',
          requirementIds: ['R-1'],
          dependsOn: [],
          acceptanceCriteria: ['Data is persisted'],
          fileScopes: ['src'],
        },
        {
          id: 'T-2',
          title: 'Review persistence',
          description: 'Review persistence.',
          role: 'reviewer',
          requirementIds: ['R-1'],
          dependsOn: ['T-1'],
          acceptanceCriteria: ['Review evidence is recorded'],
          fileScopes: [],
        },
      ],
    }),
  );
  await page.getByRole('button', { name: 'Submit plan' }).click();

  await expect(page.locator('.run-header h2')).toHaveText('Awaiting answers');
  await expect(page.locator('#blocking-questions-title')).toBeVisible();
  await expect(page.getByRole('region', { name: 'Plan blocking questions' })).toContainText(
    'Which persistence engine should be used?',
  );
  await expect(page.getByRole('button', { name: 'Approve design' })).toHaveCount(0);

  await page.getByLabel('Answer Q-1').fill('SQLite');
  await page.getByRole('button', { name: 'Save answer Q-1' }).click();

  await expect(page.locator('.run-header h2')).toHaveText('Plan review');
  await page.getByRole('button', { name: 'Approve design' }).click();
  await expect(page.locator('.run-header h2')).toHaveText('Approved');

  await page.getByRole('button', { name: 'Stop run' }).click();
  await expect(page.locator('.run-header h2')).toHaveText('Stopped');
});

test('planner chat, plan drafting, and approval flow', async ({ page }) => {
  const name = uniqueName('E2E planner flow');
  await createProject(page, { name });

  await page.getByRole('button', { name: 'Create run' }).click();
  await expect(page.locator('.run-header h2')).toHaveText('Draft');

  await page.getByRole('button', { name: 'Start planning' }).click();
  await expect(page.locator('.run-header h2')).toHaveText('Planning');

  await page.getByLabel('Message the planner').fill('What should we build first?');
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(
    page.locator('.planner-chat__content').filter({ hasText: 'I reviewed the repository context' }),
  ).toBeVisible();

  await page.getByRole('button', { name: 'Draft plan' }).click();
  await expect(page.locator('#plan-review-title')).toBeVisible();
  await expect(page.locator('.plan-review__summary')).toHaveText(
    'Implement the requested project from the PRD.',
  );
  await expect(page.getByText(/Integration policy: Auto-merge/)).toBeVisible();

  await page.getByRole('button', { name: 'Approve design' }).click();
  await expect(page.locator('.run-header h2')).toHaveText('Approved');
});

test('post-exhaustion no-auto-merge decision is an explicit UI choice', async ({ page }) => {
  type ApiEvent = {
    seq: number;
    runId: string;
    type: string;
    agentId: string | null;
    taskId: string | null;
    payload: unknown;
    createdAt: string;
  };
  type RunDetailLike = {
    run: {
      id: string;
      planVersion: number;
      status: string;
      error: string | null;
      remediationDecision: unknown;
      [key: string]: unknown;
    };
    events: ApiEvent[];
    [key: string]: unknown;
  };

  const name = uniqueName('E2E remediation decision');
  await createProject(page, { name });

  const runResponsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      /\/api\/projects\/[^/]+\/runs$/.test(response.url()),
  );
  await page.getByRole('button', { name: 'Create run' }).click();
  const created = (await (await runResponsePromise).json()) as { run: { id: string } };
  const runId = created.run.id;

  const realDetail = (await page.evaluate(async (id: string) => {
    const response = await fetch(`/api/runs/${id}`);
    return response.json();
  }, runId)) as RunDetailLike;

  const exhaustedAt = '2026-12-21T00:00:00.000Z';
  const nextSeq = Math.max(...realDetail.events.map((event) => event.seq), 0) + 1;
  const exhaustionPayload = {
    planVersion: realDetail.run.planVersion,
    reason: 'Review remediation reached its 4-round limit',
    issues: ['Reviewer task T-2 returned verdict fail'],
    requiredChanges: ['Fix the failing acceptance test'],
    failedReviews: [],
    remediationRounds: 4,
    maxRemediationRounds: 4,
    humanConsultationRequired: true,
    autoMergeAllowed: false,
  };
  const exhaustedDetail: RunDetailLike = {
    ...realDetail,
    run: {
      ...realDetail.run,
      status: 'waiting_for_user',
      error: 'Human consultation required: Review remediation reached its 4-round limit',
    },
    events: [
      ...realDetail.events,
      {
        seq: nextSeq,
        runId,
        type: 'run.remediation.exhausted',
        agentId: null,
        taskId: null,
        payload: exhaustionPayload,
        createdAt: exhaustedAt,
      },
    ],
    remediationExhaustion: {
      planVersion: realDetail.run.planVersion,
      remediationRounds: 4,
      maxRemediationRounds: 4,
      requiredChanges: ['Fix the failing acceptance test'],
      issues: ['Reviewer task T-2 returned verdict fail'],
    },
    effectiveIntegrationPolicy: 'auto-merge',
  };

  let decisionPayload: { reason?: string } | null = null;
  let decidedDetail: RunDetailLike | null = null;

  await page.route(`**/api/runs/${runId}`, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    return route.fulfill({ json: decidedDetail ?? exhaustedDetail });
  });
  await page.route(`**/api/runs/${runId}/remediation/proceed-without-auto-merge`, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    decisionPayload = route.request().postDataJSON() as { reason?: string };
    const reason = decisionPayload.reason ?? null;
    const decidedAt = '2026-12-21T00:05:00.000Z';
    decidedDetail = {
      ...exhaustedDetail,
      run: {
        ...exhaustedDetail.run,
        status: 'approved',
        error: null,
        remediationDecision: {
          kind: 'proceed_without_auto_merge',
          decidedBy: 'human',
          reason,
          decidedAt,
        },
      },
      events: [
        ...exhaustedDetail.events,
        {
          seq: nextSeq + 1,
          runId,
          type: 'run.remediation.proceeded_without_auto_merge',
          agentId: null,
          taskId: null,
          payload: {
            planVersion: realDetail.run.planVersion,
            previousStatus: 'waiting_for_user',
            nextStatus: 'approved',
            decision: 'proceed_without_auto_merge',
            decidedBy: 'human',
            reason,
            autoMergeAllowed: false,
            integrationPolicy: 'review',
            humanConsultationRequired: false,
          },
          createdAt: decidedAt,
        },
      ],
      effectiveIntegrationPolicy: 'review',
    };
    return route.fulfill({ json: decidedDetail });
  });

  await page.reload();
  await page.locator('.project-list__item').filter({ hasText: name }).click();

  await expect(page.locator('.run-header h2')).toHaveText('Waiting for you');
  await expect(page.locator('#remediation-decision-title')).toBeVisible();
  await expect(page.locator('.remediation-decision')).toContainText('auto-merge disabled');
  await expect(page.locator('.remediation-decision')).toContainText(
    'Fix the failing acceptance test',
  );

  await page.getByLabel('Decision reason (optional)').fill('Review the branch manually');
  await page.getByRole('button', { name: 'Proceed without auto-merge' }).click();

  await expect(page.locator('.notice--success')).toContainText('Start execution when ready');
  await expect(page.locator('.run-header h2')).toHaveText('Approved');
  await expect(page.getByRole('button', { name: 'Start execution' })).toBeVisible();
  await expect(page.getByText(/Proceeding without auto-merge/)).toContainText(
    'Review the branch manually',
  );
  await expect(page.getByRole('button', { name: 'Proceed without auto-merge' })).toHaveCount(0);
  expect(decisionPayload).toEqual({ reason: 'Review the branch manually' });
});
