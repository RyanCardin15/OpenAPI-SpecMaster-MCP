import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { describe, it, expect, beforeAll } from 'vitest';
import { OpenAPIToolHandlers, toolDefinitions } from '../src/mcp/tool-handlers.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const specJson = readFileSync(join(__dirname, 'fixtures', 'openapi.json'), 'utf-8');

// Pull the plain text payload out of a tool result.
function text(result: any): string {
  expect(result).toBeTruthy();
  expect(Array.isArray(result.content)).toBe(true);
  return result.content.map((c: any) => c.text).join('\n');
}

describe('toolDefinitions', () => {
  it('exposes exactly 16 uniquely named tools', () => {
    expect(toolDefinitions).toHaveLength(16);
    const names = toolDefinitions.map((t) => t.name);
    expect(new Set(names).size).toBe(16);
    // every definition has a description and an object input schema
    for (const tool of toolDefinitions) {
      expect(typeof tool.description).toBe('string');
      expect(tool.inputSchema.type).toBe('object');
    }
  });
});

describe('OpenAPIToolHandlers with a loaded spec', () => {
  let handlers: OpenAPIToolHandlers;

  beforeAll(async () => {
    handlers = new OpenAPIToolHandlers();
    const result = await handlers.callTool('load_openapi_spec', { source: specJson, sourceType: 'text' });
    expect(text(result)).toContain('Successfully loaded');
  });

  it('load_openapi_spec populates shared state', () => {
    expect(handlers.currentSpec?.info.title).toBe('Pet Store Master API');
    expect(handlers.currentEndpoints).toHaveLength(6);
  });

  it('get_api_overview reports counts without NaN', async () => {
    const out = text(await handlers.callTool('get_api_overview', {}));
    expect(out).toContain('Pet Store Master API');
    expect(out).toContain('Total Endpoints:** 6');
    expect(out).not.toMatch(/NaN/);
  });

  it('search_endpoints filters by query and method', async () => {
    const byQuery = text(await handlers.callTool('search_endpoints', { query: 'pet' }));
    expect(byQuery).toContain('/pets');

    const byMethod = text(await handlers.callTool('search_endpoints', { methods: ['DELETE'] }));
    expect(byMethod).toContain('DELETE /pets/{petId}');
    expect(byMethod).toContain('Found **1**');

    const deprecatedOnly = text(await handlers.callTool('search_endpoints', { deprecated: true }));
    expect(deprecatedOnly).toContain('Found **1**');
  });

  it('get_endpoint_details returns rich detail for one endpoint', async () => {
    const out = text(await handlers.callTool('get_endpoint_details', { method: 'GET', path: '/pets/{petId}' }));
    expect(out).toContain('GET /pets/{petId}');
    expect(out).toContain('petId');
    expect(out).toContain('404');
  });

  it('get_endpoint_details throws for an unknown endpoint', async () => {
    await expect(handlers.callTool('get_endpoint_details', { method: 'GET', path: '/nope' })).rejects.toThrow(
      /not found/
    );
  });

  it('generate_code_examples produces language-specific output', async () => {
    const curl = text(await handlers.callTool('generate_code_examples', { method: 'POST', path: '/pets', language: 'curl' }));
    expect(curl).toContain('curl -X POST');

    const py = text(await handlers.callTool('generate_code_examples', { method: 'POST', path: '/pets', language: 'python' }));
    expect(py).toContain('import requests');

    const ts = text(await handlers.callTool('generate_code_examples', { method: 'GET', path: '/pets', language: 'typescript' }));
    expect(ts).toContain('interface ApiResponse');
  });

  it('get_api_analytics returns distributions with valid percentages', async () => {
    const out = text(await handlers.callTool('get_api_analytics', { includeDistributions: true }));
    expect(out).toContain('Method Distribution');
    expect(out).toContain('Security Schemes:');
    expect(out).not.toMatch(/NaN/);
  });

  it('validate_api_design surfaces deprecation and security findings', async () => {
    const out = text(await handlers.callTool('validate_api_design', { focus: 'all' }));
    expect(out).toContain('Recommendations');
    expect(out).toContain('deprecated');
  });

  it('export_documentation supports markdown, json and summary', async () => {
    const md = text(await handlers.callTool('export_documentation', { format: 'markdown', includeExamples: true }));
    expect(md).toContain('# Pet Store Master API');
    expect(md).toContain('### GET /pets');

    const json = text(await handlers.callTool('export_documentation', { format: 'json' }));
    const parsed = JSON.parse(json);
    expect(parsed.endpoints).toHaveLength(6);

    const summary = text(await handlers.callTool('export_documentation', { format: 'summary' }));
    expect(summary).toContain('API Summary');
  });

  it('search_request_body_properties finds nested properties', async () => {
    const out = text(await handlers.callTool('search_request_body_properties', { propertyName: 'quantity' }));
    const parsed = JSON.parse(out);
    expect(parsed.totalMatches).toBeGreaterThan(0);
    const flat = JSON.stringify(parsed.results);
    expect(flat).toContain('quantity');

    // nested property under shipTo should be reachable too
    const nested = JSON.parse(text(await handlers.callTool('search_request_body_properties', { propertyName: 'city' })));
    expect(nested.totalMatches).toBeGreaterThan(0);
  });

  it('generate_typescript_types emits interfaces resolving refs', async () => {
    const out = text(await handlers.callTool('generate_typescript_types', { schemaName: 'Pet' }));
    expect(out).toContain('export interface Pet');
    expect(out).toContain('name');
    // status enum should become a string union
    expect(out).toContain("'available'");
  });

  it('find_schema_dependencies traces Pet -> Category', async () => {
    const out = text(await handlers.callTool('find_schema_dependencies', { schemaName: 'Pet', direction: 'both' }));
    const parsed = JSON.parse(out);
    expect(parsed.schema).toBe('Pet');
    expect(parsed.dependencies).toContain('Category');
  });

  it('validate_request_examples catches the bad order example', async () => {
    const out = text(await handlers.callTool('validate_request_examples', {}));
    const parsed = JSON.parse(out);
    // quantity: "two" violates the integer type in the /orders example
    expect(parsed.totalIssues).toBeGreaterThan(0);
    expect(JSON.stringify(parsed.results)).toMatch(/Type mismatch/);
  });

  it('extract_auth_patterns enumerates schemes and unused scopes', async () => {
    const out = text(await handlers.callTool('extract_auth_patterns', { includeEndpointMapping: true, analyzeScopes: true }));
    const parsed = JSON.parse(out);
    const schemeNames = parsed.securitySchemes.map((s: any) => s.name);
    expect(schemeNames).toEqual(expect.arrayContaining(['bearerAuth', 'apiKey', 'oauth2']));
    // admin:all is defined but never referenced by an endpoint
    expect(parsed.scopeAnalysis.unusedScopes).toContain('admin:all');
  });

  it('generate_mock_data produces data shaped like the schema', async () => {
    const out = text(await handlers.callTool('generate_mock_data', { schemaName: 'Pet', count: 2, format: 'json' }));
    const parsed = JSON.parse(out);
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed).toHaveLength(2);
    // required fields id + name are always present
    expect(parsed[0]).toHaveProperty('id');
    expect(parsed[0]).toHaveProperty('name');
  });

  it('find_unused_schemas reports the orphaned schema', async () => {
    const out = text(await handlers.callTool('find_unused_schemas', { includeIndirectReferences: true }));
    const parsed = JSON.parse(out);
    expect(parsed.unusedSchemas).toContain('LegacyAudit');
    expect(parsed.usedSchemas).toContain('Pet');
  });

  it('analyze_schema_evolution assesses a single schema and the whole spec', async () => {
    const single = JSON.parse(text(await handlers.callTool('analyze_schema_evolution', { schemaName: 'Pet' })));
    expect(single.schemaName).toBe('Pet');
    expect(['low', 'medium', 'high']).toContain(single.breakingChangeRisk);

    const all = JSON.parse(text(await handlers.callTool('analyze_schema_evolution', {})));
    expect(all.overallAnalysis.totalSchemas).toBeGreaterThan(0);
  });

  it('rejects an unknown tool name', async () => {
    await expect(handlers.callTool('does_not_exist', {})).rejects.toThrow(/Unknown tool/);
  });
});

describe('OpenAPIToolHandlers without a spec loaded', () => {
  it('read tools raise a clear "load a spec first" error', async () => {
    const handlers = new OpenAPIToolHandlers();
    await expect(handlers.callTool('get_api_overview', {})).rejects.toThrow(/No OpenAPI specification loaded/);
    await expect(handlers.callTool('search_endpoints', {})).rejects.toThrow(/No OpenAPI specification loaded/);
  });

  it('JSON-returning tools respond with isError instead of throwing', async () => {
    const handlers = new OpenAPIToolHandlers();
    const result = await handlers.callTool('find_unused_schemas', {});
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/No OpenAPI specification/);
  });
});

describe('OpenAPIToolHandlers with an empty spec', () => {
  const emptySpec = JSON.stringify({
    openapi: '3.0.0',
    info: { title: 'Empty', version: '1.0.0' },
    paths: {},
  });

  it('overview and analytics stay NaN-free with zero endpoints', async () => {
    const handlers = new OpenAPIToolHandlers();
    await handlers.callTool('load_openapi_spec', { source: emptySpec });
    expect(handlers.currentEndpoints).toHaveLength(0);

    const overview = text(await handlers.callTool('get_api_overview', {}));
    expect(overview).not.toMatch(/NaN/);
    expect(overview).toContain('Total Endpoints:** 0');

    const analytics = text(await handlers.callTool('get_api_analytics', {}));
    expect(analytics).not.toMatch(/NaN/);

    const validation = text(await handlers.callTool('validate_api_design', { focus: 'all' }));
    expect(validation).not.toMatch(/NaN/);
  });
});
