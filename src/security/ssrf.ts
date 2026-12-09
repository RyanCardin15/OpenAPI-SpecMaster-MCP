import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

export type SSRFErrorCode =
  | 'PROXY_INVALID_URL'
  | 'PROXY_UNSUPPORTED_PROTOCOL'
  | 'PROXY_BLOCKED_HOST'
  | 'PROXY_TOO_MANY_REDIRECTS'
  | 'PROXY_SIZE_LIMIT'
  | 'PROXY_TIMEOUT'
  | 'PROXY_NETWORK_ERROR';

export class SSRFError extends Error {
  public readonly code: SSRFErrorCode;
  public readonly statusCode: number;

  constructor(code: SSRFErrorCode, message: string, statusCode = 400) {
    super(message);
    this.name = 'SSRFError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface SSRFPolicy {
  /** Allow loopback (127.0.0.1, ::1, localhost). True for local API testing proxy, false for remote spec fetch by default. */
  allowLoopback?: boolean;
  /** Allow RFC1918 / ULA private LAN ranges. False by default unless explicitly opted in. */
  allowPrivateNetwork?: boolean;
  /** Maximum response body size in bytes (default: 10MB). */
  maxBytes?: number;
  /** Request timeout in ms (default: 30000). */
  timeoutMs?: number;
  /** Maximum redirect hops to follow (default: 5). */
  maxRedirects?: number;
}

const BLOCKED_METADATA_HOSTS = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  'instance-data',
  '169.254.169.254',
  '169.254.170.2',
  '169.254.169.253',
  '100.100.100.200',
  'fd00:ec2::254',
]);

function normalizeIpv4Mapped(ip: string): string {
  const lower = ip.toLowerCase();
  // ::ffff:127.0.0.1
  if (lower.startsWith('::ffff:')) {
    const tail = lower.slice(7);
    if (net.isIPv4(tail)) {
      return tail;
    }
    // Hex form e.g. ::ffff:a9fe:a9fe -> 169.254.169.254
    const hexParts = tail.split(':');
    if (hexParts.length === 2) {
      const hi = parseInt(hexParts[0], 16);
      const lo = parseInt(hexParts[1], 16);
      if (!Number.isNaN(hi) && !Number.isNaN(lo)) {
        return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      }
    }
  }
  return lower;
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return [nums[0], nums[1], nums[2], nums[3]];
}

export function isCloudMetadataOrLinkLocalIp(rawIp: string): boolean {
  const ip = normalizeIpv4Mapped(rawIp);
  if (BLOCKED_METADATA_HOSTS.has(ip)) return true;

  if (net.isIPv4(ip)) {
    const octets = parseIpv4Octets(ip);
    if (!octets) return true;
    const [a, b] = octets;
    // 169.254.0.0/16 (link-local & AWS/Azure/GCP IMDS)
    if (a === 169 && b === 254) return true;
    // 100.100.100.200 (Alibaba Cloud metadata)
    if (ip === '100.100.100.200') return true;
    return false;
  }

  // IPv6 link-local fe80::/10 and AWS IMDSv2 IPv6 fd00:ec2::254
  if (ip === 'fd00:ec2::254' || ip.startsWith('fe8') || ip.startsWith('fe9') || ip.startsWith('fea') || ip.startsWith('feb')) {
    return true;
  }
  return false;
}

export function isLoopbackIp(rawIp: string): boolean {
  const ip = normalizeIpv4Mapped(rawIp);
  if (ip === '::1' || ip === '0:0:0:0:0:0:0:1' || ip === '::' || ip === '0.0.0.0') {
    return true;
  }
  if (net.isIPv4(ip)) {
    const octets = parseIpv4Octets(ip);
    if (!octets) return false;
    return octets[0] === 127 || octets[0] === 0;
  }
  return false;
}

export function isPrivateLanIp(rawIp: string): boolean {
  const ip = normalizeIpv4Mapped(rawIp);
  if (net.isIPv4(ip)) {
    const octets = parseIpv4Octets(ip);
    if (!octets) return true;
    const [a, b] = octets;
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
    if (a >= 224) return true; // Multicast / reserved
    return false;
  }

  // IPv6 Unique Local Address fc00::/7 (fc.. or fd..)
  if (ip.startsWith('fc') || ip.startsWith('fd')) {
    return true;
  }
  return false;
}

export function classifyIp(ip: string): 'metadata' | 'loopback' | 'private' | 'public' {
  if (isCloudMetadataOrLinkLocalIp(ip)) return 'metadata';
  if (isLoopbackIp(ip)) return 'loopback';
  if (isPrivateLanIp(ip)) return 'private';
  return 'public';
}

export interface ValidatedUrl {
  url: URL;
  resolvedAddress?: string;
  family?: 4 | 6;
}

export async function assertUrlAllowed(rawUrl: string, policy: SSRFPolicy = {}): Promise<ValidatedUrl> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SSRFError('PROXY_INVALID_URL', `Invalid URL: ${rawUrl}`, 400);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SSRFError(
      'PROXY_UNSUPPORTED_PROTOCOL',
      `Unsupported protocol: ${parsed.protocol} (only http: and https: are allowed)`,
      400
    );
  }

  const rawHostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!rawHostname) {
    throw new SSRFError('PROXY_INVALID_URL', 'URL hostname is empty', 400);
  }

  if (BLOCKED_METADATA_HOSTS.has(rawHostname) || rawHostname.endsWith('.metadata.google.internal')) {
    throw new SSRFError(
      'PROXY_BLOCKED_HOST',
      `Blocked request to cloud metadata host: ${rawHostname}`,
      403
    );
  }

  const checkIp = (ip: string) => {
    const kind = classifyIp(ip);
    if (kind === 'metadata') {
      throw new SSRFError(
        'PROXY_BLOCKED_HOST',
        `Blocked request to cloud metadata / link-local IP (${ip})`,
        403
      );
    }
    if (kind === 'loopback' && !policy.allowLoopback) {
      throw new SSRFError(
        'PROXY_BLOCKED_HOST',
        `Blocked request to loopback address (${ip}). Enable private/loopback access if intentional.`,
        403
      );
    }
    if (kind === 'private' && !policy.allowPrivateNetwork) {
      throw new SSRFError(
        'PROXY_BLOCKED_HOST',
        `Blocked request to private network IP (${ip}). Pass --allow-private-network to enable.`,
        403
      );
    }
  };

  if (net.isIP(rawHostname)) {
    checkIp(rawHostname);
    return {
      url: parsed,
      resolvedAddress: rawHostname,
      family: net.isIPv6(rawHostname) ? 6 : 4,
    };
  }

  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await lookup(rawHostname, { all: true, verbatim: true });
  } catch (err) {
    throw new SSRFError(
      'PROXY_NETWORK_ERROR',
      `DNS lookup failed for ${rawHostname}: ${err instanceof Error ? err.message : String(err)}`,
      502
    );
  }

  if (addresses.length === 0) {
    throw new SSRFError('PROXY_NETWORK_ERROR', `DNS lookup returned no addresses for ${rawHostname}`, 502);
  }

  for (const entry of addresses) {
    checkIp(entry.address);
  }

  const preferred = addresses.find((a) => a.family === 4) || addresses[0];
  return {
    url: parsed,
    resolvedAddress: preferred.address,
    family: preferred.family === 6 ? 6 : 4,
  };
}

export interface SafeHttpRequestOptions extends SSRFPolicy {
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
}

export interface SafeHttpResponse {
  status: number;
  statusText: string;
  headers: Record<string, string | string[] | undefined>;
  duration: number;
  size: number;
  rawText: string;
  body: unknown;
  isJson: boolean;
  finalUrl: string;
}

const DEFAULT_MAX_BYTES = 10 * 1024 * 1024; // 10MB
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_REDIRECTS = 5;

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
]);

export async function safeHttpRequest(
  rawUrl: string,
  options: SafeHttpRequestOptions = {}
): Promise<SafeHttpResponse> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const timeoutMs = Math.min(Math.max(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 1000), 60_000);
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const startTime = Date.now();

  let currentUrl = rawUrl;
  let currentMethod = (options.method || 'GET').toUpperCase();
  let currentBody = options.body;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const validated = await assertUrlAllowed(currentUrl, options);
    const remainingMs = Math.max(500, timeoutMs - (Date.now() - startTime));

    const result = await executeSingleHop(validated, {
      method: currentMethod,
      headers: options.headers,
      body: currentBody,
      timeoutMs: remainingMs,
      maxBytes,
    });

    if (
      result.status >= 300 &&
      result.status < 400 &&
      typeof result.headers.location === 'string' &&
      result.headers.location.length > 0
    ) {
      if (hop === maxRedirects) {
        throw new SSRFError(
          'PROXY_TOO_MANY_REDIRECTS',
          `Exceeded maximum redirects (${maxRedirects})`,
          502
        );
      }
      currentUrl = new URL(result.headers.location, validated.url).toString();
      if (result.status === 303 || ((result.status === 301 || result.status === 302) && currentMethod === 'POST')) {
        currentMethod = 'GET';
        currentBody = undefined;
      }
      continue;
    }

    const duration = Date.now() - startTime;
    const contentType = String(result.headers['content-type'] || '').toLowerCase();
    let body: unknown = result.rawText;
    let isJson = false;

    if (contentType.includes('application/json') || contentType.includes('+json')) {
      try {
        body = JSON.parse(result.rawText);
        isJson = true;
      } catch {
        // Keep raw text when server declares JSON but sends malformed payload
      }
    }

    return {
      status: result.status,
      statusText: result.statusText,
      headers: result.headers,
      duration,
      size: result.size,
      rawText: result.rawText,
      body,
      isJson,
      finalUrl: validated.url.toString(),
    };
  }

  throw new SSRFError('PROXY_TOO_MANY_REDIRECTS', `Exceeded maximum redirects (${maxRedirects})`, 502);
}

interface SingleHopResult {
  status: number;
  statusText: string;
  headers: Record<string, string | string[] | undefined>;
  rawText: string;
  size: number;
}

function executeSingleHop(
  validated: ValidatedUrl,
  opts: {
    method: string;
    headers?: Record<string, string>;
    body?: unknown;
    timeoutMs: number;
    maxBytes: number;
  }
): Promise<SingleHopResult> {
  return new Promise((resolve, reject) => {
    const isHttps = validated.url.protocol === 'https:';
    const client = isHttps ? https : http;

    const cleanHeaders: Record<string, string> = {};
    if (opts.headers) {
      for (const [key, val] of Object.entries(opts.headers)) {
        if (val === undefined || val === null) continue;
        if (HOP_BY_HOP_HEADERS.has(key.toLowerCase())) continue;
        cleanHeaders[key] = String(val);
      }
    }

    if (!Object.keys(cleanHeaders).some((k) => k.toLowerCase() === 'user-agent')) {
      cleanHeaders['User-Agent'] = 'OpenAPI-Spec-Master-MCP/2.0';
    }

    let payloadBuffer: Buffer | null = null;
    if (opts.body !== undefined && opts.body !== null && opts.method !== 'GET' && opts.method !== 'HEAD') {
      const payloadStr = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
      payloadBuffer = Buffer.from(payloadStr, 'utf-8');
      if (!Object.keys(cleanHeaders).some((k) => k.toLowerCase() === 'content-length')) {
        cleanHeaders['Content-Length'] = String(payloadBuffer.byteLength);
      }
      if (typeof opts.body !== 'string' && !Object.keys(cleanHeaders).some((k) => k.toLowerCase() === 'content-type')) {
        cleanHeaders['Content-Type'] = 'application/json';
      }
    }

    let settled = false;
    const finishError = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const req = client.request(
      validated.url,
      {
        method: opts.method,
        headers: cleanHeaders,
        timeout: opts.timeoutMs,
        // Pin DNS resolution to the exact IP we validated to prevent DNS rebinding TOCTOU
        lookup: validated.resolvedAddress
          ? (_hostname, _lookupOpts, cb) => {
              cb(null, validated.resolvedAddress!, validated.family || 4);
            }
          : undefined,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let totalBytes = 0;

        res.on('data', (chunk: Buffer | string) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.byteLength;
          if (totalBytes > opts.maxBytes) {
            req.destroy();
            res.destroy();
            finishError(
              new SSRFError(
                'PROXY_SIZE_LIMIT',
                `Response exceeded maximum allowed size of ${opts.maxBytes} bytes`,
                413
              )
            );
            return;
          }
          chunks.push(buf);
        });

        res.on('end', () => {
          if (settled) return;
          settled = true;
          const rawText = Buffer.concat(chunks).toString('utf-8');
          resolve({
            status: res.statusCode ?? 0,
            statusText: res.statusMessage ?? '',
            headers: res.headers,
            rawText,
            size: totalBytes,
          });
        });

        res.on('error', (err) => {
          finishError(new SSRFError('PROXY_NETWORK_ERROR', `Response error: ${err.message}`, 502));
        });
      }
    );

    req.on('timeout', () => {
      req.destroy();
      finishError(
        new SSRFError(
          'PROXY_TIMEOUT',
          `Request timed out after ${Math.round(opts.timeoutMs / 1000)}s`,
          504
        )
      );
    });

    req.on('error', (err) => {
      finishError(new SSRFError('PROXY_NETWORK_ERROR', `Request failed: ${err.message}`, 502));
    });

    if (payloadBuffer) {
      req.write(payloadBuffer);
    }
    req.end();
  });
}
