import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { parseOpenAPIText } from '../src/core/parser.js';
import { SpecIndex } from '../src/core/spec-index.js';
import { validateApiSpec } from '../src/analysis/validator.js';
import { validateSpecExamples } from '../src/analysis/example-validator.js';
import { diffSpecs } from '../src/analysis/diff.js';
import { generateCodeExample, generateMockValue, generateTypeScriptTypes } from '../src/analysis/codegen.js';
import { analyzeAuthPatterns } from '../src/analysis/auth.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const petstoreJson = readFileSync(join(__dirname, 'fixtures', 'openapi.json'), 'utf-8');

describe('OpenAPI Linter (validateApiSpec)', () => {
  it('catches broken $refs, duplicate operationIds, missing path params, insecure HTTP servers, and GET requestBody', () => {
    const badSpec = parseOpenAPIText(
      JSON.stringify({
        openapi: '3.0.3',
        info: { title: 'Flawed API', version: '1.0.0' },
        servers: [{ url: 'http://api.prod.example.com' }],
        paths: {
          '/items/{itemId}/': {
            get: {
              operationId: 'dupOp',
              requestBody: { content: { 'application/json': { schema: { type: 'object' } } } },
              responses: {
                '200': {
                  description: 'ok',
                  content: { 'application/json': { schema: { $ref: '#/components/schemas/DoesNotExist' } } },
                },
              },
            },
            post: {
              operationId: 'dupOp',
              parameters: [{ name: 'itemId', in: 'path', required: false, schema: { type: 'string' } }],
              responses: { '201': { description: 'created' } },
            },
          },
        },
      })
    );

    const report = validateApiSpec(new SpecIndex(badSpec), 'all');
    const ruleIds = report.diagnostics.map((d) => d.ruleId);
    expect(ruleIds).toContain('no-broken-refs');
    expect(ruleIds).toContain('operation-operationId-unique');
    expect(ruleIds).toContain('path-params-defined');
    expect(ruleIds).toContain('path-params-required');
    expect(ruleIds).toContain('server-https');
    expect(ruleIds).toContain('no-get-request-body');
    expect(ruleIds).toContain('path-no-trailing-slash');
    expect(ruleIds).toContain('mutating-endpoint-secured');
    expect(report.score).toBeLessThan(60);
  });

  it('respects global security inheritance (no false unsecured warnings)', () => {
    const index = new SpecIndex(parseOpenAPIText(petstoreJson));
    const report = validateApiSpec(index, 'security');
    expect(report.summary.securityCoveragePct).toBe(100);
    expect(report.diagnostics.some((d) => d.ruleId === 'mutating-endpoint-secured')).toBe(false);
  });
});

describe('Example Validator (validateSpecExamples)', () => {
  it('validates falsy values (0, false, ""), integers vs floats, formats, nullable, and plural examples map', () => {
    const spec = parseOpenAPIText(
      JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'Example Test', version: '1.0.0' },
        paths: {
          '/check': {
            post: {
              requestBody: {
                content: {
                  'application/json': {
                    schema: {
                      type: 'object',
                      required: ['count', 'active', 'email', 'note'],
                      properties: {
                        count: { type: 'integer', minimum: 1 },
                        active: { type: 'boolean' },
                        email: { type: 'string', format: 'email' },
                        note: { type: ['string', 'null'] },
                      },
                    },
                    examples: {
                      falsyInvalid: {
                        value: { count: 0, active: false, email: 'not-an-email', note: null },
                      },
                      floatInvalid: {
                        value: { count: 1.5, active: true, email: 'a@b.com', note: '' },
                      },
                      validNull: {
                        value: { count: 2, active: false, email: 'ok@example.com', note: null },
                      },
                    },
                  },
                },
              },
              responses: { '200': { description: 'ok' } },
            },
          },
        },
      })
    );

    const report = validateSpecExamples(new SpecIndex(spec), { strictMode: true });
    expect(report.examplesChecked).toBe(3);
    // falsyInvalid fails minimum (0 < 1) AND email format; floatInvalid fails integer type; validNull passes!
    expect(report.results).toHaveLength(2);
    const flat = JSON.stringify(report.results);
    expect(flat).toContain('violates minimum');
    expect(flat).toContain('not a valid email');
    expect(flat).toContain('float');
  });
});

describe('Spec Diff Engine (diffSpecs)', () => {
  it('classifies breaking changes as major bump and additive changes as minor bump', () => {
    const baseObj = JSON.parse(petstoreJson);
    const baseIndex = new SpecIndex(parseOpenAPIText(petstoreJson));

    // Non-breaking additive spec (minor bump)
    const additiveObj = structuredClone(baseObj);
    additiveObj.info.version = '2.2.0';
    additiveObj.paths['/health'] = {
      get: { summary: 'Health', responses: { '200': { description: 'ok' } } },
    };
    const minorDiff = diffSpecs(baseIndex, new SpecIndex(parseOpenAPIText(JSON.stringify(additiveObj))));
    expect(minorDiff.recommendedBump).toBe('minor');
    expect(minorDiff.summary.breakingCount).toBe(0);
    expect(minorDiff.summary.endpointsAdded).toBe(1);

    // Breaking spec: remove endpoint, remove enum value, make query param required
    const breakingObj = structuredClone(baseObj);
    breakingObj.info.version = '3.0.0';
    delete breakingObj.paths['/users'];
    breakingObj.paths['/pets'].get.parameters[0].required = true;
    breakingObj.components.schemas.Pet.properties.status.enum = ['available', 'pending']; // removed 'sold'

    const majorDiff = diffSpecs(baseIndex, new SpecIndex(parseOpenAPIText(JSON.stringify(breakingObj))));
    expect(majorDiff.recommendedBump).toBe('major');
    expect(majorDiff.summary.breakingCount).toBeGreaterThanOrEqual(3);
    expect(majorDiff.summary.endpointsRemoved).toBe(1);
    expect(majorDiff.breakingChanges.some((c) => c.message.includes('"sold"'))).toBe(true);
    expect(majorDiff.breakingChanges.some((c) => c.message.includes('became required'))).toBe(true);

    // Identical spec -> none
    const sameDiff = diffSpecs(baseIndex, baseIndex);
    expect(sameDiff.recommendedBump).toBe('none');
  });
});

describe('Codegen, TypeScript/Zod & Seeded Mocks', () => {
  it('generates schema-aware code examples across all 6 languages with server URL, auth, and body', () => {
    const index = new SpecIndex(parseOpenAPIText(petstoreJson));
    const createPet = index.getEndpoint('POST', '/pets')!;

    const curl = generateCodeExample(createPet, index, 'curl');
    expect(curl).toContain('https://api.petstore.example.com/v2/pets');
    expect(curl).toContain('Authorization: Bearer <YOUR_TOKEN>');
    expect(curl).toContain('"name"');

    const ts = generateCodeExample(createPet, index, 'typescript');
    expect(ts).toContain('type ApiResponse = Pet');
    expect(ts).toContain('satisfies RequestPayload');

    const py = generateCodeExample(createPet, index, 'python');
    expect(py).toContain('import requests');
    expect(py).toContain('timeout=30');

    const go = generateCodeExample(createPet, index, 'go');
    expect(go).toContain('http.NewRequest("POST"');

    const httpie = generateCodeExample(createPet, index, 'httpie');
    expect(httpie).toContain('http POST "https://api.petstore.example.com/v2/pets"');

    const js = generateCodeExample(createPet, index, 'javascript');
    expect(js).toContain('await fetch(');
  });

  it('generates valid TS types for enums, unions, nullable, quoted keys, and optional Zod schemas', () => {
    const spec = parseOpenAPIText(
      JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'TS Gen', version: '1.0.0' },
        paths: {},
        components: {
          schemas: {
            Status: { type: 'string', enum: ['open', 'closed'] },
            Payload: {
              type: 'object',
              required: ['content-type'],
              properties: {
                'content-type': { type: 'string' },
                nickname: { type: ['string', 'null'] },
                status: { $ref: '#/components/schemas/Status' },
              },
            },
          },
        },
      })
    );
    const index = new SpecIndex(spec);
    const out = generateTypeScriptTypes(index, {
      includeRequestBodies: false,
      includeResponses: false,
      exportFormat: 'merged',
      includeZod: true,
    });
    // Enum uses `export type`, NOT invalid `export interface Status 'open' | 'closed'`
    expect(out.code).toContain("export type Status = 'open' | 'closed';");
    expect(out.code).toContain('export interface Payload {');
    expect(out.code).toContain("'content-type': string;");
    expect(out.code).toContain('nickname?: string | null;');
    expect(out.code).toContain("import { z } from 'zod';");
    expect(out.code).toContain('export const PayloadSchema = z.object(');
  });

  it('generates deterministic seeded mocks and handles circular schemas safely', () => {
    const spec = parseOpenAPIText(
      JSON.stringify({
        openapi: '3.0.3',
        info: { title: 'Cyclic Mock', version: '1.0.0' },
        paths: {},
        components: {
          schemas: {
            Node: {
              type: 'object',
              required: ['id', 'email'],
              properties: {
                id: { type: 'integer', minimum: 10, maximum: 20 },
                email: { type: 'string', format: 'email' },
                next: { $ref: '#/components/schemas/Node' },
              },
            },
          },
        },
      })
    );
    const index = new SpecIndex(spec);
    const m1 = generateMockValue(index.getSchema('Node'), index, { seed: 12345 }) as any;
    const m2 = generateMockValue(index.getSchema('Node'), index, { seed: 12345 }) as any;
    expect(m1).toEqual(m2);
    expect(m1.id).toBeGreaterThanOrEqual(10);
    expect(m1.email).toContain('@example.com');
    // Cycle breaks cleanly without stack overflow (next is either null or terminates at next.next === null)
    expect(m1.next === null || m1.next.next === null).toBe(true);
  });

  it('analyzes auth patterns with global inheritance and unused OAuth scopes', () => {
    const index = new SpecIndex(parseOpenAPIText(petstoreJson));
    const report = analyzeAuthPatterns(index);
    expect(report.summary.securedEndpoints).toBe(6);
    expect(report.scopeAnalysis?.unusedScopes).toContain('admin:all');
  });
});
