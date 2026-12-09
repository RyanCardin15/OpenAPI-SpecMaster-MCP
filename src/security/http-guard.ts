const DEFAULT_EXACT_ORIGINS = new Set([
  'https://www.spexplorer.org',
  'https://spexplorer.org',
  'https://open-api-spec-master.vercel.app',
]);

const LOCALHOST_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/i;
const VSCODE_WEBVIEW_ORIGIN_RE = /^vscode-webview:\/\/[a-z0-9._-]+$/i;
const LOOPBACK_HOST_HEADER_RE = /^(localhost|127\.0\.0\.1|\[::1\]|::1)(:\d{1,5})?$/i;

export function isOriginAllowed(origin: string | undefined, extraOrigins: string[] = []): boolean {
  // Non-browser clients (curl, Node, VS Code extension host, MCP SDK CLI) omit Origin.
  if (!origin) return true;

  const trimmed = origin.trim();
  if (extraOrigins.includes('*')) return true;
  if (DEFAULT_EXACT_ORIGINS.has(trimmed)) return true;
  if (LOCALHOST_ORIGIN_RE.test(trimmed)) return true;
  if (VSCODE_WEBVIEW_ORIGIN_RE.test(trimmed)) return true;
  if (extraOrigins.includes(trimmed)) return true;

  return false;
}

export function isLoopbackBindHost(host: string): boolean {
  const lower = host.toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '::1' || lower === '[::1]';
}

/**
 * DNS rebinding protection: when the HTTP server is bound to loopback,
 * reject requests carrying a non-loopback Host header.
 */
export function isHostHeaderAllowed(hostHeader: string | undefined, boundHost: string): boolean {
  if (!isLoopbackBindHost(boundHost)) return true;
  if (!hostHeader) return true;
  return LOOPBACK_HOST_HEADER_RE.test(hostHeader.trim());
}

/**
 * Safe own-property lookup to eliminate prototype pollution lookups
 * (e.g. schemaName = "constructor" or "toString").
 */
export function ownGet<T>(record: Record<string, T> | undefined | null, key: string): T | undefined {
  if (!record || typeof record !== 'object') return undefined;
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

export function ownHas(record: Record<string, unknown> | undefined | null, key: string): boolean {
  if (!record || typeof record !== 'object') return false;
  return Object.prototype.hasOwnProperty.call(record, key);
}

const MAX_REGEX_LENGTH = 200;
// Detect common catastrophic-backtracking patterns such as (a+)+, (a*)*, (a|aa)+, ([a-z]+)+
const NESTED_QUANTIFIER_RE = /\([^)]*[+*][^)]*\)[+*{]|\([^)]*\|[^)]*\)[+*{]{1,2}/;

/**
 * Compile a user-supplied regex safely, guarding against invalid syntax and ReDoS patterns.
 */
export function compileSafeRegex(pattern: string, flags = 'i'): RegExp {
  if (pattern.length > MAX_REGEX_LENGTH) {
    throw new Error(`Regex pattern too long (${pattern.length} > ${MAX_REGEX_LENGTH} chars).`);
  }
  if (NESTED_QUANTIFIER_RE.test(pattern)) {
    throw new Error(`Unsafe regex pattern rejected (potential catastrophic backtracking): "${pattern}"`);
  }
  try {
    return new RegExp(pattern, flags);
  } catch (err) {
    throw new Error(`Invalid regex pattern "${pattern}": ${err instanceof Error ? err.message : String(err)}`);
  }
}

interface Bucket {
  tokens: number;
  lastRefill: number;
}

export class TokenBucketRateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private readonly capacity: number;
  private readonly refillPerMs: number;

  constructor(requestsPerMinute = 300) {
    this.capacity = Math.max(10, requestsPerMinute);
    this.refillPerMs = this.capacity / 60_000;
  }

  public allow(key: string): boolean {
    const now = Date.now();
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { tokens: this.capacity - 1, lastRefill: now };
      this.buckets.set(key, bucket);
      // Bound map size to prevent memory exhaustion under spoofed keys
      if (this.buckets.size > 5000) {
        const oldestKey = this.buckets.keys().next().value;
        if (oldestKey !== undefined) this.buckets.delete(oldestKey);
      }
      return true;
    }

    const elapsed = Math.max(0, now - bucket.lastRefill);
    bucket.tokens = Math.min(this.capacity, bucket.tokens + elapsed * this.refillPerMs);
    bucket.lastRefill = now;

    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return true;
    }
    return false;
  }
}
