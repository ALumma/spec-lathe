import { MIN_ENVIRONMENT_SECRET_LENGTH } from '../shared/environment';
import { isAgentSlotKey } from '../shared/topology';

const REDACTED = '[redacted]';
const MIN_REGISTERED_SECRET_LENGTH = MIN_ENVIRONMENT_SECRET_LENGTH;

const SENSITIVE_KEY_FRAGMENT =
  '(?:[A-Za-z0-9_.-]*(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|password|passwd|passphrase|secret|token))';

const TOKEN_PATTERNS: { pattern: RegExp; replacement: string }[] = [
  {
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: '[redacted private key]',
  },
  {
    pattern: /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi,
    replacement: '$1[redacted]@',
  },
  { pattern: /github_pat_[A-Za-z0-9_-]+/g, replacement: REDACTED },
  { pattern: /\bgh[pousr]_[A-Za-z0-9_]{12,}\b/g, replacement: REDACTED },
  { pattern: /\bglpat-[A-Za-z0-9_-]{10,}\b/g, replacement: REDACTED },
  { pattern: /\bnpm_[A-Za-z0-9]{20,}\b/g, replacement: REDACTED },
  { pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, replacement: REDACTED },
  { pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g, replacement: REDACTED },
  { pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, replacement: REDACTED },
  { pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}\b/g, replacement: REDACTED },
  {
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replacement: REDACTED,
  },
  {
    pattern: /(\b(?:proxy-)?authorization\s*[:=]\s*["']?(?:bearer|basic|token)\s+)[^\s"',;]+/gi,
    replacement: `$1${REDACTED}`,
  },
  {
    pattern: /(["'](?:proxy-)?authorization["']\s*:\s*["'])[^"']*(["'])/gi,
    replacement: `$1${REDACTED}$2`,
  },
  { pattern: /(\bbearer\s+)[A-Za-z0-9._~+/-]{12,}=*/gi, replacement: `$1${REDACTED}` },
  {
    pattern: /((?:^|\n)\s*(?:set-)?cookie\s*:\s*)[^\r\n]+/gi,
    replacement: `$1${REDACTED}`,
  },
  {
    pattern: new RegExp(`(["']${SENSITIVE_KEY_FRAGMENT}["']\\s*:\\s*")([^"]*)(")`, 'gi'),
    replacement: `$1${REDACTED}$3`,
  },
  {
    pattern: new RegExp(`(["']${SENSITIVE_KEY_FRAGMENT}["']\\s*:\\s*')([^']*)(')`, 'gi'),
    replacement: `$1${REDACTED}$3`,
  },
  {
    pattern: new RegExp(`(\\b${SENSITIVE_KEY_FRAGMENT}\\s*:\\s*')([^']*)(')`, 'gi'),
    replacement: `$1${REDACTED}$3`,
  },
  {
    pattern: new RegExp(`(\\b${SENSITIVE_KEY_FRAGMENT}\\s*[:=]\\s*["'])([^"']*)(["'])`, 'gi'),
    replacement: `$1${REDACTED}$3`,
  },
  {
    pattern: new RegExp(`(\\b${SENSITIVE_KEY_FRAGMENT}\\s*[:=]\\s*)([^\\s"',;}]+)`, 'gi'),
    replacement: `$1${REDACTED}`,
  },
];

const SENSITIVE_OBJECT_KEYS = new Set([
  'password',
  'passwd',
  'passphrase',
  'secret',
  'clientsecret',
  'secretaccesskey',
  'accesskey',
  'accesskeyid',
  'apikey',
  'xapikey',
  'privatekey',
  'token',
  'accesstoken',
  'refreshtoken',
  'authtoken',
  'idtoken',
  'bearertoken',
  'authorization',
  'proxyauthorization',
  'cookie',
  'setcookie',
  'credentials',
]);

const registeredSecrets = new Set<string>();

/**
 * Registers a runtime secret value so exact occurrences can be redacted even
 * when the value does not match a recognizable token format.
 */
export function registerSecretValue(value: string): void {
  if (value.length < MIN_REGISTERED_SECRET_LENGTH) return;
  registeredSecrets.add(value);
  const trimmed = value.trim();
  if (trimmed.length >= MIN_REGISTERED_SECRET_LENGTH && trimmed !== value) {
    registeredSecrets.add(trimmed);
  }
}

/** Clears registered runtime secrets. Intended for tests. */
export function clearRegisteredSecrets(): void {
  registeredSecrets.clear();
}

function sensitiveEnvironmentValues(): string[] {
  const values: string[] = [];
  for (const [key, value] of Object.entries(process.env)) {
    if (!value || value.length < MIN_REGISTERED_SECRET_LENGTH) continue;
    if (/(?:API_KEY|TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY|CREDENTIAL)$/i.test(key)) {
      values.push(value);
    }
  }
  return values;
}

function isSensitiveObjectKey(key: string): boolean {
  const normalized = key.replace(/[^A-Za-z0-9]/g, '').toLowerCase();
  return SENSITIVE_OBJECT_KEYS.has(normalized);
}

export function redactText(value: string): string {
  let output = value;
  for (const { pattern, replacement } of TOKEN_PATTERNS) {
    output = output.replace(pattern, replacement);
  }
  const secrets = [...new Set([...registeredSecrets, ...sensitiveEnvironmentValues()])].sort(
    (left, right) => right.length - left.length,
  );
  for (const secret of secrets) {
    if (output.includes(secret)) {
      output = output.split(secret).join(REDACTED);
    }
  }
  return output;
}

const IDENTIFIER_MAP_KEYS = new Set(['agentCounts', 'templateHashes', 'templates']);

function isTopologySlotPath(path: string[]): boolean {
  if (path.length < 3) return false;
  const field = path[path.length - 1];
  if (field !== 'source' && field !== 'target') return false;
  return path[path.length - 3] === 'communicationTopology';
}

function redactValueNode<T>(value: T, preserveObjectKeys: boolean, path: string[] = []): T {
  if (typeof value === 'string') {
    if (isTopologySlotPath(path) && isAgentSlotKey(value)) return value;
    return redactText(value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((entry, index) =>
      redactValueNode(entry, false, [...path, String(index)]),
    ) as T;
  }
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (!preserveObjectKeys && isSensitiveObjectKey(key) && entry !== undefined) {
        result[key] = REDACTED;
        continue;
      }
      result[key] = redactValueNode(entry, IDENTIFIER_MAP_KEYS.has(key), [...path, key]);
    }
    return result as T;
  }
  return value;
}

export function redactValue<T>(value: T): T {
  return redactValueNode(value, false);
}

function redactRunConfigurationNode(value: unknown, path: string[]): unknown {
  if (typeof value === 'string') {
    // Environment snapshot entries contain non-secret variable values and
    // metadata; redacting them would make the persisted snapshot differ from
    // the freshly computed snapshot on every resume. Topology edges hold only
    // slot identifiers, including user-controlled template slots such as
    // `token:1`, so they must round-trip without assignment-pattern redaction.
    if (path[0] === 'environment' || path[0] === 'communicationTopology') return value;
    return redactText(value);
  }
  if (Array.isArray(value)) {
    return value.map((entry, index) => redactRunConfigurationNode(entry, [...path, String(index)]));
  }
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      result[key] = redactRunConfigurationNode(entry, [...path, key]);
    }
    return result;
  }
  return value;
}

/**
 * Redacts string values in a run configuration snapshot while preserving
 * user-controlled identifier map keys such as template keys (`token`,
 * `secret`, `password`, etc.) and environment snapshot values.
 */
export function redactRunConfigurationValue<T>(value: T): T {
  return redactRunConfigurationNode(value, []) as T;
}
