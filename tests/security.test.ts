import http from 'node:http';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import {
  SSRFError,
  assertUrlAllowed,
  classifyIp,
  safeHttpRequest,
} from '../src/security/ssrf.js';
import { FileGuardError, readSafeFile, resolveSafeFilePath } from '../src/security/fs-guard.js';
import {
  TokenBucketRateLimiter,
  compileSafeRegex,
  isHostHeaderAllowed,
  isOriginAllowed,
  ownGet,
} from '../src/security/http-guard.js';
import { parseCliArgs } from '../src/index.js';

describe('Security: SSRF & safeHttpRequest', () => {
  let targetServer: http.Server;
  let targetPort: number;

  beforeAll(async () => {
    targetServer = http.createServer((req, res) => {
      if (req.url === '/json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, method: req.method }));
      } else if (req.url === '/text') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('plain-body-response');
      } else if (req.url === '/huge') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('x'.repeat(2048));
      } else if (req.url === '/redirect-meta') {
        res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
        res.end();
      } else if (req.url === '/redirect-loop') {
        res.writeHead(302, { Location: '/redirect-loop' });
        res.end();
      } else if (req.url === '/echo') {
        let data = '';
        req.on('data', (c) => (data += c));
        req.on('end', () => {
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          res.end(data);
        });
      } else {
        res.writeHead(404);
        res.end('not found');
      }
    });

    await new Promise<void>((resolve) => {
      targetServer.listen(0, '127.0.0.1', () => {
        const addr = targetServer.address();
        targetPort = addr && typeof addr === 'object' ? addr.port : 0;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => targetServer.close(() => resolve()));
  });

  it('classifies cloud metadata, link-local, loopback, private LAN, and IPv4-mapped IPv6 accurately', () => {
    expect(classifyIp('169.254.169.254')).toBe('metadata');
    expect(classifyIp('169.254.170.2')).toBe('metadata');
    expect(classifyIp('::ffff:169.254.169.254')).toBe('metadata');
    expect(classifyIp('::ffff:a9fe:a9fe')).toBe('metadata');
    expect(classifyIp('fd00:ec2::254')).toBe('metadata');
    expect(classifyIp('fe80::1')).toBe('metadata');
    expect(classifyIp('127.0.0.1')).toBe('loopback');
    expect(classifyIp('::1')).toBe('loopback');
    expect(classifyIp('::ffff:127.0.0.1')).toBe('loopback');
    expect(classifyIp('10.0.0.5')).toBe('private');
    expect(classifyIp('172.16.5.1')).toBe('private');
    expect(classifyIp('192.168.1.10')).toBe('private');
    expect(classifyIp('fc00::1234')).toBe('private');
    expect(classifyIp('93.184.216.34')).toBe('public');
  });

  it('always blocks cloud metadata hosts/IPs even when private/loopback are allowed', async () => {
    await expect(
      assertUrlAllowed('http://169.254.169.254/latest/meta-data/', {
        allowLoopback: true,
        allowPrivateNetwork: true,
      })
    ).rejects.toMatchObject({ code: 'PROXY_BLOCKED_HOST' });

    await expect(
      assertUrlAllowed('http://metadata.google.internal/computeMetadata/v1/', {
        allowLoopback: true,
        allowPrivateNetwork: true,
      })
    ).rejects.toMatchObject({ code: 'PROXY_BLOCKED_HOST' });
  });

  it('blocks loopback and private IPs by default and allows them only when opted in', async () => {
    await expect(assertUrlAllowed('http://127.0.0.1:8080/')).rejects.toMatchObject({
      code: 'PROXY_BLOCKED_HOST',
    });
    await expect(assertUrlAllowed('http://10.1.2.3/')).rejects.toMatchObject({
      code: 'PROXY_BLOCKED_HOST',
    });
    await expect(assertUrlAllowed('file:///etc/passwd')).rejects.toMatchObject({
      code: 'PROXY_UNSUPPORTED_PROTOCOL',
    });

    const allowed = await assertUrlAllowed(`http://127.0.0.1:${targetPort}/json`, {
      allowLoopback: true,
    });
    expect(allowed.resolvedAddress).toBe('127.0.0.1');
  });

  it('executes JSON & raw text requests, enforces maxBytes, redirect limits, and re-checks redirect targets', async () => {
    const jsonRes = await safeHttpRequest(`http://127.0.0.1:${targetPort}/json`, { allowLoopback: true });
    expect(jsonRes.status).toBe(200);
    expect(jsonRes.isJson).toBe(true);
    expect(jsonRes.body).toEqual({ ok: true, method: 'GET' });

    const textRes = await safeHttpRequest(`http://127.0.0.1:${targetPort}/echo`, {
      method: 'POST',
      body: 'raw-non-json-body',
      allowLoopback: true,
    });
    expect(textRes.isJson).toBe(false);
    expect(textRes.body).toBe('raw-non-json-body');

    await expect(
      safeHttpRequest(`http://127.0.0.1:${targetPort}/huge`, { allowLoopback: true, maxBytes: 256 })
    ).rejects.toMatchObject({ code: 'PROXY_SIZE_LIMIT' });

    await expect(
      safeHttpRequest(`http://127.0.0.1:${targetPort}/redirect-meta`, { allowLoopback: true })
    ).rejects.toBeInstanceOf(SSRFError);

    await expect(
      safeHttpRequest(`http://127.0.0.1:${targetPort}/redirect-loop`, { allowLoopback: true, maxRedirects: 2 })
    ).rejects.toMatchObject({ code: 'PROXY_TOO_MANY_REDIRECTS' });
  });
});

describe('Security: FileGuard, HTTP Guards & CLI parser', () => {
  it('blocks path traversal and symlink escapes outside rootDir and enforces maxBytes', () => {
    const root = mkdtempSync(join(tmpdir(), 'spec-master-jail-'));
    const outside = mkdtempSync(join(tmpdir(), 'spec-master-outside-'));
    try {
      const secretFile = join(outside, 'secret.yaml');
      writeFileSync(secretFile, 'openapi: 3.0.0\ninfo: {title: Secret, version: "1"}\npaths: {}\n');
      const okFile = join(root, 'ok.json');
      writeFileSync(okFile, '{"ok":true}');
      const escapeLink = join(root, 'escape.yaml');
      symlinkSync(secretFile, escapeLink);

      expect(readSafeFile('ok.json', { rootDir: root }).content).toBe('{"ok":true}');

      expect(() => resolveSafeFilePath('../outside/secret.yaml', { rootDir: root })).toThrow(FileGuardError);
      expect(() => resolveSafeFilePath('escape.yaml', { rootDir: root })).toThrow(/outside allowed root/);
      expect(() => readSafeFile('ok.json', { rootDir: root, maxBytes: 4 })).toThrow(/maximum size limit/);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('enforces Origin allowlist, loopback Host DNS-rebinding guard, safe regexes, ownGet, and rate limiter', () => {
    expect(isOriginAllowed(undefined)).toBe(true);
    expect(isOriginAllowed('http://localhost:5173')).toBe(true);
    expect(isOriginAllowed('http://127.0.0.1:3001')).toBe(true);
    expect(isOriginAllowed('https://www.spexplorer.org')).toBe(true);
    expect(isOriginAllowed('https://open-api-spec-master.vercel.app')).toBe(true);
    expect(isOriginAllowed('vscode-webview://abc123')).toBe(true);
    expect(isOriginAllowed('https://evil.attacker.com')).toBe(false);
    expect(isOriginAllowed('https://custom.internal', ['https://custom.internal'])).toBe(true);

    expect(isHostHeaderAllowed('localhost:3001', 'localhost')).toBe(true);
    expect(isHostHeaderAllowed('127.0.0.1:3001', 'localhost')).toBe(true);
    expect(isHostHeaderAllowed('[::1]:3001', 'localhost')).toBe(true);
    expect(isHostHeaderAllowed('evil.rebind.com:3001', 'localhost')).toBe(false);
    expect(isHostHeaderAllowed('api.example.com', '0.0.0.0')).toBe(true);

    expect(() => compileSafeRegex('(a+)+$')).toThrow(/Unsafe regex/);
    expect(() => compileSafeRegex('[invalid')).toThrow(/Invalid regex/);
    expect(compileSafeRegex('^pet_\\d+$').test('pet_42')).toBe(true);

    const obj = { Pet: { type: 'object' } };
    expect(ownGet(obj, 'Pet')).toBeDefined();
    expect(ownGet(obj, 'constructor')).toBeUndefined();
    expect(ownGet(obj, 'toString')).toBeUndefined();

    const limiter = new TokenBucketRateLimiter(10);
    for (let i = 0; i < 10; i++) expect(limiter.allow('ip1')).toBe(true);
    expect(limiter.allow('ip1')).toBe(false);
  });

  it('parses CLI arguments and env precedence cleanly', () => {
    expect(parseCliArgs([], {})).toMatchObject({ mode: 'stdio', port: 3001, host: 'localhost', watch: false });
    expect(parseCliArgs(['http', '4005'], { PORT: '9999' })).toMatchObject({ mode: 'http', port: 4005 });
    expect(
      parseCliArgs(
        [
          'http',
          '--port=8080',
          '--host',
          '127.0.0.1',
          '--spec',
          './api.yaml',
          '--watch',
          '--root',
          '/tmp',
          '--allow-origin',
          'https://a.com,https://b.com',
          '--allow-private-network',
        ],
        {}
      )
    ).toMatchObject({
      mode: 'http',
      port: 8080,
      host: '127.0.0.1',
      spec: './api.yaml',
      watch: true,
      rootDir: '/tmp',
      allowOrigins: ['https://a.com', 'https://b.com'],
      allowPrivateNetwork: true,
    });
  });
});
