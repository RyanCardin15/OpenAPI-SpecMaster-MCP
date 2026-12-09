import { execFile } from 'node:child_process';
import http from 'node:http';
import { dirname, join } from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { OpenAPIExplorerHTTPServer } from '../src/mcp/http-server.js';
import { OpenAPIToolHandlers } from '../src/mcp/tool-handlers.js';
import { PACKAGE_VERSION } from '../src/utils/version.js';

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = join(__dirname, '..');
const distEntry = join(rootDir, 'dist', 'index.js');
const fixturePath = join(__dirname, 'fixtures', 'openapi.json');
const specJson = readFileSync(fixturePath, 'utf-8');

describe('CLI binary subprocess checks', () => {
  it('prints dynamic package version with --version', async () => {
    const { stdout } = await execFileAsync(process.execPath, [distEntry, '--version']);
    expect(stdout.trim()).toBe(PACKAGE_VERSION);
  });

  it('prints usage help with --help', async () => {
    const { stdout } = await execFileAsync(process.execPath, [distEntry, '--help']);
    expect(stdout).toContain('openapi-spec-master-mcp');
    expect(stdout).toContain('--watch');
    expect(stdout).toContain('--allow-private-network');
  });
});

describe('HTTP Server granular security, SSE, session & route coverage', () => {
  let server: OpenAPIExplorerHTTPServer;
  let port: number;
  let base: string;

  beforeAll(async () => {
    server = new OpenAPIExplorerHTTPServer({ port: 0, host: 'localhost', rateLimitPerMinute: 200 });
    port = await server.listen();
    base = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await server.stop();
  });

  it('responds identically on http://localhost:<port>/health (dual loopback binding)', async () => {
    const res = await fetch(`http://localhost:${port}/health`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe('ok');
  });

  it('rejects DNS-rebinding Host headers on loopback server with 403 FORBIDDEN_HOST', async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: '/health',
          method: 'GET',
          headers: { Host: 'attacker.rebind.example:3001' },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode || 0);
        }
      );
      req.on('error', reject);
      req.end();
    });
    expect(status).toBe(403);
  });

  it('returns 404 on GET /api/spec, GET /api/info, and GET /api/endpoints before any spec is loaded', async () => {
    expect((await fetch(`${base}/api/spec`)).status).toBe(404);
    expect((await fetch(`${base}/api/info`)).status).toBe(404);
    expect((await fetch(`${base}/api/endpoints`)).status).toBe(404);
  });

  it('returns 400 on POST /api/focus when method or path is missing', async () => {
    const res = await fetch(`${base}/api/focus`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ method: 'GET' }),
    });
    expect(res.status).toBe(400);
  });

  it('returns 400 on POST /api/proxy when url is missing or malformed', async () => {
    const r1 = await fetch(`${base}/api/proxy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(r1.status).toBe(400);

    const r2 = await fetch(`${base}/api/proxy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'not a url' }),
    });
    expect(r2.status).toBe(400);
  });

  it('blocks RFC1918 private LAN IPs on /api/proxy unless --allow-private-network is set', async () => {
    const res = await fetch(`${base}/api/proxy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'http://192.168.1.50/secret' }),
    });
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('PROXY_BLOCKED_HOST');
  });

  it('rejects non-initialize POST /mcp without valid session ID and GET/DELETE /mcp with invalid session', async () => {
    const badPost = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(badPost.status).toBe(400);

    const badGet = await fetch(`${base}/mcp`, { headers: { 'Mcp-Session-Id': 'bogus' } });
    expect(badGet.status).toBe(400);

    const badDel = await fetch(`${base}/mcp`, { method: 'DELETE', headers: { 'Mcp-Session-Id': 'bogus' } });
    expect(badDel.status).toBe(400);
  });

  it('supports POST /mcp/execute with stream=true SSE events and handles unknown tool errors', async () => {
    await fetch(`${base}/api/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ spec: specJson, name: 'Pet Store', source: 'webapp', clientId: 'web-1' }),
    });

    const streamRes = await fetch(`${base}/mcp/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tool: 'get_api_overview', args: {}, stream: true }),
    });
    expect(streamRes.status).toBe(200);
    const payload = await streamRes.text();
    expect(payload).toContain('"type":"start"');
    expect(payload).toContain('"type":"result"');
    expect(payload).toContain('"type":"complete"');

    const unknownTool = await fetch(`${base}/mcp/tools/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'nonexistent_tool', arguments: {} }),
    });
    expect(unknownTool.status).toBe(400);
  });

  it('streams full spec_updated payload (including spec + endpoints) to non-summary SSE clients', async () => {
    const controller = new AbortController();
    const res = await fetch(`${base}/mcp/stream`, { signal: controller.signal });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (!buf.includes('"endpoints"')) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
    }
    expect(buf).toContain('"spec_updated"');
    expect(buf).toContain('"Pet Store Master API"');
    expect(buf).toContain('"/pets/{petId}"');
    controller.abort();
  });

  it('enforces per-IP rate limiting (429) on a tightly capped server instance', async () => {
    const tight = new OpenAPIExplorerHTTPServer({ port: 0, rateLimitPerMinute: 10 });
    const tightPort = await tight.listen();
    const tightBase = `http://127.0.0.1:${tightPort}`;
    try {
      let saw429 = false;
      for (let i = 0; i < 15; i++) {
        const r = await fetch(`${tightBase}/docs`);
        if (r.status === 429) {
          saw429 = true;
          break;
        }
      }
      expect(saw429).toBe(true);
    } finally {
      await tight.stop();
    }
  });
});

describe('Granular Tool Handler Filter, Validation & Multi-Spec Scenarios', () => {
  const createHandlers = async () => {
    const h = new OpenAPIToolHandlers({ rootDir: join(__dirname, 'fixtures') });
    await h.callTool('load_openapi_spec', { source: specJson, sourceType: 'text' });
    return h;
  };

  it('filters search_endpoints by tags', async () => {
    const h = await createHandlers();
    const out = (await h.callTool('search_endpoints', { tags: ['orders'] })).content[0].text;
    expect(out).toContain('POST /orders');
    expect(out).toContain('Found **1**');
  });

  it('filters search_endpoints by hasParameters=false', async () => {
    const h = await createHandlers();
    const out = (await h.callTool('search_endpoints', { hasParameters: false })).content[0].text;
    expect(out).toContain('/users');
  });

  it('filters search_endpoints by hasRequestBody=true', async () => {
    const h = await createHandlers();
    const out = (await h.callTool('search_endpoints', { hasRequestBody: true })).content[0].text;
    expect(out).toContain('POST /pets');
    expect(out).toContain('POST /orders');
    expect(out).toContain('Found **2**');
  });

  it('filters search_endpoints by complexity', async () => {
    const h = await createHandlers();
    const out = (await h.callTool('search_endpoints', { complexity: ['low', 'medium', 'high'] })).content[0].text;
    expect(out).toContain('Found **6**');
  });

  it('filters search_endpoints by security scheme name', async () => {
    const h = await createHandlers();
    const out = (await h.callTool('search_endpoints', { security: ['apiKey'] })).content[0].text;
    expect(out).toContain('GET /users');
    expect(out).toContain('Found **1**');
  });

  it('supports validate_api_design across every individual focus area', async () => {
    const h = await createHandlers();
    for (const focus of ['security', 'performance', 'design', 'documentation', 'structure'] as const) {
      const res = JSON.parse((await h.callTool('validate_api_design', { focus, format: 'json' })).content[0].text);
      expect(res.focus).toBe(focus);
      expect(res.score).toBeGreaterThanOrEqual(0);
      expect(res.score).toBeLessThanOrEqual(100);
    }
  });

  it('supports generate_code_examples via operationId and rejects unsupported language', async () => {
    const h = await createHandlers();
    const res = (await h.callTool('generate_code_examples', { operationId: 'getPetById', language: 'curl' })).content[0]
      .text;
    expect(res).toContain('/pets/');

    await expect(
      h.callTool('generate_code_examples', { method: 'GET', path: '/pets', language: 'cobol' })
    ).rejects.toThrow(/Unsupported language/);
  });

  it('supports generate_mock_data in javascript and typescript output formats', async () => {
    const h = await createHandlers();
    const js = (await h.callTool('generate_mock_data', { schemaName: 'Pet', format: 'javascript', count: 1 })).content[0]
      .text;
    expect(js).toContain('const mockData =');

    const ts = (await h.callTool('generate_mock_data', { schemaName: 'Pet', format: 'typescript', count: 1 })).content[0]
      .text;
    expect(ts).toContain('const mockData: Pet[]');
  });

  it('returns isError when generate_mock_data receives unknown schema, unknown endpoint, or neither', async () => {
    const h = await createHandlers();
    expect((await h.callTool('generate_mock_data', { schemaName: 'Ghost' })).isError).toBe(true);
    expect((await h.callTool('generate_mock_data', { endpoint: 'GET:/ghost' })).isError).toBe(true);
    expect((await h.callTool('generate_mock_data', {})).isError).toBe(true);
  });

  it('supports diff_specs against inline targetSource text and targetSourceType="file"', async () => {
    const h = await createHandlers();
    const sameFromFile = JSON.parse(
      (await h.callTool('diff_specs', { targetSource: 'openapi.json', targetSourceType: 'file' })).content[0].text
    );
    expect(sameFromFile.recommendedBump).toBe('none');

    const modified = JSON.parse(specJson);
    modified.paths['/extra'] = { get: { responses: { '200': { description: 'ok' } } } };
    const fromText = JSON.parse(
      (await h.callTool('diff_specs', { targetSource: JSON.stringify(modified), targetSourceType: 'text' })).content[0].text
    );
    expect(fromText.recommendedBump).toBe('minor');
    expect(fromText.summary.endpointsAdded).toBe(1);
  });

  it('rejects diff_specs when neither targetSpecId nor targetSource is provided', async () => {
    const h = await createHandlers();
    await expect(h.callTool('diff_specs', {})).rejects.toThrow(/Provide either targetSpecId/);
  });

  it('supports get_endpoint_details with resolveRefs=false keeping raw $ref pointers', async () => {
    const h = await createHandlers();
    const out = (
      await h.callTool('get_endpoint_details', { method: 'POST', path: '/pets', resolveRefs: false })
    ).content[0].text;
    expect(out).toContain('#/components/schemas/NewPet');
  });

  it('supports search_request_body_properties filtering by propertyType, required, methods, and pagination', async () => {
    const h = await createHandlers();
    const res = JSON.parse(
      (
        await h.callTool('search_request_body_properties', {
          propertyType: 'integer',
          required: true,
          methods: ['POST'],
          limit: 1,
          offset: 0,
        })
      ).content[0].text
    );
    expect(res.totalMatches).toBeGreaterThanOrEqual(2);
    expect(res.hasMore).toBe(true);
  });

  it('supports find_schema_dependencies with direction="dependencies" and direction="dependents"', async () => {
    const h = await createHandlers();
    const depsOnly = JSON.parse(
      (await h.callTool('find_schema_dependencies', { schemaName: 'Pet', direction: 'dependencies' })).content[0].text
    );
    expect(depsOnly.dependencies).toContain('Category');
    expect(depsOnly.dependents).toBeUndefined();

    const revOnly = JSON.parse(
      (await h.callTool('find_schema_dependencies', { schemaName: 'Category', direction: 'dependents' })).content[0].text
    );
    expect(revOnly.dependents).toContain('Pet');
    expect(revOnly.dependencies).toBeUndefined();
    expect(revOnly.dependencyTree).toBeUndefined();
  });

  it('supports validate_request_examples scoped to a specific endpoint', async () => {
    const h = await createHandlers();
    const ordersOnly = JSON.parse(
      (await h.callTool('validate_request_examples', { endpoint: 'POST:/orders' })).content[0].text
    );
    expect(ordersOnly.totalIssues).toBe(1);

    const petsOnly = JSON.parse(
      (await h.callTool('validate_request_examples', { endpoint: 'GET:/pets' })).content[0].text
    );
    expect(petsOnly.totalIssues).toBe(0);
  });

  it('supports get_api_analytics with includeDistributions=false', async () => {
    const h = await createHandlers();
    const out = (await h.callTool('get_api_analytics', { includeDistributions: false })).content[0].text;
    expect(out).toContain('Overview Statistics');
    expect(out).not.toContain('Method Distribution');
  });

  it('supports generate_typescript_types with merged format, pagination, and addValidation=true', async () => {
    const h = await createHandlers();
    const out = (
      await h.callTool('generate_typescript_types', {
        exportFormat: 'merged',
        addValidation: true,
        limit: 2,
        offset: 0,
      })
    ).content[0].text;
    expect(out).toContain('Showing 2 of');
  });

  it('supports list_specs error handling when specId is missing on switch/remove', async () => {
    const h = await createHandlers();
    await expect(h.callTool('list_specs', { action: 'switch' })).rejects.toThrow(/specId is required/);
    await expect(h.callTool('list_specs', { action: 'remove' })).rejects.toThrow(/specId is required/);
    await expect(h.callTool('list_specs', { action: 'switch', specId: 'missing' })).rejects.toThrow(/not loaded/);
  });

  it('rejects load_openapi_spec with empty source or invalid sourceType', async () => {
    const h = await createHandlers();
    await expect(h.callTool('load_openapi_spec', { source: '' })).rejects.toThrow(/Invalid arguments/);
    await expect(h.callTool('load_openapi_spec', { source: 'x', sourceType: 'ftp' })).rejects.toThrow(
      /Invalid arguments/
    );
  });

  it('blocks load_openapi_spec(sourceType="url") from accessing localhost or metadata by default', async () => {
    const h = await createHandlers();
    await expect(
      h.callTool('load_openapi_spec', { source: 'http://127.0.0.1:3001/health', sourceType: 'url' })
    ).rejects.toThrow(/Blocked request to loopback/);

    await expect(
      h.callTool('load_openapi_spec', { source: 'http://169.254.169.254/latest/meta-data/', sourceType: 'url' })
    ).rejects.toThrow(/Blocked request to cloud metadata/);
  });

  it('blocks load_openapi_spec(sourceType="file") path traversal outside rootDir', async () => {
    const h = await createHandlers();
    await expect(
      h.callTool('load_openapi_spec', { source: '../../package.json', sourceType: 'file' })
    ).rejects.toThrow(/outside allowed root/);
  });

  it('supports get_schema_details without TS or mock for minimal token payload', async () => {
    const h = await createHandlers();
    const res = JSON.parse(
      (
        await h.callTool('get_schema_details', {
          schemaName: 'Category',
          includeTypeScript: false,
          includeMock: false,
        })
      ).content[0].text
    );
    expect(res.schemaName).toBe('Category');
    expect(res.typescript).toBeUndefined();
    expect(res.sampleMock).toBeUndefined();
    expect(res.dependents).toContain('Pet');
  });

  it('supports get_endpoint_bundle with method+path and python language', async () => {
    const h = await createHandlers();
    const res = JSON.parse(
      (
        await h.callTool('get_endpoint_bundle', {
          method: 'GET',
          path: '/pets/{petId}',
          language: 'python',
        })
      ).content[0].text
    );
    expect(res.endpoint.operationId).toBe('getPetById');
    expect(res.codeExample.language).toBe('python');
    expect(res.codeExample.code).toContain('import requests');
    expect(res.primaryResponse.sample).toHaveProperty('name');
  });
});
