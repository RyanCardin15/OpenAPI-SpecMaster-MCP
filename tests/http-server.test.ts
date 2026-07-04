import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { OpenAPIExplorerHTTPServer } from '../src/mcp/http-server.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const specJson = readFileSync(join(__dirname, 'fixtures', 'openapi.json'), 'utf-8');

let server: OpenAPIExplorerHTTPServer;
let base: string;

beforeAll(async () => {
  server = new OpenAPIExplorerHTTPServer(0); // ephemeral port
  server.start();
  // give the listener a tick to bind
  await new Promise((r) => setTimeout(r, 50));
  base = `http://127.0.0.1:${server.getPort()}`;
});

afterAll(async () => {
  await server.stop();
});

describe('OpenAPIExplorerHTTPServer REST surface', () => {
  it('GET /health reports status', async () => {
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe('healthy');
    expect(body).toHaveProperty('hasSpec');
  });

  it('POST /mcp/tools/list returns all 16 tools', async () => {
    const res = await fetch(`${base}/mcp/tools/list`, { method: 'POST' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.tools).toHaveLength(16);
  });

  it('POST /api/sync loads a spec and is reflected across routes', async () => {
    const res = await fetch(`${base}/api/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ spec: specJson, name: 'Pet Store Master API' }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.endpoints).toBe(6);

    // health now sees the spec
    const health = await (await fetch(`${base}/health`)).json();
    expect(health.hasSpec).toBe(true);
    expect(health.endpoints).toBe(6);

    // info route derives from the same shared handlers
    const info = await (await fetch(`${base}/api/info`)).json();
    expect(info.title).toBe('Pet Store Master API');
    expect(info.endpoints).toBe(6);
  });

  it('POST /api/sync rejects a request with no spec', async () => {
    const res = await fetch(`${base}/api/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
  });

  it('POST /mcp/tools/call executes a tool against the shared state', async () => {
    const res = await fetch(`${base}/mcp/tools/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'get_api_overview', arguments: {} }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.content[0].text).toContain('Pet Store Master API');
  });

  it('POST /api/proxy rejects non-http(s) schemes', async () => {
    const res = await fetch(`${base}/api/proxy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'file:///etc/passwd' }),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/Unsupported protocol/);
  });

  it('GET /api/endpoints searches the loaded spec', async () => {
    const res = await fetch(`${base}/api/endpoints?query=pet`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.total).toBeGreaterThan(0);
    expect(body.results.some((r: any) => r.path === '/pets')).toBe(true);
  });
});

describe('OpenAPIExplorerHTTPServer Streamable HTTP transport', () => {
  it('completes an MCP handshake, lists 16 tools and calls one over /mcp', async () => {
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`));
    await client.connect(transport);

    try {
      const tools = await client.listTools();
      expect(tools.tools).toHaveLength(16);

      // shared state: the spec synced above is visible to the streamable client
      const result: any = await client.callTool({ name: 'get_api_overview', arguments: {} });
      const textOut = result.content.map((c: any) => c.text).join('\n');
      expect(textOut).toContain('Pet Store Master API');
    } finally {
      await transport.close();
    }
  });
});
