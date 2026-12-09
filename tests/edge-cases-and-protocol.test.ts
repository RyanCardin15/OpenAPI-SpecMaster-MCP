import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { parseOpenAPIText } from '../src/core/parser.js';
import {
  RefResolver,
  decodeJsonPointerSegment,
  encodeJsonPointerSegment,
  extractSchemaNameFromRef,
  isReference,
  normalizeSchemaTypes,
} from '../src/core/ref-resolver.js';
import { SpecIndex } from '../src/core/spec-index.js';
import { SpecStore } from '../src/core/spec-store.js';
import { validateApiSpec } from '../src/analysis/validator.js';
import { validateSpecExamples, validateValueAgainstSchema } from '../src/analysis/example-validator.js';
import { diffSpecs } from '../src/analysis/diff.js';
import {
  generateCodeExample,
  generateMockValue,
  generateTypeScriptTypes,
  resolveBaseUrl,
  schemaToTypeScriptInline,
  schemaToZodInline,
} from '../src/analysis/codegen.js';
import { analyzeAuthPatterns } from '../src/analysis/auth.js';
import {
  completeResourceArgument,
  listResourceTemplates,
  listResources,
  readResource,
} from '../src/mcp/resources.js';
import { getPrompt, listPrompts } from '../src/mcp/prompts.js';
import { generateAnalytics } from '../src/utils/analytics.js';
import { isCloudMetadataOrLinkLocalIp, isLoopbackIp, isPrivateLanIp } from '../src/security/ssrf.js';
import { isLoopbackBindHost, ownHas } from '../src/security/http-guard.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const petstoreJson = readFileSync(join(__dirname, 'fixtures', 'openapi.json'), 'utf-8');

describe('RefResolver & JSON Pointer utilities', () => {
  it('encodes and decodes RFC 6901 JSON pointer segments accurately', () => {
    expect(encodeJsonPointerSegment('a/b~c')).toBe('a~1b~0c');
    expect(decodeJsonPointerSegment('a~1b~0c')).toBe('a/b~c');
    expect(decodeJsonPointerSegment('hello%20world')).toBe('hello world');
    expect(decodeJsonPointerSegment('%ZZinvalid')).toBe('%ZZinvalid');
  });

  it('extracts schema names from component refs and rejects non-schema refs', () => {
    expect(extractSchemaNameFromRef('#/components/schemas/Pet')).toBe('Pet');
    expect(extractSchemaNameFromRef('#/components/schemas/My~1Type')).toBe('My/Type');
    expect(extractSchemaNameFromRef('#/components/schemas/Pet/properties/id')).toBe('Pet');
    expect(extractSchemaNameFromRef('#/components/responses/NotFound')).toBeNull();
  });

  it('identifies Reference objects strictly', () => {
    expect(isReference({ $ref: '#/components/schemas/Pet' })).toBe(true);
    expect(isReference({ type: 'string' })).toBe(false);
    expect(isReference(null)).toBe(false);
    expect(isReference(['$ref'])).toBe(false);
  });

  it('resolves chained $refs and detects broken refs and maxDepth truncation', () => {
    const spec = parseOpenAPIText(
      JSON.stringify({
        openapi: '3.0.3',
        info: { title: 'Chain', version: '1.0.0' },
        paths: {
          '/x': {
            get: {
              responses: {
                '200': {
                  description: 'ok',
                  content: { 'application/json': { schema: { $ref: '#/components/schemas/Missing' } } },
                },
              },
            },
          },
        },
        components: {
          schemas: {
            Alias1: { $ref: '#/components/schemas/Alias2' },
            Alias2: { type: 'object', properties: { nested: { $ref: '#/components/schemas/Leaf' } } },
            Leaf: { type: 'string' },
          },
        },
      })
    );
    const resolver = new RefResolver(spec);
    const resolved = resolver.resolve<any>({ $ref: '#/components/schemas/Alias1' });
    expect(resolved.type).toBe('object');
    expect(resolver.resolvePointer('#')).toBe(spec);
    expect(resolver.resolvePointer('external.yaml#/Foo')).toBeUndefined();
    expect(resolver.findBrokenRefs()).toHaveLength(1);
    expect(resolver.findBrokenRefs()[0].ref).toBe('#/components/schemas/Missing');

    const depth1 = resolver.dereferenceSchema({ $ref: '#/components/schemas/Alias1' }, { maxDepth: 1 }) as any;
    expect(depth1.$truncated).toBe(true);
    const depth2 = resolver.dereferenceSchema({ $ref: '#/components/schemas/Alias1' }, { maxDepth: 2 }) as any;
    expect(depth2.properties.nested.$truncated).toBe(true);
  });

  it('normalizes OpenAPI 3.0 nullable and 3.1 type arrays and infers implicit object/array types', () => {
    expect(normalizeSchemaTypes({ type: 'string', nullable: true })).toEqual({
      types: ['string'],
      primaryType: 'string',
      nullable: true,
    });
    expect(normalizeSchemaTypes({ type: ['integer', 'null'] })).toEqual({
      types: ['integer'],
      primaryType: 'integer',
      nullable: true,
    });
    expect(normalizeSchemaTypes({ type: 'null' })).toEqual({
      types: [],
      primaryType: undefined,
      nullable: true,
    });
    expect(normalizeSchemaTypes({ properties: { a: { type: 'string' } } })).toEqual({
      types: ['object'],
      primaryType: 'object',
      nullable: false,
    });
    expect(normalizeSchemaTypes({ items: { type: 'string' } })).toEqual({
      types: ['array'],
      primaryType: 'array',
      nullable: false,
    });
  });
});

describe('Parser edge cases (Swagger 2.0, OAS 3.1, PathItem $ref, Version Errors)', () => {
  it('rejects unsupported OpenAPI major versions (e.g. 4.0.0)', () => {
    expect(() =>
      parseOpenAPIText(JSON.stringify({ openapi: '4.0.0', info: { title: 'X', version: '1' }, paths: {} }))
    ).toThrow(/Unsupported OpenAPI version/);
  });

  it('defaults missing info title/version and supports OpenAPI 3.1 webhooks-only specs', () => {
    const spec = parseOpenAPIText(
      JSON.stringify({
        openapi: '3.1.0',
        info: {},
        webhooks: {
          ping: { post: { responses: { '200': { description: 'ok' } } } },
        },
      })
    );
    expect(spec.info.title).toBe('Untitled API');
    expect(spec.info.version).toBe('1.0.0');
    expect(spec.paths).toEqual({});
    const idx = new SpecIndex(spec);
    expect(idx.analytics.totalWebhooks).toBe(1);
  });

  it('converts Swagger 2.0 urlencoded formData, implicit/password/application oauth2 flows, and response headers', () => {
    const swagger2 = {
      swagger: '2.0',
      info: { title: 'S2 Edge', version: '1.0' },
      securityDefinitions: {
        imp: { type: 'oauth2', flow: 'implicit', authorizationUrl: 'https://a/auth', scopes: { r: 'read' } },
        pwd: { type: 'oauth2', flow: 'password', tokenUrl: 'https://a/tok', scopes: { w: 'write' } },
        app: { type: 'oauth2', flow: 'application', tokenUrl: 'https://a/tok', scopes: {} },
      },
      paths: {
        '/form': {
          post: {
            parameters: [
              { name: 'username', in: 'formData', type: 'string', required: true },
              { name: 'remember', in: 'formData', type: 'boolean' },
            ],
            responses: {
              '200': {
                description: 'ok',
                headers: { 'X-Rate-Limit': { type: 'integer', description: 'Calls per hour' } },
              },
            },
          },
        },
      },
    };
    const spec = parseOpenAPIText(JSON.stringify(swagger2));
    expect((spec.components?.securitySchemes?.imp as any).flows.implicit).toBeDefined();
    expect((spec.components?.securitySchemes?.pwd as any).flows.password).toBeDefined();
    expect((spec.components?.securitySchemes?.app as any).flows.clientCredentials).toBeDefined();
    const ep = new SpecIndex(spec).getEndpoint('POST', '/form')!;
    expect(ep.requestBody?.content['application/x-www-form-urlencoded']).toBeDefined();
    expect(ep.responses['200'].headers?.['X-Rate-Limit']).toBeDefined();
  });

  it('resolves PathItem $ref from components.pathItems (OpenAPI 3.1)', () => {
    const spec = parseOpenAPIText(
      JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'PathItem Ref', version: '1.0' },
        paths: {
          '/shared': { $ref: '#/components/pathItems/SharedItem' },
        },
        components: {
          pathItems: {
            SharedItem: {
              get: { operationId: 'getShared', responses: { '200': { description: 'ok' } } },
            },
          },
        },
      })
    );
    const idx = new SpecIndex(spec);
    expect(idx.getEndpoint('GET', '/shared')?.operationId).toBe('getShared');
  });
});

describe('Example Validator edge cases', () => {
  const dummyIndex = new SpecIndex(parseOpenAPIText(petstoreJson));

  it('validates const, enum, pattern, minLength, maxLength, multipleOf, exclusiveMin/Max', () => {
    expect(validateValueAgainstSchema('foo', { const: 'bar' }, dummyIndex, 'x')).toHaveLength(1);
    expect(validateValueAgainstSchema('bar', { const: 'bar' }, dummyIndex, 'x')).toHaveLength(0);
    expect(validateValueAgainstSchema('c', { type: 'string', enum: ['a', 'b'] }, dummyIndex, 'x')).toHaveLength(1);
    expect(validateValueAgainstSchema('ab', { type: 'string', minLength: 3 }, dummyIndex, 'x')).toHaveLength(1);
    expect(validateValueAgainstSchema('abcd', { type: 'string', maxLength: 3 }, dummyIndex, 'x')).toHaveLength(1);
    expect(validateValueAgainstSchema('abc', { type: 'string', pattern: '^\\d+$' }, dummyIndex, 'x')).toHaveLength(1);
    expect(validateValueAgainstSchema(5, { type: 'number', multipleOf: 2 }, dummyIndex, 'x')).toHaveLength(1);
    expect(validateValueAgainstSchema(10, { type: 'number', exclusiveMaximum: 10 }, dummyIndex, 'x')).toHaveLength(1);
    expect(validateValueAgainstSchema(0, { type: 'number', exclusiveMinimum: 0 }, dummyIndex, 'x')).toHaveLength(1);
    expect(
      validateValueAgainstSchema(0, { type: 'number', minimum: 0, exclusiveMinimum: true }, dummyIndex, 'x')
    ).toHaveLength(1);
  });

  it('validates formats: uuid, date, date-time, uri, ipv4', () => {
    expect(validateValueAgainstSchema('not-uuid', { type: 'string', format: 'uuid' }, dummyIndex, 'x')).toHaveLength(1);
    expect(
      validateValueAgainstSchema('550e8400-e29b-41d4-a716-446655440000', { type: 'string', format: 'uuid' }, dummyIndex, 'x')
    ).toHaveLength(0);
    expect(validateValueAgainstSchema('bad-date', { type: 'string', format: 'date' }, dummyIndex, 'x')).toHaveLength(1);
    expect(validateValueAgainstSchema('2026-05-01', { type: 'string', format: 'date' }, dummyIndex, 'x')).toHaveLength(0);
    expect(validateValueAgainstSchema('not-url', { type: 'string', format: 'uri' }, dummyIndex, 'x')).toHaveLength(1);
    expect(validateValueAgainstSchema('https://a.com', { type: 'string', format: 'uri' }, dummyIndex, 'x')).toHaveLength(0);
    expect(validateValueAgainstSchema('999.1.1.1', { type: 'string', format: 'ipv4' }, dummyIndex, 'x')).toHaveLength(1);
    expect(validateValueAgainstSchema('192.0.2.1', { type: 'string', format: 'ipv4' }, dummyIndex, 'x')).toHaveLength(0);
  });

  it('validates allOf, oneOf, anyOf, array minItems/maxItems/uniqueItems, and additionalProperties', () => {
    const allOfSchema = {
      allOf: [
        { type: 'object', required: ['a'], properties: { a: { type: 'string' } } },
        { type: 'object', required: ['b'], properties: { b: { type: 'number' } } },
      ],
    };
    expect(validateValueAgainstSchema({ a: 'ok' }, allOfSchema, dummyIndex, 'x')).toHaveLength(1);
    expect(validateValueAgainstSchema({ a: 'ok', b: 1 }, allOfSchema, dummyIndex, 'x')).toHaveLength(0);

    const oneOfSchema = { oneOf: [{ type: 'string' }, { type: 'number' }] };
    expect(validateValueAgainstSchema(true, oneOfSchema, dummyIndex, 'x')).toHaveLength(1);
    expect(validateValueAgainstSchema(42, oneOfSchema, dummyIndex, 'x')).toHaveLength(0);

    const anyOfSchema = { anyOf: [{ type: 'string' }, { type: 'boolean' }] };
    expect(validateValueAgainstSchema(123, anyOfSchema, dummyIndex, 'x')).toHaveLength(1);
    expect(validateValueAgainstSchema(false, anyOfSchema, dummyIndex, 'x')).toHaveLength(0);

    const arrSchema = { type: 'array', minItems: 2, maxItems: 3, uniqueItems: true, items: { type: 'integer' } };
    expect(validateValueAgainstSchema([1], arrSchema, dummyIndex, 'x')).toHaveLength(1);
    expect(validateValueAgainstSchema([1, 1], arrSchema, dummyIndex, 'x')).toHaveLength(1);
    expect(validateValueAgainstSchema([1, 2, 3, 4], arrSchema, dummyIndex, 'x')).toHaveLength(1);
    expect(validateValueAgainstSchema([1, 2], arrSchema, dummyIndex, 'x')).toHaveLength(0);

    const closedObj = { type: 'object', properties: { a: { type: 'string' } }, additionalProperties: false };
    expect(validateValueAgainstSchema({ a: 'hi', extra: 1 }, closedObj, dummyIndex, 'x')).toHaveLength(1);
  });

  it('validates parameter examples and response examples in validateSpecExamples', () => {
    const spec = parseOpenAPIText(
      JSON.stringify({
        openapi: '3.0.3',
        info: { title: 'Param Ex', version: '1' },
        paths: {
          '/t': {
            get: {
              parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer' }, example: 'wrong' }],
              responses: {
                '200': {
                  description: 'ok',
                  content: {
                    'application/json': {
                      schema: { type: 'object', required: ['id'], properties: { id: { type: 'integer' } } },
                      example: { id: 'not-int' },
                    },
                  },
                },
              },
            },
          },
        },
      })
    );
    const report = validateSpecExamples(new SpecIndex(spec));
    expect(report.examplesChecked).toBe(2);
    expect(report.totalIssues).toBe(2);
  });
});

describe('Diff Engine edge cases', () => {
  it('detects newly required requestBody, removed response 200, security tightening, and deprecation', () => {
    const base = new SpecIndex(
      parseOpenAPIText(
        JSON.stringify({
          openapi: '3.0.3',
          info: { title: 'DiffBase', version: '1.0.0' },
          paths: {
            '/a': {
              post: {
                requestBody: { required: false, content: { 'application/json': { schema: { type: 'object' } } } },
                responses: { '200': { description: 'ok' } },
              },
            },
          },
        })
      )
    );
    const target = new SpecIndex(
      parseOpenAPIText(
        JSON.stringify({
          openapi: '3.0.3',
          info: { title: 'DiffBase', version: '2.0.0' },
          security: [{ bearerAuth: [] }],
          paths: {
            '/a': {
              post: {
                deprecated: true,
                requestBody: { required: true, content: { 'application/json': { schema: { type: 'object' } } } },
                responses: { '201': { description: 'created' } },
              },
            },
          },
        })
      )
    );

    const report = diffSpecs(base, target);
    expect(report.recommendedBump).toBe('major');
    expect(report.breakingChanges.some((c) => c.message.includes('Request body became required'))).toBe(true);
    expect(report.breakingChanges.some((c) => c.message.includes('Response status 200 was removed'))).toBe(true);
    expect(report.breakingChanges.some((c) => c.category === 'security')).toBe(true);
    expect(report.nonBreakingChanges.some((c) => c.changeType === 'deprecated')).toBe(true);
  });

  it('recommends patch bump for deprecation-only changes', () => {
    const base = new SpecIndex(
      parseOpenAPIText(
        JSON.stringify({
          openapi: '3.0.3',
          info: { title: 'PatchTest', version: '1.0.0' },
          paths: { '/a': { get: { responses: { '200': { description: 'ok' } } } } },
        })
      )
    );
    const target = new SpecIndex(
      parseOpenAPIText(
        JSON.stringify({
          openapi: '3.0.3',
          info: { title: 'PatchTest', version: '1.0.1' },
          paths: { '/a': { get: { deprecated: true, responses: { '200': { description: 'ok' } } } } },
        })
      )
    );
    expect(diffSpecs(base, target).recommendedBump).toBe('patch');
  });
});

describe('Codegen, Server Variables, Zod, Validators & Auth edge cases', () => {
  it('substitutes OpenAPI server URL variables with defaults', () => {
    const idx = new SpecIndex(
      parseOpenAPIText(
        JSON.stringify({
          openapi: '3.0.3',
          info: { title: 'Vars', version: '1' },
          servers: [
            {
              url: 'https://{env}.api.example.com/{ver}/',
              variables: { env: { default: 'staging' }, ver: { default: 'v3' } },
            },
          ],
          paths: {},
        })
      )
    );
    expect(resolveBaseUrl(idx)).toBe('https://staging.api.example.com/v3');
  });

  it('generates TypeScript intersections, unions, readOnly, class-validator decorators, and Zod schemas', () => {
    const idx = new SpecIndex(
      parseOpenAPIText(
        JSON.stringify({
          openapi: '3.0.3',
          info: { title: 'Types', version: '1' },
          paths: {},
          components: {
            schemas: {
              Base: { type: 'object', properties: { id: { type: 'string', readOnly: true, format: 'uuid' } }, required: ['id'] },
              Union: { oneOf: [{ type: 'string' }, { type: 'integer' }] },
              Combined: { allOf: [{ $ref: '#/components/schemas/Base' }, { type: 'object', properties: { tag: { type: 'string' } } }] },
              Dict: { type: 'object', additionalProperties: { type: 'number' } },
            },
          },
        })
      )
    );
    expect(schemaToTypeScriptInline(idx.getSchema('Union'), idx)).toBe('string | number');
    expect(schemaToTypeScriptInline(idx.getSchema('Dict'), idx)).toBe('Record<string, number>');
    expect(schemaToZodInline(idx.getSchema('Union'), idx)).toBe('z.union([z.string(), z.number().int()])');

    const withDec = generateTypeScriptTypes(idx, {
      schemaName: 'Base',
      addValidation: true,
      includeRequestBodies: false,
      includeResponses: false,
    });
    expect(withDec.code).toContain('@IsDefined()');
    expect(withDec.code).toContain('@IsUUID()');
    expect(withDec.code).toContain('readonly id: string;');

    const combined = generateTypeScriptTypes(idx, {
      schemaName: 'Combined',
      includeRequestBodies: false,
      includeResponses: false,
    });
    expect(combined.code).toContain('export type Combined = Base &');
  });

  it('generates mock data for allOf, oneOf, const, formats, and apiKey/basic auth code examples', () => {
    const idx = new SpecIndex(
      parseOpenAPIText(
        JSON.stringify({
          openapi: '3.0.3',
          info: { title: 'AuthEx', version: '1' },
          servers: [{ url: 'https://api.test.dev' }],
          paths: {
            '/key': {
              get: {
                security: [{ apiKeyQuery: [] }],
                responses: { '200': { description: 'ok' } },
              },
            },
            '/basic': {
              get: {
                security: [{ basicAuth: [] }],
                responses: { '200': { description: 'ok' } },
              },
            },
          },
          components: {
            securitySchemes: {
              apiKeyQuery: { type: 'apiKey', name: 'api_key', in: 'query' },
              basicAuth: { type: 'http', scheme: 'basic' },
            },
            schemas: {
              Merged: {
                allOf: [
                  { type: 'object', required: ['a'], properties: { a: { const: 'fixed' } } },
                  { type: 'object', required: ['b'], properties: { b: { type: 'string', format: 'ipv4' } } },
                ],
              },
            },
          },
        })
      )
    );

    const mock = generateMockValue(idx.getSchema('Merged'), idx, { seed: 1 }) as any;
    expect(mock).toEqual({ a: 'fixed', b: '192.0.2.1' });

    const keyCurl = generateCodeExample(idx.getEndpoint('GET', '/key')!, idx, 'curl');
    expect(keyCurl).toContain('api_key=YOUR_API_KEY');

    const basicCurl = generateCodeExample(idx.getEndpoint('GET', '/basic')!, idx, 'curl');
    expect(basicCurl).toContain('Authorization: Basic');

    const authReport = analyzeAuthPatterns(idx);
    expect(authReport.recommendations.some((r) => r.includes('query strings'))).toBe(true);
  });
});

describe('MCP Resources, Prompts, Completions & Analytics Helpers', () => {
  it('lists and reads all static resources and URI templates and rejects unknown URIs', () => {
    const store = new SpecStore();
    expect(listResources(store)).toHaveLength(5);
    expect(listResourceTemplates()).toHaveLength(3);
    expect(() => readResource(store, 'openapi://spec/overview')).toThrow(/No OpenAPI specification/);

    store.loadFromText(petstoreJson);
    expect(JSON.parse(readResource(store, 'openapi://spec/overview').contents[0].text).info.title).toBe(
      'Pet Store Master API'
    );
    expect(JSON.parse(readResource(store, 'openapi://spec/endpoints').contents[0].text).total).toBe(6);
    expect(JSON.parse(readResource(store, 'openapi://spec/schemas').contents[0].text).total).toBe(7);
    expect(JSON.parse(readResource(store, 'openapi://spec/security').contents[0].text).securitySchemes).toHaveLength(3);
    expect(JSON.parse(readResource(store, 'openapi://spec/raw').contents[0].text).openapi).toBe('3.0.3');
    expect(JSON.parse(readResource(store, 'openapi://spec/tags/pets').contents[0].text).total).toBe(4);
    expect(() => readResource(store, 'openapi://spec/schemas/Nope')).toThrow(/not found/);
    expect(() => readResource(store, 'openapi://spec/endpoints/nope')).toThrow(/not found/);
    expect(() => readResource(store, 'openapi://spec/invalid')).toThrow(/Unknown resource/);

    expect(completeResourceArgument(store, 'schemaName', 'Ca')).toEqual(['Category']);
    expect(completeResourceArgument(store, 'tag', 'pe')).toEqual(['pets']);
    expect(completeResourceArgument(store, 'operationId', 'create')).toEqual(['createPet', 'createOrder']);
    expect(completeResourceArgument(store, 'unknown', '')).toEqual([]);
    store.dispose();
  });

  it('lists and renders all 4 MCP prompts and validates missing specs/prompts', () => {
    const store = new SpecStore();
    expect(listPrompts()).toHaveLength(4);
    expect(() => getPrompt(store, 'design-review')).toThrow(/No OpenAPI specification/);

    store.loadFromText(petstoreJson, { specId: 'v1' });
    store.loadFromText(petstoreJson, { specId: 'v2' });

    expect(getPrompt(store, 'api-security-audit').messages[0].content.text).toContain('Pet Store Master API');
    expect(getPrompt(store, 'design-review', { focus: 'design' }).messages[0].content.text).toContain('design');
    expect(
      getPrompt(store, 'review-breaking-changes', { baseSpecId: 'v1', targetSpecId: 'v2' }).messages[0].content.text
    ).toContain('"recommendedBump": "none"');
    expect(() => getPrompt(store, 'unknown-prompt')).toThrow(/Unknown prompt/);
    store.dispose();
  });

  it('generates analytics via backward-compatible helper and validates security helpers', () => {
    const spec = parseOpenAPIText(petstoreJson);
    const idx = new SpecIndex(spec);
    const analytics = generateAnalytics(idx.endpoints, spec);
    expect(analytics.totalEndpoints).toBe(6);
    expect(analytics.totalSchemas).toBe(7);
    expect(analytics.securedEndpointCount).toBe(6);

    expect(isCloudMetadataOrLinkLocalIp('100.100.100.200')).toBe(true);
    expect(isCloudMetadataOrLinkLocalIp('8.8.8.8')).toBe(false);
    expect(isLoopbackIp('0.0.0.0')).toBe(true);
    expect(isPrivateLanIp('100.64.0.1')).toBe(true);
    expect(isLoopbackBindHost('127.0.0.1')).toBe(true);
    expect(isLoopbackBindHost('0.0.0.0')).toBe(false);
    expect(ownHas({ a: 1 }, 'a')).toBe(true);
    expect(ownHas({ a: 1 }, 'toString')).toBe(false);
  });

  it('detects unpaginated array GET endpoints and undefined security schemes in linter', () => {
    const spec = parseOpenAPIText(
      JSON.stringify({
        openapi: '3.0.3',
        info: { title: 'LintEdge', version: '1' },
        paths: {
          '/all-items': {
            get: {
              security: [{ ghostAuth: [] }],
              responses: {
                '200': {
                  description: 'All',
                  content: { 'application/json': { schema: { type: 'array', items: { type: 'string' } } } },
                },
              },
            },
          },
        },
      })
    );
    const report = validateApiSpec(new SpecIndex(spec), 'all');
    const rules = report.diagnostics.map((d) => d.ruleId);
    expect(rules).toContain('collection-pagination');
    expect(rules).toContain('security-scheme-exists');
  });
});
