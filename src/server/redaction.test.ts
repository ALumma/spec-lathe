import { afterEach, describe, expect, it } from 'vitest';
import {
  clearRegisteredSecrets,
  redactRunConfigurationValue,
  redactText,
  redactValue,
  registerSecretValue,
} from './redaction';

afterEach(() => {
  clearRegisteredSecrets();
  delete process.env.TEST_REDACTION_API_KEY;
});

describe('secret redaction', () => {
  it('redacts common token formats, private keys, and URL credentials', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlMTIzNDU2';
    // Build the fixture at runtime so secret scanners do not treat the test
    // string literal as a real Slack token.
    const slackToken = ['xox' + 'b', '1234567890', 'abcdefghijklmnop'].join('-');
    const input = [
      'github_pat_11ABCDEFG_secret_value',
      'ghp_1234567890abcdef',
      'glpat-1234567890abcdef',
      'npm_1234567890abcdefghijklmnop',
      'AKIAIOSFODNN7EXAMPLE',
      `AIza${'A'.repeat(35)}`,
      slackToken,
      'sk_live_1234567890abcdef',
      jwt,
      'https://alice:s3cr3t@example.com/repo.git',
      '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg\n-----END PRIVATE KEY-----',
    ].join('\n');

    const output = redactText(input);

    expect(output).not.toContain('github_pat_11ABCDEFG_secret_value');
    expect(output).not.toContain('ghp_1234567890abcdef');
    expect(output).not.toContain('glpat-1234567890abcdef');
    expect(output).not.toContain('npm_1234567890abcdefghijklmnop');
    expect(output).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(output).not.toContain(`AIza${'A'.repeat(35)}`);
    expect(output).not.toContain(slackToken);
    expect(output).not.toContain('sk_live_1234567890abcdef');
    expect(output).not.toContain(jwt);
    expect(output).not.toContain('alice:s3cr3t');
    expect(output).toContain('https://[redacted]@example.com/repo.git');
    expect(output).toContain('[redacted private key]');
  });

  it('redacts authorization headers, cookies, and sensitive assignments', () => {
    const input = [
      'Authorization: Bearer abcdefghijklmnop',
      '{"Authorization":"Basic dXNlcjpwYXNz"}',
      "headers: { 'x-api-key': 'super-secret-key' }",
      'export API_KEY=plain-secret-value',
      'password = "hunter 2"',
      'client_secret: shh',
      'set-cookie: session=abc123; Path=/',
    ].join('\n');

    const output = redactText(input);

    expect(output).not.toContain('abcdefghijklmnop');
    expect(output).not.toContain('dXNlcjpwYXNz');
    expect(output).not.toContain('super-secret-key');
    expect(output).not.toContain('plain-secret-value');
    expect(output).not.toContain('hunter 2');
    expect(output).not.toContain('client_secret: shh');
    expect(output).not.toContain('session=abc123');
    expect(output).toContain('[redacted]');
  });

  it('redacts sensitive object keys recursively without redacting metadata keys', () => {
    const input = {
      user: 'alice',
      password: 'hunter2',
      credentialRef: 'credential-1',
      tokenCount: 5,
      nested: {
        accessToken: 'access-value',
        clientSecret: 'client-value',
        cookie: 'session=abc',
        tokenCount: 7,
      },
      items: [{ private_key: 'key-value', ok: true }],
    };

    expect(redactValue(input)).toEqual({
      user: 'alice',
      password: '[redacted]',
      credentialRef: 'credential-1',
      tokenCount: 5,
      nested: {
        accessToken: '[redacted]',
        clientSecret: '[redacted]',
        cookie: '[redacted]',
        tokenCount: 7,
      },
      items: [{ private_key: '[redacted]', ok: true }],
    });
  });

  it('redacts registered runtime secrets exact-match style', () => {
    registerSecretValue('opaque-secret-value');
    registerSecretValue('opaque-secret');

    expect(redactText('token is opaque-secret-value here')).toBe('token is [redacted] here');
    expect(redactValue({ note: 'opaque-secret-value' })).toEqual({ note: '[redacted]' });
  });

  it('redacts sensitive environment values', () => {
    process.env.TEST_REDACTION_API_KEY = 'runtime-env-secret-123';

    expect(redactText('value runtime-env-secret-123')).toBe('value [redacted]');
  });

  it('preserves identifier map keys and environment values in run configuration snapshots', () => {
    const templateHash = 'a'.repeat(64);
    const input = {
      agentCounts: { token: 1, secret: 2, password: 3, 'api-key': 4, 'client-secret': 5 },
      templateHashes: { token: templateHash, secret: 'b'.repeat(64) },
      templates: {
        token: { key: 'token', systemPrompt: 'Use github_pat_snapshot_secret_123' },
        password: { key: 'password', systemPrompt: 'Prompt.' },
      },
      environment: {
        variables: [
          {
            name: 'API_BASE_URL',
            value: 'https://example.test/path',
            valueHash: 'hash',
          },
        ],
        secrets: [],
      },
      communicationTopology: [{ source: 'token:1', target: 'worker:1' }],
    };

    const output = redactRunConfigurationValue(input);

    expect(output.agentCounts).toEqual({
      token: 1,
      secret: 2,
      password: 3,
      'api-key': 4,
      'client-secret': 5,
    });
    expect(output.templateHashes).toEqual({
      token: templateHash,
      secret: 'b'.repeat(64),
    });
    expect(output.templates.token).toMatchObject({ key: 'token' });
    expect(output.templates.token?.systemPrompt).toContain('[redacted]');
    expect(output.templates.password).toMatchObject({ key: 'password' });
    expect(output.environment.variables[0]?.value).toBe('https://example.test/path');
    expect(output.communicationTopology).toEqual([{ source: 'token:1', target: 'worker:1' }]);
  });

  it('preserves identifier maps when redacting event payloads', () => {
    const output = redactValue({
      agentCounts: { token: 1 },
      templateHashes: { secret: 'hash-value' },
      templates: { password: { key: 'password' } },
      communicationTopology: [{ source: 'token:1', target: 'secret:2' }],
      password: 'hunter2',
    });

    expect(output.agentCounts).toEqual({ token: 1 });
    expect(output.templateHashes).toEqual({ secret: 'hash-value' });
    expect(output.templates).toEqual({ password: { key: 'password' } });
    expect(output.communicationTopology).toEqual([{ source: 'token:1', target: 'secret:2' }]);
    expect(output.password).toBe('[redacted]');
  });
});
