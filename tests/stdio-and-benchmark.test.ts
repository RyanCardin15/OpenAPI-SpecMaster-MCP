import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { parseOpenAPIText } from '../src/core/parser.js';
import { SpecIndex } from '../src/core/spec-index.js';
import { OpenAPIToolHandlers } from '../src/mcp/tool-handlers.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = join(__dirname, '..');
const distEntry = join(rootDir, 'dist', 'index.js');
const fixturePath = join(__dirname, 'fixtures', 'openapi.json');

function generateLargeOpenAPISpec(endpointCount: number, schemaCount: number): string {
  const schemas: Record<string, any> = {};
  for (let i = 0; i < schemaCount; i++) {
    schemas[`Model${i}`] = {
      type: 'object',
      description: `Auto-generated domain model ${i}`,
      required: ['id', 'name'],
      properties: {
        id: { type: 'integer', format: 'int64' },
        name: { type: 'string', minLength: 1, maxLength: 100 },
        status: { type: 'string', enum: ['active', 'archived', 'pending'] },
        email: { type: 'string', format: 'email' },
        ...(i > 0 && i % 3 === 0 ? { parent: { $ref: `#/components/schemas/Model${i - 1}` } } : {}),
      },
    };
  }

  const paths: Record<string, any> = {};
  const methods = ['get', 'post', 'put', 'delete', 'patch'];
  const pathCount = Math.ceil(endpointCount / methods.length);
  let created = 0;

  for (let p = 0; p < pathCount && created < endpointCount; p++) {
    const tag = `domain-${p % 15}`;
    const modelIdx = p % schemaCount;
    const pathKey = `/v1/${tag}/resources-${p}/{id}`;
    const item: Record<string, any> = {
      parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
    };

    for (const m of methods) {
      if (created >= endpointCount) break;
      item[m] = {
        operationId: `${m}Resource${p}`,
        summary: `${m.toUpperCase()} resource ${p} in ${tag}`,
        description: `Handles ${m} operations for model ${modelIdx}`,
        tags: [tag],
        parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100 } }],
        ...(m === 'post' || m === 'put' || m === 'patch'
          ? {
              requestBody: {
                required: true,
                content: {
                  'application/json': { schema: { $ref: `#/components/schemas/Model${modelIdx}` } },
                },
              },
            }
          : {}),
        responses: {
          '200': {
            description: 'Success',
            content: {
              'application/json': { schema: { $ref: `#/components/schemas/Model${modelIdx}` } },
            },
          },
          '404': { description: 'Not found' },
        },
      };
      created++;
    }
    paths[pathKey] = item;
  }

  return JSON.stringify({
    openapi: '3.0.3',
    info: { title: 'Stress Benchmark API', version: '1.0.0', description: '500-endpoint stress fixture' },
    servers: [{ url: 'https://stress.example.com/api' }],
    security: [{ bearerAuth: [] }],
    paths,
    components: {
      schemas,
      securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
    },
  });
}

describe('Real Stdio MCP Transport E2E', () => {
  it('spawns dist/index.js over stdio with --spec, lists 20 tools, calls tools, reads resources & prompts', async () => {
    const startMs = performance.now();
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [distEntry, 'stdio', '--spec', fixturePath],
      stderr: 'pipe',
    });

    const client = new Client({ name: 'stdio-test-client', version: '2.0.0' });
    await client.connect(transport);
    const startupMs = performance.now() - startMs;

    try {
      expect(startupMs).toBeLessThan(3000);

      const { tools } = await client.listTools();
      expect(tools).toHaveLength(20);

      const overview: any = await client.callTool({ name: 'get_api_overview', arguments: {} });
      expect(overview.content[0].text).toContain('Pet Store Master API');

      const res = await client.readResource({ uri: 'openapi://spec/overview' });
      expect((res.contents[0] as any).text).toContain('Pet Store Master API');

      const prompt = await client.getPrompt({ name: 'design-review', arguments: { focus: 'all' } });
      expect((prompt.messages[0].content as any).text).toContain('Pet Store Master API');
    } finally {
      await transport.close();
    }
  });
});

describe('Performance Benchmark (500 endpoints / 250 schemas)', () => {
  it('parses, indexes, and queries a 500-endpoint / 250-schema spec well within performance budgets', async () => {
    const largeSpecJson = generateLargeOpenAPISpec(500, 250);

    const t0 = performance.now();
    const spec = parseOpenAPIText(largeSpecJson);
    const index = new SpecIndex(spec);
    const parseAndIndexMs = performance.now() - t0;

    expect(index.endpoints).toHaveLength(500);
    expect(index.schemaNames).toHaveLength(250);
    // Budget: < 500ms (target < 100ms)
    expect(parseAndIndexMs).toBeLessThan(500);

    const handlers = new OpenAPIToolHandlers();
    await handlers.loadSpecFromText(largeSpecJson);

    const tSearch = performance.now();
    const searchRes = await handlers.callTool('search_endpoints', { query: 'Resource42', limit: 10 });
    const searchMs = performance.now() - tSearch;
    expect(searchRes.content[0].text).toContain('Resource42');
    expect(searchMs).toBeLessThan(50);

    const tOverview = performance.now();
    await handlers.callTool('get_api_overview', {});
    const overviewMs = performance.now() - tOverview;
    expect(overviewMs).toBeLessThan(50);

    const tDeps = performance.now();
    await handlers.callTool('find_schema_dependencies', { schemaName: 'Model99' });
    const depsMs = performance.now() - tDeps;
    expect(depsMs).toBeLessThan(50);

    const tUnused = performance.now();
    await handlers.callTool('find_unused_schemas', {});
    const unusedMs = performance.now() - tUnused;
    expect(unusedMs).toBeLessThan(50);

    console.log(
      `[benchmark] 500 endpoints / 250 schemas: parse+index=${parseAndIndexMs.toFixed(1)}ms, search=${searchMs.toFixed(2)}ms, overview=${overviewMs.toFixed(2)}ms, deps=${depsMs.toFixed(2)}ms, unused=${unusedMs.toFixed(2)}ms`
    );
  });
});
