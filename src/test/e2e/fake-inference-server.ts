import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

const port = Number(process.env.FAKE_INFERENCE_PORT ?? 4311);
const host = process.env.FAKE_INFERENCE_HOST ?? '127.0.0.1';

const plan = {
  summary: 'Implement the requested project from the PRD.',
  designMarkdown:
    '# Design\n\nUse the existing repository structure and deliver the requested behavior with automated tests.',
  integrationPolicy: 'auto-merge',
  requirements: [
    {
      id: 'R-1',
      title: 'Deliver the requested behavior',
      source: 'PRD',
      disposition: 'planned',
    },
  ],
  tasks: [
    {
      id: 'T-1',
      title: 'Implement the requested behavior',
      description: 'Implement the core behavior described by the PRD.',
      role: 'worker',
      requirementIds: ['R-1'],
      dependsOn: [],
      acceptanceCriteria: ['The requested behavior is implemented and tested'],
      fileScopes: ['src'],
    },
    {
      id: 'T-2',
      title: 'Review the implementation',
      description: 'Review the implementation and its automated tests against the PRD.',
      role: 'reviewer',
      requirementIds: ['R-1'],
      dependsOn: ['T-1'],
      acceptanceCriteria: ['Review evidence is recorded'],
      fileScopes: [],
    },
  ],
};

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
  });
  response.end(payload);
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  if (chunks.length === 0) return null;
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

function chatResponse(content: string) {
  return {
    id: 'fake-chat',
    model: 'fake-model',
    choices: [
      {
        message: { role: 'assistant', content },
        finish_reason: 'stop',
      },
    ],
    usage: {
      prompt_tokens: 10,
      completion_tokens: 10,
      total_tokens: 20,
    },
  };
}

const server = createServer(async (request, response) => {
  try {
    if (request.method === 'GET' && request.url === '/health') {
      sendJson(response, 200, { status: 'ok', model: 'fake-model' });
      return;
    }

    if (request.method === 'GET' && request.url === '/v1/models') {
      sendJson(response, 200, {
        data: [
          {
            id: 'fake-model',
            created: 0,
            capabilities: { structures: false },
          },
        ],
      });
      return;
    }

    if (request.method === 'POST' && request.url === '/v1/chat/completions') {
      const body = (await readBody(request)) as {
        messages?: { role?: string; content?: string }[];
      } | null;
      const messages = body?.messages ?? [];
      const system = messages
        .filter((message) => message.role === 'system')
        .map((message) => message.content ?? '')
        .join('\n');

      if (system.includes('Plan artifact mode')) {
        sendJson(response, 200, chatResponse(JSON.stringify(plan)));
        return;
      }

      sendJson(
        response,
        200,
        chatResponse(
          'I reviewed the repository context. Tell me which behavior you want to prioritize, or draft a plan when ready.',
        ),
      );
      return;
    }

    sendJson(response, 404, { error: { message: 'Not found' } });
  } catch (error) {
    sendJson(response, 500, {
      error: { message: error instanceof Error ? error.message : String(error) },
    });
  }
});

server.listen(port, host, () => {
  console.log(`fake inference listening on http://${host}:${port}`);
});

function shutdown(): void {
  server.close(() => process.exit(0));
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
