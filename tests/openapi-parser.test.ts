import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { describe, it, expect } from 'vitest';
import yaml from 'js-yaml';
import { OpenAPIParser } from '../src/utils/openapi-parser.js';
import { parseOpenAPIText, extractEndpointsFromSpec } from '../src/core/parser.js';
import { RefResolver, decodeJsonPointerSegment } from '../src/core/ref-resolver.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const specJson = readFileSync(join(__dirname, 'fixtures', 'openapi.json'), 'utf-8');

describe('OpenAPIParser & core parser (2.0 / 3.0 / 3.1 / $ref)', () => {
  it('parses a JSON OpenAPI 3.0 document', async () => {
    const parser = new OpenAPIParser();
    const spec = await parser.parseFromText(specJson);
    expect(spec.openapi).toBe('3.0.3');
    expect(spec.info.title).toBe('Pet Store Master API');
    expect(Object.keys(spec.paths)).toContain('/pets');
  });

  it('parses the same document expressed as YAML', async () => {
    const parser = new OpenAPIParser();
    const asYaml = yaml.dump(JSON.parse(specJson));
    const spec = await parser.parseFromText(asYaml);
    expect(spec.info.title).toBe('Pet Store Master API');
    expect(spec.components?.schemas?.Pet).toBeDefined();
  });

  it('rejects invalid, empty, and non-object documents atomically without corrupting state', async () => {
    const parser = new OpenAPIParser();
    await parser.parseFromText(specJson);

    await expect(parser.parseFromText(':\n  - [invalid: {')).rejects.toThrow();
    await expect(parser.parseFromText('')).rejects.toThrow(/Empty/);
    await expect(parser.parseFromText('[1, 2, 3]')).rejects.toThrow(/root document must be an object/);
    await expect(parser.parseFromText(JSON.stringify({ info: { title: 'x' }, paths: {} }))).rejects.toThrow(
      /Missing openapi version/
    );

    // Previous valid spec remains intact!
    expect(parser.getSpec()?.info.title).toBe('Pet Store Master API');
  });

  it('extracts operations, parameters, responses, and inherits global security', async () => {
    const parser = new OpenAPIParser();
    await parser.parseFromText(specJson);
    const endpoints = parser.extractEndpoints();
    expect(endpoints).toHaveLength(6);

    const getPets = endpoints.find((e) => e.method === 'GET' && e.path === '/pets')!;
    // GET /pets has no operation-level security, so it inherits root `security: [{ bearerAuth: [] }]`
    expect(getPets.effectiveSecurity).toEqual([{ bearerAuth: [] }]);

    const del = endpoints.find((e) => e.method === 'DELETE')!;
    expect(del.deprecated).toBe(true);

    const getPet = endpoints.find((e) => e.method === 'GET' && e.path === '/pets/{petId}')!;
    expect(getPet.hasPathParams).toBe(true);
    expect(getPet.responses['404'].description).toBe('The requested resource was not found');
  });

  it('respects explicit operation security: [] opt-out from global security', () => {
    const spec = parseOpenAPIText(
      JSON.stringify({
        openapi: '3.0.3',
        info: { title: 'Auth Test', version: '1.0.0' },
        security: [{ bearerAuth: [] }],
        paths: {
          '/public': {
            get: {
              security: [],
              responses: { '200': { description: 'ok' } },
            },
          },
          '/private': {
            get: {
              responses: { '200': { description: 'ok' } },
            },
          },
        },
      })
    );
    const endpoints = extractEndpointsFromSpec(spec);
    const pub = endpoints.find((e) => e.path === '/public')!;
    const priv = endpoints.find((e) => e.path === '/private')!;
    expect(pub.effectiveSecurity).toEqual([]);
    expect(pub.securityOptOut).toBe(true);
    expect(priv.effectiveSecurity).toEqual([{ bearerAuth: [] }]);
    expect(priv.securityOptOut).toBe(false);
  });

  it('derives tags, methods and status codes helpers', async () => {
    const parser = new OpenAPIParser();
    await parser.parseFromText(specJson);
    expect(parser.getAllTags()).toEqual(['orders', 'pets', 'users']);
    expect(parser.getAllMethods()).toEqual(expect.arrayContaining(['GET', 'POST', 'DELETE']));
    expect(parser.getAllStatusCodes()).toEqual(expect.arrayContaining(['200', '201', '204', '404']));
  });

  it('fully converts Swagger 2.0 including securityDefinitions, consumes/produces, formData, and global params', () => {
    const swagger2 = {
      swagger: '2.0',
      info: { title: 'Legacy API', version: '1.0.0' },
      host: 'legacy.example.com',
      basePath: '/api',
      schemes: ['https', 'http'],
      consumes: ['application/json'],
      produces: ['application/json'],
      security: [{ api_key: [] }],
      securityDefinitions: {
        basic_auth: { type: 'basic', description: 'Basic Auth' },
        api_key: { type: 'apiKey', name: 'X-Key', in: 'header' },
        oauth: {
          type: 'oauth2',
          flow: 'accessCode',
          authorizationUrl: 'https://auth.example.com/auth',
          tokenUrl: 'https://auth.example.com/token',
          scopes: { 'read:widgets': 'Read widgets' },
        },
      },
      parameters: {
        LimitParam: { name: 'limit', in: 'query', type: 'integer', minimum: 1, maximum: 50 },
      },
      responses: {
        NotFound: { description: 'Missing resource' },
      },
      paths: {
        '/widgets': {
          get: {
            summary: 'List widgets',
            parameters: [{ $ref: '#/parameters/LimitParam' }],
            responses: {
              '200': { description: 'ok', schema: { $ref: '#/definitions/Widget' } },
              '404': { $ref: '#/responses/NotFound' },
            },
          },
          post: {
            summary: 'Create widget',
            parameters: [{ name: 'body', in: 'body', required: true, schema: { $ref: '#/definitions/Widget' } }],
            responses: { '201': { description: 'created' } },
          },
        },
        '/upload': {
          post: {
            summary: 'Upload avatar',
            parameters: [
              { name: 'file', in: 'formData', type: 'file', required: true },
              { name: 'caption', in: 'formData', type: 'string' },
            ],
            responses: { '200': { description: 'uploaded' } },
          },
        },
      },
      definitions: {
        Widget: {
          type: 'object',
          required: ['id'],
          properties: {
            id: { type: 'integer', minimum: 1 },
            label: { type: 'string', 'x-nullable': true, minLength: 2 },
          },
        },
      },
    };

    const spec = parseOpenAPIText(JSON.stringify(swagger2));
    expect(spec.openapi).toBe('3.0.0');
    expect(spec.servers).toHaveLength(2);
    expect(spec.servers?.[0].url).toBe('https://legacy.example.com/api');
    expect(spec.components?.securitySchemes?.basic_auth).toMatchObject({ type: 'http', scheme: 'basic' });
    expect(spec.components?.securitySchemes?.api_key).toMatchObject({ type: 'apiKey', name: 'X-Key', in: 'header' });
    expect((spec.components?.securitySchemes?.oauth as any)?.flows?.authorizationCode?.scopes).toHaveProperty('read:widgets');
    expect((spec.components?.schemas?.Widget as any).properties.label.nullable).toBe(true);
    expect((spec.components?.schemas?.Widget as any).properties.label.minLength).toBe(2);

    const endpoints = extractEndpointsFromSpec(spec);
    const getWidgets = endpoints.find((e) => e.method === 'GET' && e.path === '/widgets')!;
    expect(getWidgets.parameters).toHaveLength(1);
    expect(getWidgets.parameters[0].name).toBe('limit');
    expect(getWidgets.responses['404'].description).toBe('Missing resource');
    expect(getWidgets.effectiveSecurity).toEqual([{ api_key: [] }]);

    const upload = endpoints.find((e) => e.path === '/upload')!;
    expect(upload.requestBody?.content['multipart/form-data']).toBeDefined();
    expect((upload.requestBody?.content['multipart/form-data'].schema as any).required).toEqual(['file']);
  });

  it('supports OpenAPI 3.1 features (webhooks, type arrays, const, $ref siblings, numeric exclusiveMin)', () => {
    const oas31 = {
      openapi: '3.1.0',
      info: { title: 'OAS 3.1 API', version: '1.0.0' },
      webhooks: {
        petCreated: {
          post: {
            summary: 'Pet created webhook',
            requestBody: {
              content: { 'application/json': { schema: { $ref: '#/components/schemas/Event' } } },
            },
            responses: { '200': { description: 'ack' } },
          },
        },
      },
      paths: {
        '/items': {
          get: {
            responses: {
              '200': {
                description: 'ok',
                content: {
                  'application/json': {
                    schema: { $ref: '#/components/schemas/Item', description: 'Sibling override' },
                  },
                },
              },
            },
          },
        },
      },
      components: {
        schemas: {
          Item: {
            type: 'object',
            properties: {
              nickname: { type: ['string', 'null'] },
              kind: { const: 'item' },
              score: { type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 100 },
            },
          },
          Event: { type: 'object', properties: { id: { type: 'string' } } },
        },
      },
    };

    const spec = parseOpenAPIText(JSON.stringify(oas31));
    expect(spec.openapi).toBe('3.1.0');
    expect(spec.webhooks?.petCreated).toBeDefined();
    const resolver = new RefResolver(spec);
    const resolved = resolver.resolve<any>((spec.paths['/items'].get!.responses['200'] as any).content['application/json'].schema);
    expect(resolved.description).toBe('Sibling override');
    expect(resolved.properties.nickname.type).toEqual(['string', 'null']);
  });

  it('resolves $ref parameters, requestBodies, pathItems, RFC 6901 escapes, and survives circular $refs', () => {
    expect(decodeJsonPointerSegment('foo~1bar~0baz')).toBe('foo/bar~baz');

    const cyclicSpec = parseOpenAPIText(
      JSON.stringify({
        openapi: '3.0.3',
        info: { title: 'Cyclic API', version: '1.0.0' },
        paths: {
          '/nodes/{id}': {
            parameters: [{ $ref: '#/components/parameters/NodeId' }],
            post: {
              parameters: [
                // Operation-level override of path-level param
                { name: 'id', in: 'path', required: true, description: 'Overridden', schema: { type: 'string' } },
              ],
              requestBody: { $ref: '#/components/requestBodies/NodeBody' },
              responses: {
                '200': {
                  description: 'Node',
                  content: { 'application/json': { schema: { $ref: '#/components/schemas/Node' } } },
                },
              },
            },
          },
        },
        components: {
          parameters: {
            NodeId: { name: 'id', in: 'path', required: true, description: 'Base', schema: { type: 'string' } },
          },
          requestBodies: {
            NodeBody: {
              required: true,
              content: { 'application/json': { schema: { $ref: '#/components/schemas/Node' } } },
            },
          },
          schemas: {
            Node: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                parent: { $ref: '#/components/schemas/Node' },
                children: { type: 'array', items: { $ref: '#/components/schemas/Node' } },
              },
            },
          },
        },
      })
    );

    const resolver = new RefResolver(cyclicSpec);
    const endpoints = extractEndpointsFromSpec(cyclicSpec, resolver);
    expect(endpoints).toHaveLength(1);
    // Deduplicated: operation parameter overrides path parameter
    expect(endpoints[0].parameters).toHaveLength(1);
    expect(endpoints[0].parameters[0].description).toBe('Overridden');
    // RequestBody $ref resolved
    expect(endpoints[0].requestBody?.required).toBe(true);
    // Cycle-safe dereference terminates with $circularRef sentinel
    const deref = resolver.dereferenceSchema({ $ref: '#/components/schemas/Node' }, { maxDepth: 5 }) as any;
    expect(deref.properties.parent.$circularRef).toBe('#/components/schemas/Node');
  });
});
