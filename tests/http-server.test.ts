import http from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { OpenAPIExplorerHTTPServer } from '../src/mcp/http-server.js';
import { PACKAGE_VERSION, PROTOCOL_VERSION } from '../src/utils/version.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const specJson = readFileSync(join(__dirname, 'fixtures', 'openapi.json'), 'utf-8');

let server: OpenAPIExplorerHTTPServer;
let base: string;
let mockTarget: http.Server;
let mockTargetPort: number;

beforeAll(async () => {
  server = new OpenAPIExplorerHTTPServer({ port: 0, host: 'localhost' });
  const port = await server.listen();
  base = `http://127.0.0.1:${port}`;

  // Spin up a tiny local API server to test /api/proxy end-to-end
  mockTarget = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.url === '/echo-json') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'X-Echo': 'yes' });
        res.end(JSON.stringify({ received: body, method: req.method, auth: req.headers.authorization }));
      } else {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(`text:${body}`);
      }
    });
  });

  await new Promise<void>((resolve) => {
    mockTarget.listen(0, '127.0.0.1', () => {
      const addr = mockTarget.address();
      mockTargetPort = addr && typeof addr === 'object' ? addr.port : 0;
      resolve();
    });
  });
});

afterAll(async () => {
  await server.stop();
  await new Promise<void>((resolve) => mockTarget.close(() => resolve()));
});

describe('OpenAPIExplorerHTTPServer v2 REST, Live Sync & Security', () => {
  it('GET /health returns full Protocol v2 metadata', async () => {
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      status: 'ok',
      version: PACKAGE_VERSION,
      protocolVersion: PROTOCOL_VERSION,
      hasSpec: false,
      endpoints: 0,
      schemas: 0,
      activeSessions: 0,
    });
    expect(body.capabilities).toContain('streamable-http');
    expect(body.capabilities).toContain('resources');
    expect(body.capabilities).toContain('prompts');
  });

  it('POST /api/sync loads spec, deduplicates identical syncs by specHash, and exposes GET /api/spec', async () => {
    const res1 = await fetch(`${base}/api/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        spec: specJson,
        name: 'Pet Store Master API',
        source: 'vscode',
        clientId: 'vscode-test-1',
      }),
    });
    expect(res1.status).toBe(200);
    const body1 = await res1.json();
    expect(body1).toMatchObject({
      status: 'synced',
      success: true,
      endpoints: 6,
      schemas: 7,
      specId: 'default',
    });
    expect(body1.specHash).toBeTruthy();

    // Identical resync returns status: "unchanged" without bumping revision
    const res2 = await fetch(`${base}/api/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ spec: specJson, name: 'Pet Store Master API', source: 'vscode' }),
    });
    const body2 = await res2.json();
    expect(body2.status).toBe('unchanged');
    expect(body2.revision).toBe(body1.revision);

    // GET /api/spec returns full spec + endpoints
    const specRes = await fetch(`${base}/api/spec`);
    expect(specRes.status).toBe(200);
    const specBody = await specRes.json();
    expect(specBody.spec.info.title).toBe('Pet Store Master API');
    expect(specBody.endpoints).toHaveLength(6);
    expect(specBody.specHash).toBe(body1.specHash);
  });

  it('POST /api/sync rejects missing or malformed specs', async () => {
    const missing = await fetch(`${base}/api/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(missing.status).toBe(400);
  });

  it('GET /mcp/stream delivers connection, immediate spec_updated, and live POST /api/focus events', async () => {
    const controller = new AbortController();
    const res = await fetch(`${base}/mcp/stream?summary=1`, { signal: controller.signal });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    // Read initial connection + spec_updated (summary mode)
    while (!buffer.includes('"spec_updated"')) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
    }
    expect(buffer).toContain('retry: 3000');
    expect(buffer).toContain('"type":"connection"');
    expect(buffer).toContain('"type":"spec_updated"');
    expect(buffer).toContain('"endpointsCount":6');

    // Trigger POST /api/focus and confirm SSE client receives focus_endpoint
    const focusRes = await fetch(`${base}/api/focus`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ method: 'get', path: '/pets/{petId}', operationId: 'getPetById', clientId: 'vscode-1' }),
    });
    expect(focusRes.status).toBe(200);

    while (!buffer.includes('"focus_endpoint"')) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
    }
    expect(buffer).toContain('"method":"GET"');
    expect(buffer).toContain('"/pets/{petId}"');

    controller.abort();
  });

  it('POST /api/proxy proxies localhost JSON & raw text bodies and blocks metadata SSRF & non-http schemes', async () => {
    const jsonProxy = await fetch(`${base}/api/proxy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: `http://127.0.0.1:${mockTargetPort}/echo-json`,
        method: 'POST',
        headers: { Authorization: 'Bearer secret' },
        body: { hello: 'world' },
      }),
    });
    expect(jsonProxy.status).toBe(200);
    const jsonData = await jsonProxy.json();
    expect(jsonData.status).toBe(200);
    expect(jsonData.isJson).toBe(true);
    expect(jsonData.size).toBeGreaterThan(0);
    expect(jsonData.body.auth).toBe('Bearer secret');

    const textProxy = await fetch(`${base}/api/proxy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: `http://127.0.0.1:${mockTargetPort}/echo-text`,
        method: 'POST',
        body: 'plain text payload',
      }),
    });
    const textData = await textProxy.json();
    expect(textData.isJson).toBe(false);
    expect(textData.body).toBe('text:plain text payload');

    // Cloud metadata IP blocked with 403 PROXY_BLOCKED_HOST
    const metaRes = await fetch(`${base}/api/proxy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'http://169.254.169.254/latest/meta-data/' }),
    });
    expect(metaRes.status).toBe(403);
    expect((await metaRes.json()).code).toBe('PROXY_BLOCKED_HOST');

    // Non-http(s) protocol rejected with 400
    const fileRes = await fetch(`${base}/api/proxy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'file:///etc/passwd' }),
    });
    expect(fileRes.status).toBe(400);
    expect((await fileRes.json()).code).toBe('PROXY_UNSUPPORTED_PROTOCOL');
  });

  it('enforces Origin allowlist and permits spexplorer.org while blocking untrusted origins', async () => {
    const blocked = await fetch(`${base}/health`, {
      headers: { Origin: 'https://evil-attacker.example.com' },
    });
    expect(blocked.status).toBe(403);

    const allowed = await fetch(`${base}/health`, {
      headers: { Origin: 'https://www.spexplorer.org' },
    });
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get('access-control-allow-origin')).toBe('https://www.spexplorer.org');
  });

  it('serves legacy REST helpers (/docs, /api/info, /api/endpoints, /mcp/tools/*, /mcp/execute)', async () => {
    const docs = await (await fetch(`${base}/docs`)).json();
    expect(docs.version).toBe(PACKAGE_VERSION);
    expect(docs.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(docs.tools).toHaveLength(20);
    expect(docs.resources).toHaveLength(5);
    expect(docs.prompts).toHaveLength(4);

    const toolsRes = await (await fetch(`${base}/mcp/tools/list`, { method: 'POST' })).json();
    expect(toolsRes.tools).toHaveLength(20);

    const epRes = await (await fetch(`${base}/api/endpoints?query=pet&limit=2&offset=0`)).json();
    expect(epRes.total).toBeGreaterThan(0);
    expect(epRes.results.length).toBeLessThanOrEqual(2);

    const execRes = await fetch(`${base}/mcp/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tool: 'get_api_overview', args: {}, stream: false }),
    });
    expect(execRes.status).toBe(200);
    expect((await execRes.json()).content[0].text).toContain('Pet Store Master API');
  });
});

describe('OpenAPIExplorerHTTPServer Streamable HTTP MCP v2 (Tools, Resources, Prompts, Completions)', () => {
  it('completes full MCP handshake over /mcp exercising tools, resources, templates, prompts, and completions', async () => {
    const client = new Client({ name: 'test-client', version: '2.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`));
    await client.connect(transport);

    try {
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(20);

      const toolRes: any = await client.callTool({ name: 'get_api_overview', arguments: {} });
      expect(toolRes.content[0].text).toContain('Pet Store Master API');

      const { resources } = await client.listResources();
      expect(resources).toHaveLength(5);

      const { resourceTemplates } = await client.listResourceTemplates();
      expect(resourceTemplates).toHaveLength(3);

      const overviewRes = await client.readResource({ uri: 'openapi://spec/overview' });
      expect((overviewRes.contents[0] as any).text).toContain('Pet Store Master API');

      const schemaRes = await client.readResource({ uri: 'openapi://spec/schemas/Pet' });
      expect((schemaRes.contents[0] as any).text).toContain('Category');

      const epRes = await client.readResource({ uri: 'openapi://spec/endpoints/getPetById' });
      expect((epRes.contents[0] as any).text).toContain('/pets/{petId}');

      const { prompts } = await client.listPrompts();
      expect(prompts).toHaveLength(4);

      const promptRes = await client.getPrompt({
        name: 'implement-endpoint-client',
        arguments: { method: 'POST', path: '/pets', language: 'typescript' },
      });
      expect((promptRes.messages[0].content as any).text).toContain('https://api.petstore.example.com/v2/pets');

      const completion = await client.complete({
        ref: { type: 'ref/resource', uri: 'openapi://spec/schemas/{schemaName}' },
        argument: { name: 'schemaName', value: 'Pe' },
      });
      expect(completion.completion.values).toContain('Pet');
    } finally {
      await transport.close();
    }
  });
});
