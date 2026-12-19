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
  await expect(page.getByText(/I reviewed the repository context/)).toBeVisible();

  await page.getByRole('button', { name: 'Draft plan' }).click();
  await expect(page.locator('#plan-review-title')).toBeVisible();
  await expect(page.locator('.plan-review__summary')).toHaveText(
    'Implement the requested project from the PRD.',
  );
  await expect(page.getByText(/Integration policy: Auto-merge/)).toBeVisible();

  await page.getByRole('button', { name: 'Approve design' }).click();
  await expect(page.locator('.run-header h2')).toHaveText('Approved');
});
