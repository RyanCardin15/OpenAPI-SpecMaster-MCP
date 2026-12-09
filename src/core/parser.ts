import yaml from 'js-yaml';
import {
  EndpointData,
  HTTP_METHODS_LOWER,
  OpenAPISpec,
  Operation,
  Parameter,
  PathItem,
  RequestBody,
  Response,
  SecurityRequirement,
  SecurityScheme,
} from '../types/openapi.js';
import { FileGuardOptions, readSafeFile } from '../security/fs-guard.js';
import { SSRFPolicy, safeHttpRequest } from '../security/ssrf.js';
import { RefResolver, isReference } from './ref-resolver.js';

export function parseOpenAPIText(content: string): OpenAPISpec {
  if (typeof content !== 'string' || content.trim().length === 0) {
    throw new Error('Empty OpenAPI specification content provided.');
  }

  let raw: unknown;
  const trimmed = content.trim();

  if (trimmed.startsWith('{')) {
    try {
      raw = JSON.parse(trimmed);
    } catch {
      try {
        raw = yaml.load(content);
      } catch {
        throw new Error('Invalid OpenAPI specification format. Please provide valid JSON or YAML.');
      }
    }
  } else {
    try {
      raw = yaml.load(content);
    } catch {
      throw new Error('Invalid OpenAPI specification format. Please provide valid JSON or YAML.');
    }
  }

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid specification format: root document must be an object.');
  }

  const doc = raw as Record<string, unknown>;

  if (typeof doc.swagger === 'string' && doc.swagger.startsWith('2.')) {
    return convertSwagger2ToOpenAPI3(doc);
  }

  if (typeof doc.openapi !== 'string' || doc.openapi.trim().length === 0) {
    throw new Error('Invalid OpenAPI specification. Missing openapi version.');
  }

  if (!doc.openapi.startsWith('3.')) {
    throw new Error(`Unsupported OpenAPI version "${doc.openapi}". Supported: Swagger 2.0, OpenAPI 3.0.x, OpenAPI 3.1.x.`);
  }

  const infoRaw = doc.info && typeof doc.info === 'object' ? (doc.info as Record<string, unknown>) : {};
  const pathsRaw = doc.paths && typeof doc.paths === 'object' && !Array.isArray(doc.paths)
    ? (doc.paths as OpenAPISpec['paths'])
    : {};

  return {
    ...(doc as unknown as OpenAPISpec),
    openapi: doc.openapi,
    info: {
      ...(infoRaw as unknown as OpenAPISpec['info']),
      title: typeof infoRaw.title === 'string' && infoRaw.title ? infoRaw.title : 'Untitled API',
      version: typeof infoRaw.version === 'string' && infoRaw.version ? infoRaw.version : '1.0.0',
    },
    paths: pathsRaw,
  };
}

export async function parseOpenAPIFromUrl(
  url: string,
  ssrfPolicy: SSRFPolicy = { allowLoopback: false, allowPrivateNetwork: false }
): Promise<{ spec: OpenAPISpec; rawText: string; finalUrl: string }> {
  const response = await safeHttpRequest(url, {
    method: 'GET',
    headers: {
      Accept: 'application/json, application/yaml, text/yaml, text/plain, */*',
    },
    ...ssrfPolicy,
  });

  if (response.status < 200 || response.status >= 300) {
    throw new Error(`Failed to fetch OpenAPI spec: HTTP ${response.status} ${response.statusText}`);
  }

  const spec = parseOpenAPIText(response.rawText);
  return { spec, rawText: response.rawText, finalUrl: response.finalUrl };
}

export function parseOpenAPIFromFile(
  filePath: string,
  options?: FileGuardOptions
): { spec: OpenAPISpec; rawText: string; resolvedPath: string } {
  const { resolvedPath, content } = readSafeFile(filePath, options);
  const spec = parseOpenAPIText(content);
  return { spec, rawText: content, resolvedPath };
}

// ---------------------------------------------------------------------------
// Complete Swagger 2.0 -> OpenAPI 3.0.0 Normalizer
// ---------------------------------------------------------------------------

function rewriteSwagger2Ref(ref: string): string {
  if (ref.startsWith('#/definitions/')) {
    return `#/components/schemas/${ref.slice('#/definitions/'.length)}`;
  }
  if (ref.startsWith('#/parameters/')) {
    return `#/components/parameters/${ref.slice('#/parameters/'.length)}`;
  }
  if (ref.startsWith('#/responses/')) {
    return `#/components/responses/${ref.slice('#/responses/'.length)}`;
  }
  return ref;
}

function convertSwagger2Schema(schema: any): any {
  if (!schema || typeof schema !== 'object') return {};

  if (typeof schema.$ref === 'string') {
    return { $ref: rewriteSwagger2Ref(schema.$ref) };
  }

  const converted: Record<string, unknown> = {};
  const passthroughKeys = [
    'title',
    'type',
    'format',
    'description',
    'enum',
    'default',
    'example',
    'minimum',
    'maximum',
    'exclusiveMinimum',
    'exclusiveMaximum',
    'multipleOf',
    'minLength',
    'maxLength',
    'pattern',
    'minItems',
    'maxItems',
    'uniqueItems',
    'minProperties',
    'maxProperties',
    'required',
    'readOnly',
    'xml',
    'externalDocs',
  ];

  for (const key of passthroughKeys) {
    if (schema[key] !== undefined) {
      converted[key] = schema[key];
    }
  }

  if (schema['x-nullable'] === true) {
    converted.nullable = true;
  }

  if (schema.discriminator) {
    converted.discriminator =
      typeof schema.discriminator === 'string'
        ? { propertyName: schema.discriminator }
        : schema.discriminator;
  }

  if (schema.items) {
    converted.items = convertSwagger2Schema(schema.items);
  }

  if (schema.properties && typeof schema.properties === 'object') {
    const props: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(schema.properties)) {
      props[k] = convertSwagger2Schema(v);
    }
    converted.properties = props;
  }

  if (schema.additionalProperties !== undefined) {
    converted.additionalProperties =
      typeof schema.additionalProperties === 'object' && schema.additionalProperties !== null
        ? convertSwagger2Schema(schema.additionalProperties)
        : schema.additionalProperties;
  }

  if (Array.isArray(schema.allOf)) {
    converted.allOf = schema.allOf.map((s: any) => convertSwagger2Schema(s));
  }

  return converted;
}

function convertSwagger2Parameter(param: any): any {
  if (param && typeof param.$ref === 'string') {
    return { $ref: rewriteSwagger2Ref(param.$ref) };
  }

  const converted: Parameter = {
    name: param.name,
    in: param.in,
    description: param.description,
    required: param.required,
    deprecated: param.deprecated,
    allowEmptyValue: param.allowEmptyValue,
  };

  if (param.schema) {
    converted.schema = convertSwagger2Schema(param.schema);
  } else {
    const schemaObj: Record<string, unknown> = {};
    const fields = [
      'type',
      'format',
      'enum',
      'default',
      'minimum',
      'maximum',
      'exclusiveMinimum',
      'exclusiveMaximum',
      'minLength',
      'maxLength',
      'pattern',
      'minItems',
      'maxItems',
      'uniqueItems',
      'multipleOf',
    ];
    for (const f of fields) {
      if (param[f] !== undefined) schemaObj[f] = param[f];
    }
    if (param.items) {
      schemaObj.items = convertSwagger2Schema(param.items);
    }
    converted.schema = schemaObj as any;
  }

  return converted;
}

function convertSwagger2Response(response: any, produces: string[]): any {
  if (response && typeof response.$ref === 'string') {
    return { $ref: rewriteSwagger2Ref(response.$ref) };
  }

  const converted: Response = {
    description: response?.description || 'Response',
  };

  if (response?.schema) {
    const mediaTypes = produces.length > 0 ? produces : ['application/json'];
    const convertedSchema = convertSwagger2Schema(response.schema);
    converted.content = {};
    for (const mt of mediaTypes) {
      converted.content[mt] = {
        schema: convertedSchema,
        ...(response.examples?.[mt] !== undefined ? { example: response.examples[mt] } : {}),
      };
    }
  }

  if (response?.headers && typeof response.headers === 'object') {
    const headers: Record<string, any> = {};
    for (const [hName, hVal] of Object.entries<any>(response.headers)) {
      headers[hName] = {
        description: hVal.description,
        schema: {
          type: hVal.type,
          format: hVal.format,
          enum: hVal.enum,
          default: hVal.default,
        },
      };
    }
    converted.headers = headers;
  }

  return converted;
}

function convertSwagger2SecurityDefinitions(defs: Record<string, any>): Record<string, SecurityScheme> {
  const result: Record<string, SecurityScheme> = {};
  for (const [name, def] of Object.entries(defs)) {
    if (!def || typeof def !== 'object') continue;
    if (def.type === 'basic') {
      result[name] = {
        type: 'http',
        scheme: 'basic',
        description: def.description,
      };
    } else if (def.type === 'apiKey') {
      result[name] = {
        type: 'apiKey',
        name: def.name,
        in: def.in,
        description: def.description,
      };
    } else if (def.type === 'oauth2') {
      const flowMap: Record<string, keyof NonNullable<SecurityScheme['flows']>> = {
        implicit: 'implicit',
        password: 'password',
        application: 'clientCredentials',
        accessCode: 'authorizationCode',
      };
      const flowKey = flowMap[def.flow] || 'implicit';
      result[name] = {
        type: 'oauth2',
        description: def.description,
        flows: {
          [flowKey]: {
            authorizationUrl: def.authorizationUrl,
            tokenUrl: def.tokenUrl,
            scopes: def.scopes || {},
          },
        },
      };
    } else {
      result[name] = def as SecurityScheme;
    }
  }
  return result;
}

export function convertSwagger2ToOpenAPI3(swagger2: Record<string, any>): OpenAPISpec {
  const globalConsumes: string[] = Array.isArray(swagger2.consumes) ? swagger2.consumes : ['application/json'];
  const globalProduces: string[] = Array.isArray(swagger2.produces) ? swagger2.produces : ['application/json'];

  const openapi3: OpenAPISpec = {
    openapi: '3.0.0',
    info: {
      title: swagger2.info?.title || 'API',
      version: swagger2.info?.version || '1.0.0',
      description: swagger2.info?.description,
      termsOfService: swagger2.info?.termsOfService,
      contact: swagger2.info?.contact,
      license: swagger2.info?.license,
    },
    paths: {},
  };

  if (swagger2.host || swagger2.basePath) {
    const schemes: string[] =
      Array.isArray(swagger2.schemes) && swagger2.schemes.length > 0 ? swagger2.schemes : ['https'];
    const host = swagger2.host || 'localhost';
    const basePath = swagger2.basePath || '';
    openapi3.servers = schemes.map((scheme) => ({
      url: `${scheme}://${host}${basePath}`,
      description: 'Converted from Swagger 2.0',
    }));
  }

  if (Array.isArray(swagger2.tags)) openapi3.tags = swagger2.tags;
  if (Array.isArray(swagger2.security)) openapi3.security = swagger2.security;
  if (swagger2.externalDocs) openapi3.externalDocs = swagger2.externalDocs;

  if (swagger2.paths && typeof swagger2.paths === 'object') {
    for (const [path, pathItem] of Object.entries<any>(swagger2.paths)) {
      if (!pathItem || typeof pathItem !== 'object') continue;
      const convertedPathItem: PathItem = {};

      if (Array.isArray(pathItem.parameters)) {
        convertedPathItem.parameters = pathItem.parameters
          .filter((p: any) => p.in !== 'body' && p.in !== 'formData')
          .map((p: any) => convertSwagger2Parameter(p));
      }

      for (const method of ['get', 'post', 'put', 'delete', 'patch', 'options', 'head'] as const) {
        const op = pathItem[method];
        if (!op) continue;

        const opConsumes: string[] = Array.isArray(op.consumes) ? op.consumes : globalConsumes;
        const opProduces: string[] = Array.isArray(op.produces) ? op.produces : globalProduces;

        const convertedOp: Operation = {
          summary: op.summary,
          description: op.description,
          operationId: op.operationId,
          tags: op.tags,
          deprecated: op.deprecated,
          security: op.security,
          externalDocs: op.externalDocs,
          responses: {},
        };

        if (Array.isArray(op.parameters)) {
          const regularParams: any[] = [];
          let bodyParam: any = null;
          const formDataParams: any[] = [];

          for (const param of op.parameters) {
            if (param.in === 'body') {
              bodyParam = param;
            } else if (param.in === 'formData') {
              formDataParams.push(param);
            } else {
              regularParams.push(convertSwagger2Parameter(param));
            }
          }

          if (regularParams.length > 0) {
            convertedOp.parameters = regularParams;
          }

          if (bodyParam) {
            const mediaTypes = opConsumes.length > 0 ? opConsumes : ['application/json'];
            const bodySchema = convertSwagger2Schema(bodyParam.schema);
            const content: RequestBody['content'] = {};
            for (const mt of mediaTypes) {
              content[mt] = { schema: bodySchema };
            }
            convertedOp.requestBody = {
              description: bodyParam.description,
              required: bodyParam.required,
              content,
            };
          } else if (formDataParams.length > 0) {
            const hasFile = formDataParams.some((p) => p.type === 'file');
            const mt = hasFile
              ? 'multipart/form-data'
              : opConsumes.find((c) => c.includes('form')) || 'application/x-www-form-urlencoded';
            const props: Record<string, any> = {};
            const reqFields: string[] = [];
            for (const fp of formDataParams) {
              props[fp.name] =
                fp.type === 'file'
                  ? { type: 'string', format: 'binary', description: fp.description }
                  : {
                      type: fp.type || 'string',
                      format: fp.format,
                      description: fp.description,
                      enum: fp.enum,
                      default: fp.default,
                    };
              if (fp.required) reqFields.push(fp.name);
            }
            convertedOp.requestBody = {
              required: reqFields.length > 0,
              content: {
                [mt]: {
                  schema: {
                    type: 'object',
                    properties: props,
                    ...(reqFields.length > 0 ? { required: reqFields } : {}),
                  },
                },
              },
            };
          }
        }

        if (op.responses && typeof op.responses === 'object') {
          for (const [code, resp] of Object.entries<any>(op.responses)) {
            convertedOp.responses[code] = convertSwagger2Response(resp, opProduces);
          }
        }

        convertedPathItem[method] = convertedOp;
      }

      openapi3.paths[path] = convertedPathItem;
    }
  }

  const components: NonNullable<OpenAPISpec['components']> = {};

  if (swagger2.definitions && typeof swagger2.definitions === 'object') {
    components.schemas = {};
    for (const [name, def] of Object.entries<any>(swagger2.definitions)) {
      components.schemas[name] = convertSwagger2Schema(def);
    }
  }

  if (swagger2.parameters && typeof swagger2.parameters === 'object') {
    components.parameters = {};
    for (const [name, param] of Object.entries<any>(swagger2.parameters)) {
      components.parameters[name] = convertSwagger2Parameter(param);
    }
  }

  if (swagger2.responses && typeof swagger2.responses === 'object') {
    components.responses = {};
    for (const [name, resp] of Object.entries<any>(swagger2.responses)) {
      components.responses[name] = convertSwagger2Response(resp, globalProduces);
    }
  }

  if (swagger2.securityDefinitions && typeof swagger2.securityDefinitions === 'object') {
    components.securitySchemes = convertSwagger2SecurityDefinitions(swagger2.securityDefinitions);
  }

  if (Object.keys(components).length > 0) {
    openapi3.components = components;
  }

  return openapi3;
}

// ---------------------------------------------------------------------------
// Endpoint Extraction (fully $ref-resolved + global security inheritance)
// ---------------------------------------------------------------------------

export function extractEndpointsFromSpec(spec: OpenAPISpec, resolver?: RefResolver): EndpointData[] {
  const refResolver = resolver ?? new RefResolver(spec);
  const endpoints: EndpointData[] = [];
  const paths = spec.paths || {};
  const globalSecurity: SecurityRequirement[] = Array.isArray(spec.security) ? spec.security : [];

  for (const [path, rawPathItem] of Object.entries(paths)) {
    if (!rawPathItem || typeof rawPathItem !== 'object') continue;

    // Resolve PathItem $ref if present (OpenAPI 3.0/3.1)
    const pathItem: PathItem = isReference(rawPathItem)
      ? refResolver.resolve<PathItem>(rawPathItem) ?? (rawPathItem as PathItem)
      : rawPathItem;

    for (const method of HTTP_METHODS_LOWER) {
      const operation = pathItem[method] as Operation | undefined;
      if (!operation || typeof operation !== 'object') continue;

      const parameters = mergeAndResolveParameters(
        pathItem.parameters || [],
        operation.parameters || [],
        refResolver
      );

      const resolvedRequestBody = operation.requestBody
        ? refResolver.resolve<RequestBody>(operation.requestBody) ??
          (operation.requestBody as RequestBody)
        : undefined;

      const resolvedResponses = resolveResponsesMap(operation.responses || {}, refResolver);

      // OpenAPI security inheritance:
      // - operation.security === undefined => inherits global spec.security
      // - operation.security === [] => explicitly public / opts out of global security
      // - operation.security === [...] => overrides global security
      const hasOpSecurity = Array.isArray(operation.security);
      const effectiveSecurity: SecurityRequirement[] = hasOpSecurity
        ? operation.security!
        : globalSecurity;
      const securityOptOut = hasOpSecurity && operation.security!.length === 0 && globalSecurity.length > 0;

      const pathSegments = path.split('/').filter(Boolean);
      const hasPathParams = path.includes('{') || parameters.some((p) => p.in === 'path');
      const hasQueryParams = parameters.some((p) => p.in === 'query');
      const hasRequestBody = Boolean(resolvedRequestBody);
      const responseTypes = Object.keys(resolvedResponses);

      const referencedSchemas = refResolver.extractDirectSchemaRefs({
        parameters,
        requestBody: resolvedRequestBody,
        responses: resolvedResponses,
      });

      const methodUpper = method.toUpperCase();
      endpoints.push({
        id: `${methodUpper}_${path.replace(/[^a-zA-Z0-9]/g, '_')}`,
        path,
        method: methodUpper,
        operationId: operation.operationId,
        operation,
        tags: Array.isArray(operation.tags) ? operation.tags : [],
        summary: operation.summary,
        description: operation.description,
        parameters,
        requestBody: resolvedRequestBody,
        responses: resolvedResponses,
        deprecated: Boolean(operation.deprecated),
        businessContext: generateBusinessContext(operation),
        aiSuggestions: generateAISuggestions(operation, path, methodUpper, parameters),
        complexity: calculateComplexity(operation, parameters, hasRequestBody, effectiveSecurity),
        security: operation.security,
        effectiveSecurity,
        securityOptOut,
        pathSegments,
        hasPathParams,
        hasQueryParams,
        hasRequestBody,
        responseTypes,
        estimatedResponseTime: estimateResponseTime(operation, parameters, hasRequestBody, methodUpper),
        referencedSchemas,
      });
    }
  }

  return endpoints;
}

function mergeAndResolveParameters(
  pathParams: Array<Parameter | { $ref: string }>,
  operationParams: Array<Parameter | { $ref: string }>,
  resolver: RefResolver
): Parameter[] {
  const byKey = new Map<string, Parameter>();

  const add = (raw: Parameter | { $ref: string }) => {
    const resolved = resolver.resolve<Parameter>(raw);
    if (!resolved || typeof resolved !== 'object') return;
    if (!resolved.name || !resolved.in) return;
    byKey.set(`${resolved.in}:${resolved.name}`, resolved);
  };

  for (const p of pathParams) add(p);
  // Operation-level parameters override path-level parameters with the same name & location
  for (const p of operationParams) add(p);

  return Array.from(byKey.values());
}

function resolveResponsesMap(
  responses: Record<string, any>,
  resolver: RefResolver
): Record<string, Response> {
  const result: Record<string, Response> = {};
  for (const [code, rawResp] of Object.entries(responses)) {
    const resolved = resolver.resolve<Response>(rawResp);
    if (resolved && typeof resolved === 'object') {
      result[code] = resolved;
    } else if (rawResp && typeof rawResp === 'object') {
      result[code] = rawResp as Response;
    }
  }
  return result;
}

function calculateComplexity(
  operation: Operation,
  parameters: Parameter[],
  hasRequestBody: boolean,
  effectiveSecurity: SecurityRequirement[]
): 'low' | 'medium' | 'high' {
  let score = parameters.length * 0.5;
  if (hasRequestBody) score += 2;
  score += Object.keys(operation.responses || {}).length * 0.3;
  if (effectiveSecurity.length > 0) score += 1;
  if (operation.tags && operation.tags.length > 1) score += 0.5;

  if (score <= 2.5) return 'low';
  if (score <= 5.5) return 'medium';
  return 'high';
}

function estimateResponseTime(
  operation: Operation,
  parameters: Parameter[],
  hasRequestBody: boolean,
  methodUpper: string
): 'fast' | 'medium' | 'slow' {
  let score = 0;
  if (methodUpper === 'GET' || methodUpper === 'HEAD') score -= 1;
  if (hasRequestBody) score += 1;
  if (parameters.length > 5) score += 1;

  const summary = (operation.summary || '').toLowerCase();
  if (
    summary.includes('search') ||
    summary.includes('filter') ||
    summary.includes('export') ||
    summary.includes('report') ||
    parameters.some((p) => {
      const n = (p.name || '').toLowerCase();
      return n.includes('search') || n.includes('filter') || n.includes('query');
    })
  ) {
    score += 1;
  }

  if (score <= 0) return 'fast';
  if (score <= 1) return 'medium';
  return 'slow';
}

function generateBusinessContext(operation: Operation): string {
  const tags = operation.tags?.join(', ') || 'General';
  const summary = operation.summary || 'No summary available';
  const lower = summary.toLowerCase();

  if (lower.includes('create') || lower.includes('add')) {
    return `Business Impact: Creates new ${tags.toLowerCase()} resources.`;
  }
  if (lower.includes('get') || lower.includes('list') || lower.includes('fetch')) {
    return `Business Impact: Retrieves ${tags.toLowerCase()} information.`;
  }
  if (lower.includes('update') || lower.includes('modify')) {
    return `Business Impact: Updates existing ${tags.toLowerCase()} resources.`;
  }
  if (lower.includes('delete') || lower.includes('remove')) {
    return `Business Impact: Removes ${tags.toLowerCase()} resources.`;
  }
  return `Business Impact: ${summary} (${tags}).`;
}

function generateAISuggestions(
  operation: Operation,
  path: string,
  methodUpper: string,
  parameters: Parameter[]
): string[] {
  const suggestions: string[] = [];
  if (methodUpper === 'GET' && path.includes('{')) {
    suggestions.push('Fetch single resource details by identifier');
  } else if (methodUpper === 'GET') {
    suggestions.push('List or query collection resources');
    if (!parameters.some((p) => /limit|page|cursor|offset|per_page/i.test(p.name))) {
      suggestions.push('Consider adding pagination parameters for large collections');
    }
  } else if (methodUpper === 'POST') {
    suggestions.push('Validate request payload against schema before submission');
  } else if (methodUpper === 'PUT' || methodUpper === 'PATCH') {
    suggestions.push('Verify authorization and idempotency semantics before updating');
  } else if (methodUpper === 'DELETE') {
    suggestions.push('Guard destructive deletes with confirmation and proper authorization');
  }
  if (operation.deprecated) {
    suggestions.push('Endpoint is deprecated — migrate callers to the replacement operation');
  }
  return suggestions;
}
