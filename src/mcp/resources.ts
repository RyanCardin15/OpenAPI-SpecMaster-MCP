import { Resource, ResourceTemplate } from '@modelcontextprotocol/sdk/types.js';
import { SpecStore } from '../core/spec-store.js';
import { analyzeAuthPatterns } from '../analysis/auth.js';

export const STATIC_RESOURCES: Resource[] = [
  {
    uri: 'openapi://spec/overview',
    name: 'Active OpenAPI Spec Overview',
    description: 'Metadata, servers, analytics, and statistics for the active OpenAPI specification',
    mimeType: 'application/json',
  },
  {
    uri: 'openapi://spec/endpoints',
    name: 'Active OpenAPI Endpoints Catalog',
    description: 'Compact catalog of all endpoints in the active OpenAPI specification',
    mimeType: 'application/json',
  },
  {
    uri: 'openapi://spec/schemas',
    name: 'Active OpenAPI Schemas Catalog',
    description: 'List of component schemas with descriptions and endpoint usage counts',
    mimeType: 'application/json',
  },
  {
    uri: 'openapi://spec/security',
    name: 'Active OpenAPI Security Patterns',
    description: 'Security schemes, global security inheritance, and OAuth2 scope analysis',
    mimeType: 'application/json',
  },
  {
    uri: 'openapi://spec/raw',
    name: 'Active OpenAPI Raw Specification',
    description: 'Full parsed OpenAPI JSON document for the active specification',
    mimeType: 'application/json',
  },
];

export const RESOURCE_TEMPLATES: ResourceTemplate[] = [
  {
    uriTemplate: 'openapi://spec/endpoints/{operationId}',
    name: 'Endpoint Details by operationId',
    description: 'Resolved endpoint parameters, requestBody, responses, and effective security for a given operationId',
    mimeType: 'application/json',
  },
  {
    uriTemplate: 'openapi://spec/schemas/{schemaName}',
    name: 'Component Schema Details',
    description: 'Dereferenced component schema, dependencies, dependents, and referencing endpoints',
    mimeType: 'application/json',
  },
  {
    uriTemplate: 'openapi://spec/tags/{tag}',
    name: 'Endpoints by Tag',
    description: 'All endpoints belonging to a specific OpenAPI tag',
    mimeType: 'application/json',
  },
];

export function listResources(store: SpecStore): Resource[] {
  const active = store.getActive();
  if (!active) return STATIC_RESOURCES;

  return STATIC_RESOURCES.map((r) => ({
    ...r,
    description: `${r.description} (${active.metadata.title} v${active.metadata.version})`,
  }));
}

export function listResourceTemplates(): ResourceTemplate[] {
  return RESOURCE_TEMPLATES;
}

export function readResource(store: SpecStore, uri: string): {
  contents: Array<{ uri: string; mimeType: string; text: string }>;
} {
  const entry = store.getActive();
  if (!entry) {
    throw new Error('No OpenAPI specification is currently loaded. Load one via load_openapi_spec or /api/sync.');
  }

  const { index, metadata } = entry;

  if (uri === 'openapi://spec/overview') {
    return jsonResource(uri, {
      metadata,
      info: index.spec.info,
      servers: index.spec.servers || [],
      tags: index.tags,
      analytics: index.analytics,
    });
  }

  if (uri === 'openapi://spec/endpoints') {
    return jsonResource(uri, {
      total: index.endpoints.length,
      endpoints: index.endpoints.map((ep) => ({
        method: ep.method,
        path: ep.path,
        operationId: ep.operationId,
        summary: ep.summary,
        tags: ep.tags,
        deprecated: ep.deprecated,
        parametersCount: ep.parameters.length,
        hasRequestBody: ep.hasRequestBody,
      })),
    });
  }

  if (uri === 'openapi://spec/schemas') {
    return jsonResource(uri, {
      total: index.schemaNames.length,
      schemas: index.schemaNames.map((name) => {
        const s = index.getSchema(name) as any;
        return {
          name,
          type: s?.type,
          description: s?.description,
          usedByEndpoints: (index.schemaUsedByEndpoints.get(name) || []).length,
        };
      }),
    });
  }

  if (uri === 'openapi://spec/security') {
    return jsonResource(uri, analyzeAuthPatterns(index, { includeEndpointMapping: true, analyzeScopes: true }));
  }

  if (uri === 'openapi://spec/raw') {
    return jsonResource(uri, index.spec);
  }

  const epMatch = uri.match(/^openapi:\/\/spec\/endpoints\/(.+)$/);
  if (epMatch) {
    const opId = decodeURIComponent(epMatch[1]);
    const ep = index.getEndpointByOperationId(opId);
    if (!ep) {
      throw new Error(`Endpoint with operationId "${opId}" not found.`);
    }
    return jsonResource(uri, {
      method: ep.method,
      path: ep.path,
      operationId: ep.operationId,
      summary: ep.summary,
      description: ep.description,
      tags: ep.tags,
      deprecated: ep.deprecated,
      effectiveSecurity: ep.effectiveSecurity,
      parameters: ep.parameters,
      requestBody: ep.requestBody,
      responses: ep.responses,
      referencedSchemas: ep.referencedSchemas,
    });
  }

  const schemaMatch = uri.match(/^openapi:\/\/spec\/schemas\/(.+)$/);
  if (schemaMatch) {
    const schemaName = decodeURIComponent(schemaMatch[1]);
    const raw = index.getSchema(schemaName);
    if (!raw) {
      throw new Error(`Schema "${schemaName}" not found.`);
    }
    const deps = index.getSchemaDependencies(schemaName, 4);
    return jsonResource(uri, {
      name: schemaName,
      dereferenced: index.resolver.dereferenceSchema(raw, { maxDepth: 4 }),
      dependencies: deps.dependencies,
      dependents: index.getSchemaDependents(schemaName, 4),
      usedByEndpoints: index.schemaUsedByEndpoints.get(schemaName) || [],
    });
  }

  const tagMatch = uri.match(/^openapi:\/\/spec\/tags\/(.+)$/);
  if (tagMatch) {
    const tag = decodeURIComponent(tagMatch[1]);
    const endpoints = index.endpointsByTag.get(tag) || [];
    return jsonResource(uri, {
      tag,
      total: endpoints.length,
      endpoints: endpoints.map((ep) => ({
        method: ep.method,
        path: ep.path,
        operationId: ep.operationId,
        summary: ep.summary,
        deprecated: ep.deprecated,
      })),
    });
  }

  throw new Error(`Unknown resource URI: ${uri}`);
}

export function completeResourceArgument(store: SpecStore, argName: string, prefix: string): string[] {
  const entry = store.getActive();
  if (!entry) return [];
  const lower = prefix.toLowerCase();

  if (argName === 'schemaName') {
    return entry.index.schemaNames.filter((n) => n.toLowerCase().startsWith(lower)).slice(0, 25);
  }
  if (argName === 'tag') {
    return entry.index.tags.filter((t) => t.toLowerCase().startsWith(lower)).slice(0, 25);
  }
  if (argName === 'operationId') {
    return entry.index.endpoints
      .map((e) => e.operationId)
      .filter((id): id is string => Boolean(id && id.toLowerCase().startsWith(lower)))
      .slice(0, 25);
  }
  return [];
}

function jsonResource(uri: string, data: unknown) {
  return {
    contents: [
      {
        uri,
        mimeType: 'application/json',
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}
