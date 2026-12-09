import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { describe, it, expect, beforeAll } from 'vitest';
import { OpenAPIToolHandlers, toolDefinitions } from '../src/mcp/tool-handlers.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const fixturePath = join(__dirname, 'fixtures', 'openapi.json');
const specJson = readFileSync(fixturePath, 'utf-8');

function text(result: any): string {
  expect(result).toBeTruthy();
  expect(Array.isArray(result.content)).toBe(true);
  return result.content.map((c: any) => c.text).join('\n');
}

describe('toolDefinitions (v2.0 — 20 tools with annotations)', () => {
  it('exposes exactly 20 uniquely named tools with descriptions, schemas, and annotations', () => {
    expect(toolDefinitions).toHaveLength(20);
    const names = toolDefinitions.map((t) => t.name);
    expect(new Set(names).size).toBe(20);
    for (const tool of toolDefinitions) {
      expect(typeof tool.description).toBe('string');
      expect(tool.inputSchema.type).toBe('object');
      expect(tool.annotations).toBeDefined();
    }
  });
});

describe('OpenAPIToolHandlers — all 20 tools with loaded spec', () => {
  let handlers: OpenAPIToolHandlers;

  beforeAll(async () => {
    handlers = new OpenAPIToolHandlers();
    const result = await handlers.callTool('load_openapi_spec', { source: specJson, sourceType: 'text' });
    expect(text(result)).toContain('Successfully loaded');
  });

  it('load_openapi_spec supports sourceType="file" and populates shared state', async () => {
    const fileHandlers = new OpenAPIToolHandlers({ rootDir: join(__dirname, 'fixtures') });
    const res = await fileHandlers.callTool('load_openapi_spec', {
      source: 'openapi.json',
      sourceType: 'file',
      specId: 'from-file',
    });
    expect(text(res)).toContain('Pet Store Master API');
    expect(fileHandlers.currentSpec?.info.title).toBe('Pet Store Master API');
    expect(fileHandlers.currentEndpoints).toHaveLength(6);
  });

  it('get_api_overview reports counts, servers, and security coverage without NaN', async () => {
    const out = text(await handlers.callTool('get_api_overview', {}));
    expect(out).toContain('Pet Store Master API');
    expect(out).toContain('Total Endpoints:** 6');
    expect(out).toContain('https://api.petstore.example.com/v2');
    expect(out).not.toMatch(/NaN/);
  });

  it('search_endpoints ranks matches, filters, paginates, and supports compact mode', async () => {
    const byQuery = text(await handlers.callTool('search_endpoints', { query: 'pet' }));
    expect(byQuery).toContain('/pets');

    const byMethod = text(await handlers.callTool('search_endpoints', { methods: ['DELETE'] }));
    expect(byMethod).toContain('DELETE /pets/{petId}');
    expect(byMethod).toContain('Found **1**');

    const deprecatedOnly = text(await handlers.callTool('search_endpoints', { deprecated: true }));
    expect(deprecatedOnly).toContain('Found **1**');

    const compact = text(await handlers.callTool('search_endpoints', { compact: true, limit: 2, offset: 0 }));
    expect(compact).toContain('showing 2');
    expect(compact).toContain('offset=2');
  });

  it('get_endpoint_details resolves full schemas and supports operationId lookup', async () => {
    const byPath = text(await handlers.callTool('get_endpoint_details', { method: 'POST', path: '/pets' }));
    expect(byPath).toContain('POST /pets');
    expect(byPath).toContain('application/json');
    expect(byPath).toContain('"name"'); // Resolved NewPet requestBody schema!
    expect(byPath).toContain('The request was malformed'); // Resolved 400 $ref response

    const byOpId = text(await handlers.callTool('get_endpoint_details', { operationId: 'getPetById' }));
    expect(byOpId).toContain('GET /pets/{petId}');
    expect(byOpId).toContain('petId');
  });

  it('get_endpoint_details throws for an unknown endpoint', async () => {
    await expect(handlers.callTool('get_endpoint_details', { method: 'GET', path: '/nope' })).rejects.toThrow(
      /not found/
    );
  });

  it('generate_code_examples produces schema-aware snippets in curl, js, ts, python, go, httpie', async () => {
    for (const language of ['curl', 'javascript', 'typescript', 'python', 'go', 'httpie']) {
      const out = text(
        await handlers.callTool('generate_code_examples', { method: 'POST', path: '/pets', language })
      );
      expect(out).toContain('https://api.petstore.example.com/v2/pets');
    }
  });

  it('get_api_analytics returns cached distributions without NaN', async () => {
    const out = text(await handlers.callTool('get_api_analytics', { includeDistributions: true }));
    expect(out).toContain('Method Distribution');
    expect(out).toContain('Security Schemes:');
    expect(out).not.toMatch(/NaN/);
  });

  it('validate_api_design returns quality score and structured JSON or markdown diagnostics', async () => {
    const md = text(await handlers.callTool('validate_api_design', { focus: 'all' }));
    expect(md).toContain('Quality Score:');
    expect(md).toContain('deprecated');

    const jsonOut = JSON.parse(
      text(await handlers.callTool('validate_api_design', { focus: 'all', format: 'json' }))
    );
    expect(jsonOut.score).toBeGreaterThan(0);
    expect(Array.isArray(jsonOut.diagnostics)).toBe(true);
  });

  it('export_documentation supports markdown, json, summary, tag filter, and pagination', async () => {
    const md = text(await handlers.callTool('export_documentation', { format: 'markdown', tags: ['pets'] }));
    expect(md).toContain('### GET /pets');
    expect(md).not.toContain('### POST /orders');

    const json = JSON.parse(text(await handlers.callTool('export_documentation', { format: 'json', limit: 3 })));
    expect(json.endpoints).toHaveLength(3);
    expect(json.pagination.total).toBe(6);
    expect(json.pagination.hasMore).toBe(true);

    const summary = text(await handlers.callTool('export_documentation', { format: 'summary' }));
    expect(summary).toContain('API Summary');
  });

  it('search_request_body_properties finds nested & response properties and blocks ReDoS patterns', async () => {
    const qty = JSON.parse(
      text(await handlers.callTool('search_request_body_properties', { propertyName: 'quantity' }))
    );
    expect(qty.totalMatches).toBeGreaterThan(0);

    const city = JSON.parse(
      text(await handlers.callTool('search_request_body_properties', { propertyName: 'city' }))
    );
    expect(city.totalMatches).toBeGreaterThan(0);

    // includeResponses finds User.email in GET /users 200 response
    const respEmail = JSON.parse(
      text(
        await handlers.callTool('search_request_body_properties', {
          propertyName: 'email',
          includeResponses: true,
        })
      )
    );
    expect(respEmail.totalMatches).toBeGreaterThan(0);

    // Unsafe ReDoS pattern rejected
    await expect(
      handlers.callTool('search_request_body_properties', { schemaPattern: '(a+)+$' })
    ).rejects.toThrow(/Unsafe regex/);
  });

  it('generate_typescript_types emits valid TS interfaces and optional Zod schemas', async () => {
    const out = text(await handlers.callTool('generate_typescript_types', { schemaName: 'Pet', includeZod: true }));
    expect(out).toContain('export interface Pet');
    expect(out).toContain("'available'");
    expect(out).toContain('export const PetSchema = z.object(');
  });

  it('find_schema_dependencies traces Pet -> Category and lists referencing endpoints', async () => {
    const parsed = JSON.parse(
      text(await handlers.callTool('find_schema_dependencies', { schemaName: 'Pet', direction: 'both' }))
    );
    expect(parsed.schema).toBe('Pet');
    expect(parsed.dependencies).toContain('Category');
    expect(parsed.usedByEndpoints).toContain('GET /pets');
  });

  it('protects against prototype pollution schema names (constructor / toString)', async () => {
    const res = await handlers.callTool('find_schema_dependencies', { schemaName: 'constructor' });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain('not found');

    const res2 = await handlers.callTool('get_schema_details', { schemaName: 'toString' });
    expect(res2.isError).toBe(true);
  });

  it('validate_request_examples catches the bad order example', async () => {
    const parsed = JSON.parse(text(await handlers.callTool('validate_request_examples', {})));
    expect(parsed.totalIssues).toBeGreaterThan(0);
    expect(JSON.stringify(parsed.results)).toMatch(/Type mismatch/);
  });

  it('extract_auth_patterns enumerates schemes, global inheritance, and unused scopes', async () => {
    const parsed = JSON.parse(
      text(await handlers.callTool('extract_auth_patterns', { includeEndpointMapping: true, analyzeScopes: true }))
    );
    const schemeNames = parsed.securitySchemes.map((s: any) => s.name);
    expect(schemeNames).toEqual(expect.arrayContaining(['bearerAuth', 'apiKey', 'oauth2']));
    expect(parsed.scopeAnalysis.unusedScopes).toContain('admin:all');
    expect(parsed.summary.securedEndpoints).toBe(6);
  });

  it('generate_mock_data supports seeded deterministic schema & endpoint response mocks', async () => {
    const m1 = JSON.parse(
      text(await handlers.callTool('generate_mock_data', { schemaName: 'Pet', count: 2, seed: 99 }))
    );
    const m2 = JSON.parse(
      text(await handlers.callTool('generate_mock_data', { schemaName: 'Pet', count: 2, seed: 99 }))
    );
    expect(m1).toEqual(m2);
    expect(m1).toHaveLength(2);
    expect(m1[0]).toHaveProperty('id');
    expect(m1[0]).toHaveProperty('name');

    const respMock = JSON.parse(
      text(
        await handlers.callTool('generate_mock_data', {
          endpoint: 'GET:/pets/{petId}',
          target: 'response',
          statusCode: '200',
          count: 1,
          seed: 7,
        })
      )
    );
    expect(respMock[0]).toHaveProperty('name');
  });

  it('find_unused_schemas reports the orphaned LegacyAudit schema', async () => {
    const parsed = JSON.parse(
      text(await handlers.callTool('find_unused_schemas', { includeIndirectReferences: true }))
    );
    expect(parsed.unusedSchemas).toContain('LegacyAudit');
    expect(parsed.usedSchemas).toContain('Pet');
  });

  it('analyze_schema_evolution assesses single schema and paginated all-schema report', async () => {
    const single = JSON.parse(
      text(await handlers.callTool('analyze_schema_evolution', { schemaName: 'Pet' }))
    );
    expect(single.schemaName).toBe('Pet');
    expect(single.blastRadius.endpointsUsingSchema).toBeGreaterThan(0);

    const all = JSON.parse(text(await handlers.callTool('analyze_schema_evolution', { limit: 3 })));
    expect(all.overallAnalysis.totalSchemas).toBe(7);
    expect(all.schemaAnalyses).toHaveLength(3);
    expect(all.overallAnalysis.hasMore).toBe(true);
  });

  it('get_schema_details returns dereferenced schema, deps, TS type, and mock', async () => {
    const details = JSON.parse(text(await handlers.callTool('get_schema_details', { schemaName: 'Pet' })));
    expect(details.schemaName).toBe('Pet');
    expect(details.dependencies).toContain('Category');
    expect(details.typescript).toContain('export interface Pet');
    expect(details.sampleMock).toHaveProperty('name');
  });

  it('get_endpoint_bundle returns one-shot AI context bundle with types, contract, and snippet', async () => {
    const bundle = JSON.parse(
      text(
        await handlers.callTool('get_endpoint_bundle', {
          operationId: 'createPet',
          language: 'typescript',
          includeZod: true,
        })
      )
    );
    expect(bundle.endpoint.method).toBe('POST');
    expect(bundle.endpoint.path).toBe('/pets');
    expect(bundle.requestBody.sample).toHaveProperty('name');
    expect(bundle.types).toContain('export interface NewPet');
    expect(bundle.types).toContain('NewPetSchema');
    expect(bundle.codeExample.code).toContain('https://api.petstore.example.com/v2/pets');
  });

  it('list_specs & diff_specs manage multiple specs and detect breaking changes', async () => {
    const v2Obj = JSON.parse(specJson);
    v2Obj.info.version = '3.0.0';
    delete v2Obj.paths['/users'];

    await handlers.callTool('load_openapi_spec', {
      source: JSON.stringify(v2Obj),
      sourceType: 'text',
      specId: 'v3',
    });

    const listed = JSON.parse(text(await handlers.callTool('list_specs', { action: 'list' })));
    expect(listed.specs).toHaveLength(2);
    expect(listed.activeSpecId).toBe('v3');

    const diff = JSON.parse(
      text(await handlers.callTool('diff_specs', { baseSpecId: 'default', targetSpecId: 'v3' }))
    );
    expect(diff.recommendedBump).toBe('major');
    expect(diff.summary.endpointsRemoved).toBe(1);

    // Switch back to default and remove v3
    await handlers.callTool('list_specs', { action: 'switch', specId: 'default' });
    await handlers.callTool('list_specs', { action: 'remove', specId: 'v3' });
    const after = JSON.parse(text(await handlers.callTool('list_specs', { action: 'list' })));
    expect(after.specs).toHaveLength(1);
    expect(after.activeSpecId).toBe('default');
  });

  it('rejects an unknown tool name', async () => {
    await expect(handlers.callTool('does_not_exist', {})).rejects.toThrow(/Unknown tool/);
  });
});

describe('OpenAPIToolHandlers edge cases (no spec & empty spec)', () => {
  it('handles missing spec clearly', async () => {
    const handlers = new OpenAPIToolHandlers();
    await expect(handlers.callTool('get_api_overview', {})).rejects.toThrow(/No OpenAPI specification loaded/);
    const res = await handlers.callTool('find_unused_schemas', {});
    expect(res.isError).toBe(true);
  });

  it('stays NaN-free with zero endpoints', async () => {
    const emptySpec = JSON.stringify({
      openapi: '3.0.0',
      info: { title: 'Empty', version: '1.0.0' },
      paths: {},
    });
    const handlers = new OpenAPIToolHandlers();
    await handlers.callTool('load_openapi_spec', { source: emptySpec });

    expect(text(await handlers.callTool('get_api_overview', {}))).not.toMatch(/NaN/);
    expect(text(await handlers.callTool('get_api_analytics', {}))).not.toMatch(/NaN/);
    expect(text(await handlers.callTool('validate_api_design', { focus: 'all' }))).not.toMatch(/NaN/);
  });
});
