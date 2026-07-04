import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { describe, it, expect } from 'vitest';
import yaml from 'js-yaml';
import { OpenAPIParser } from '../src/utils/openapi-parser.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const specJson = readFileSync(join(__dirname, 'fixtures', 'openapi.json'), 'utf-8');

describe('OpenAPIParser', () => {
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

  it('rejects an invalid (non-JSON, non-YAML) document', async () => {
    const parser = new OpenAPIParser();
    await expect(parser.parseFromText(':\n  - [invalid: {')).rejects.toThrow();
  });

  it('rejects a document missing the openapi version', async () => {
    const parser = new OpenAPIParser();
    await expect(parser.parseFromText(JSON.stringify({ info: { title: 'x' }, paths: {} }))).rejects.toThrow(
      /Missing openapi version/
    );
  });

  it('extracts every operation as an endpoint', async () => {
    const parser = new OpenAPIParser();
    await parser.parseFromText(specJson);
    const endpoints = parser.extractEndpoints();
    // 2 on /pets, 2 on /pets/{petId}, 1 on /users, 1 on /orders
    expect(endpoints).toHaveLength(6);

    const list = endpoints.map((e) => `${e.method} ${e.path}`);
    expect(list).toContain('GET /pets');
    expect(list).toContain('POST /pets');
    expect(list).toContain('DELETE /pets/{petId}');

    const del = endpoints.find((e) => e.method === 'DELETE');
    expect(del?.deprecated).toBe(true);

    const getPet = endpoints.find((e) => e.method === 'GET' && e.path === '/pets/{petId}');
    expect(getPet?.hasPathParams).toBe(true);
    expect(getPet?.parameters.some((p) => p.name === 'petId' && p.in === 'path')).toBe(true);
  });

  it('resolves $ref responses to their component definitions', async () => {
    const parser = new OpenAPIParser();
    await parser.parseFromText(specJson);
    const endpoints = parser.extractEndpoints();
    const getPet = endpoints.find((e) => e.method === 'GET' && e.path === '/pets/{petId}')!;
    // 404 is declared as { "$ref": "#/components/responses/NotFound" } and must be
    // resolved to the component's description rather than left as a raw $ref.
    expect(getPet.responses['404']).toBeDefined();
    expect(getPet.responses['404'].description).toBe('The requested resource was not found');
  });

  it('derives tags, methods and status codes helpers', async () => {
    const parser = new OpenAPIParser();
    await parser.parseFromText(specJson);
    parser.extractEndpoints();
    expect(parser.getAllTags()).toEqual(['orders', 'pets', 'users']);
    expect(parser.getAllMethods()).toEqual(expect.arrayContaining(['GET', 'POST', 'DELETE']));
    expect(parser.getAllStatusCodes()).toEqual(expect.arrayContaining(['200', '201', '204', '404']));
  });

  it('converts a Swagger 2.0 document to OpenAPI 3.0', async () => {
    const swagger2 = {
      swagger: '2.0',
      info: { title: 'Legacy API', version: '1.0.0' },
      host: 'legacy.example.com',
      basePath: '/api',
      schemes: ['https'],
      tags: [{ name: 'widgets' }],
      paths: {
        '/widgets': {
          get: {
            summary: 'List widgets',
            tags: ['widgets'],
            responses: {
              '200': {
                description: 'ok',
                schema: { $ref: '#/definitions/Widget' },
              },
            },
          },
          post: {
            summary: 'Create widget',
            parameters: [
              {
                name: 'body',
                in: 'body',
                required: true,
                schema: { $ref: '#/definitions/Widget' },
              },
            ],
            responses: { '201': { description: 'created' } },
          },
        },
      },
      definitions: {
        Widget: {
          type: 'object',
          required: ['id'],
          properties: {
            id: { type: 'integer' },
            label: { type: 'string' },
          },
        },
      },
    };

    const parser = new OpenAPIParser();
    const spec = await parser.parseFromText(JSON.stringify(swagger2));

    // openapi version was set during conversion
    expect(spec.openapi).toBe('3.0.0');

    // host + basePath + scheme -> servers[0].url
    expect(spec.servers?.[0].url).toBe('https://legacy.example.com/api');

    // definitions -> components/schemas, with $ref rewritten
    expect(spec.components?.schemas?.Widget).toBeDefined();

    // body parameter -> requestBody
    const post = spec.paths['/widgets'].post!;
    expect(post.requestBody).toBeDefined();
    const requestBody = post.requestBody as any;
    expect(requestBody.content['application/json'].schema.$ref).toBe('#/components/schemas/Widget');

    // response schema $ref rewritten from #/definitions to #/components/schemas
    const getResp = spec.paths['/widgets'].get!.responses['200'] as any;
    expect(getResp.content['application/json'].schema.$ref).toBe('#/components/schemas/Widget');
  });
});
