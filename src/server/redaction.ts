const REDACTED = '[redacted]';

const TOKEN_PATTERNS: { pattern: RegExp; replacement: string }[] = [
  {
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: '[redacted private key]',
  },
  { pattern: /github_pat_[A-Za-z0-9_-]+/g, replacement: REDACTED },
  { pattern: /\bgh[pousr]_[A-Za-z0-9_]{12,}\b/g, replacement: REDACTED },
  {
    pattern: /(\bauthorization\s*[:=]\s*["']?bearer\s+)[^\s"',;]+/gi,
    replacement: `$1${REDACTED}`,
  },
  { pattern: /(\bbearer\s+)[A-Za-z0-9._~+/-]{12,}=*/gi, replacement: `$1${REDACTED}` },
  {
    pattern: /(\b(?:api[_-]?key|access[_-]?token|password|secret)\s*[:=]\s*["']?)[^\s"',;]+/gi,
    replacement: `$1${REDACTED}`,
  },
];

function sensitiveEnvironmentValues(): string[] {
  const values: string[] = [];
  for (const [key, value] of Object.entries(process.env)) {
    if (!value || value.length < 8) continue;
    if (/(?:API_KEY|TOKEN|SECRET|PASSWORD)$/i.test(key)) {
      values.push(value);
    }
  }
  return values;
}

export function redactText(value: string): string {
  let output = value;
  for (const { pattern, replacement } of TOKEN_PATTERNS) {
    output = output.replace(pattern, replacement);
  }
  for (const secret of sensitiveEnvironmentValues()) {
    if (output.includes(secret)) {
      output = output.split(secret).join(REDACTED);
    }
  }
  return output;
}

export function redactValue<T>(value: T): T {
  if (typeof value === 'string') return redactText(value) as T;
  if (Array.isArray(value)) {
    return value.map((entry) => redactValue(entry)) as T;
  }
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      result[key] = redactValue(entry);
    }
    return result as T;
  }
  return value;
}
