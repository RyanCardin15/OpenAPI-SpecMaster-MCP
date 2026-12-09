import { Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { EndpointData, OpenAPISpec, Schema } from '../types/openapi.js';
import { OpenAPIParser } from '../utils/openapi-parser.js';
import { SpecIndex } from '../core/spec-index.js';
import { LoadedSpecEntry, LoadSpecOptions, LoadSpecResult, SpecStore, SpecStoreOptions } from '../core/spec-store.js';
import { isReference, normalizeSchemaTypes } from '../core/ref-resolver.js';
import { compileSafeRegex } from '../security/http-guard.js';
import { validateApiSpec, ValidationFocus } from '../analysis/validator.js';
import { validateSpecExamples } from '../analysis/example-validator.js';
import { diffSpecs } from '../analysis/diff.js';
import {
  CodeExampleLanguage,
  generateCodeExample,
  generateMockValue,
  generateTypeScriptTypes,
  resolveBaseUrl,
  schemaToTypeScriptInline,
} from '../analysis/codegen.js';
import { analyzeAuthPatterns } from '../analysis/auth.js';

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

export const toolDefinitions: Tool[] = [
  {
    name: 'load_openapi_spec',
    description:
      'Load and parse an OpenAPI 2.0/3.0/3.1 specification from JSON/YAML text, a local file path, or a URL into the multi-spec store.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        source: {
          type: 'string',
          description: 'OpenAPI spec content (JSON/YAML), local file path (when sourceType="file"), or HTTP(S) URL (when sourceType="url")',
        },
        sourceType: {
          type: 'string',
          enum: ['text', 'url', 'file'],
          description: 'Type of source: text (JSON/YAML content), file (local file path), or url',
          default: 'text',
        },
        specId: {
          type: 'string',
          description: 'Optional identifier to store multiple specs side-by-side (default: "default")',
        },
        name: {
          type: 'string',
          description: 'Optional display name for the loaded spec',
        },
        watch: {
          type: 'boolean',
          description: 'When sourceType="file", watch the file for hot-reload changes',
          default: false,
        },
      },
      required: ['source'],
    },
  },
  {
    name: 'get_api_overview',
    description: 'Get a concise, precomputed overview of the loaded API including metadata, servers, endpoint/schema counts, security coverage, and method/tag distributions.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        specId: { type: 'string', description: 'Optional specId (defaults to active spec)' },
      },
    },
  },
  {
    name: 'search_endpoints',
    description: 'Ranked full-text and filtered search across endpoints (searches paths, operationIds, summaries, descriptions, tags, parameter names, and referenced schemas) with pagination.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query (matches path, operationId, summary, description, tags, parameters, schemas)' },
        methods: { type: 'array', items: { type: 'string' }, description: 'Filter by HTTP methods (GET, POST, PUT, DELETE, PATCH, etc.)' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Filter by endpoint tags' },
        complexity: { type: 'array', items: { type: 'string', enum: ['low', 'medium', 'high'] }, description: 'Filter by endpoint complexity' },
        deprecated: { type: 'boolean', description: 'Filter by deprecation status' },
        hasParameters: { type: 'boolean', description: 'Filter endpoints that have parameters' },
        hasRequestBody: { type: 'boolean', description: 'Filter endpoints that have a request body' },
        security: { type: 'array', items: { type: 'string' }, description: 'Filter by effective security scheme name' },
        limit: { type: 'number', description: 'Maximum results to return (1-200, default 20)', default: 20 },
        offset: { type: 'number', description: 'Pagination offset (default 0)', default: 0 },
        compact: { type: 'boolean', description: 'Return compact one-line-per-endpoint output to save tokens', default: false },
        specId: { type: 'string', description: 'Optional specId (defaults to active spec)' },
      },
    },
  },
  {
    name: 'get_endpoint_details',
    description: 'Get complete resolved details for an endpoint by method+path or operationId, including parameters, request body schema, response schemas/headers, effective security, and servers.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        method: { type: 'string', description: 'HTTP method (GET, POST, etc.). Required unless operationId is supplied.' },
        path: { type: 'string', description: 'Endpoint path (e.g. "/pets/{petId}"). Required unless operationId is supplied.' },
        operationId: { type: 'string', description: 'Alternative lookup by operationId' },
        resolveRefs: { type: 'boolean', description: 'Dereference $ref schemas inline (cycle-safe)', default: true },
        maxDepth: { type: 'number', description: 'Max $ref dereference depth (1-10, default 4)', default: 4 },
        specId: { type: 'string', description: 'Optional specId (defaults to active spec)' },
      },
    },
  },
  {
    name: 'generate_code_examples',
    description: 'Generate runnable, schema-aware code examples for an endpoint with resolved server URL, path/query/header parameters, auth headers, and realistic JSON payload.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        method: { type: 'string', description: 'HTTP method' },
        path: { type: 'string', description: 'Endpoint path' },
        operationId: { type: 'string', description: 'Alternative lookup by operationId' },
        language: {
          type: 'string',
          enum: ['curl', 'javascript', 'python', 'typescript', 'go', 'httpie'],
          description: 'Target language',
          default: 'curl',
        },
        specId: { type: 'string', description: 'Optional specId (defaults to active spec)' },
      },
    },
  },
  {
    name: 'get_api_analytics',
    description: 'Get precomputed analytics, distributions, security coverage, and complexity insights for the loaded API.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        includeDistributions: { type: 'boolean', description: 'Include method, tag, status code, and complexity distributions', default: true },
        specId: { type: 'string', description: 'Optional specId (defaults to active spec)' },
      },
    },
  },
  {
    name: 'validate_api_design',
    description: 'Run a Spectral-style OpenAPI linter checking structural integrity (broken $refs, duplicate operationIds, path params), security, documentation, design, and performance with a 0-100 quality score.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        focus: {
          type: 'string',
          enum: ['security', 'performance', 'design', 'documentation', 'structure', 'all'],
          description: 'Validation rule category focus',
          default: 'all',
        },
        format: {
          type: 'string',
          enum: ['markdown', 'json'],
          description: 'Output format',
          default: 'markdown',
        },
        limit: { type: 'number', description: 'Max diagnostics to display (default 50)', default: 50 },
        specId: { type: 'string', description: 'Optional specId (defaults to active spec)' },
      },
    },
  },
  {
    name: 'export_documentation',
    description: 'Export API documentation in markdown, json, or compact summary format with optional tag filtering and pagination.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        format: { type: 'string', enum: ['markdown', 'json', 'summary'], default: 'markdown' },
        includeExamples: { type: 'boolean', default: true },
        includeAnalytics: { type: 'boolean', default: false },
        tags: { type: 'array', items: { type: 'string' }, description: 'Filter exported endpoints by tag(s)' },
        limit: { type: 'number', description: 'Max endpoints to include (default 100)', default: 100 },
        offset: { type: 'number', description: 'Pagination offset (default 0)', default: 0 },
        specId: { type: 'string', description: 'Optional specId (defaults to active spec)' },
      },
    },
  },
  {
    name: 'search_request_body_properties',
    description: 'Cycle-safe deep search through request body (and optionally response) schemas to find properties by name, type, regex pattern, or required flag.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        propertyName: { type: 'string', description: 'Partial or exact property name to match (case-insensitive)' },
        propertyType: { type: 'string', description: 'Property type (string, number, integer, boolean, array, object)' },
        schemaPattern: { type: 'string', description: 'Safe regex pattern to match against property name or description' },
        required: { type: 'boolean', description: 'Filter by required flag' },
        methods: { type: 'array', items: { type: 'string' }, description: 'Filter by HTTP methods' },
        includeResponses: { type: 'boolean', description: 'Also search response body schemas', default: false },
        limit: { type: 'number', description: 'Max property matches to return (default 50)', default: 50 },
        offset: { type: 'number', description: 'Pagination offset (default 0)', default: 0 },
        specId: { type: 'string', description: 'Optional specId (defaults to active spec)' },
      },
    },
  },
  {
    name: 'generate_typescript_types',
    description: 'Generate valid TypeScript interfaces/types (and optional Zod schemas or class-validator decorators) from OpenAPI 2.0/3.0/3.1 schemas.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        schemaName: { type: 'string', description: 'Specific component schema name (omit for all schemas)' },
        includeRequestBodies: { type: 'boolean', default: true },
        includeResponses: { type: 'boolean', default: true },
        exportFormat: { type: 'string', enum: ['individual', 'merged'], default: 'individual' },
        addValidation: { type: 'boolean', description: 'Add class-validator decorators', default: false },
        includeZod: { type: 'boolean', description: 'Also emit matching Zod runtime validation schemas', default: false },
        limit: { type: 'number', description: 'Max type declarations to return (default 100)', default: 100 },
        offset: { type: 'number', description: 'Pagination offset (default 0)', default: 0 },
        specId: { type: 'string', description: 'Optional specId (defaults to active spec)' },
      },
    },
  },
  {
    name: 'find_schema_dependencies',
    description: 'Trace schema dependency graph (dependencies, dependents, circular references, and referencing endpoints) in O(1) from the precomputed index.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        schemaName: { type: 'string', description: 'Component schema name to inspect' },
        direction: { type: 'string', enum: ['dependencies', 'dependents', 'both'], default: 'both' },
        depth: { type: 'number', description: 'Maximum traversal depth (default 5)', default: 5 },
        specId: { type: 'string', description: 'Optional specId (defaults to active spec)' },
      },
      required: ['schemaName'],
    },
  },
  {
    name: 'validate_request_examples',
    description: 'Validate request body, response body, and parameter examples (both `example` and `examples` maps) against their OpenAPI/JSON schemas.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        endpoint: { type: 'string', description: 'Specific endpoint ("METHOD:/path" or "METHOD /path")' },
        strictMode: { type: 'boolean', description: 'Fail on undeclared additional properties', default: false },
        specId: { type: 'string', description: 'Optional specId (defaults to active spec)' },
      },
    },
  },
  {
    name: 'extract_auth_patterns',
    description: 'Analyze authentication schemes, global-to-operation security inheritance, explicit public opt-outs, and OAuth2 scope usage/gaps.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        includeEndpointMapping: { type: 'boolean', default: true },
        analyzeScopes: { type: 'boolean', default: true },
        limit: { type: 'number', description: 'Max endpoints in mapping (default 100)', default: 100 },
        offset: { type: 'number', description: 'Pagination offset (default 0)', default: 0 },
        specId: { type: 'string', description: 'Optional specId (defaults to active spec)' },
      },
    },
  },
  {
    name: 'generate_mock_data',
    description: 'Generate cycle-safe realistic mock data for a component schema or endpoint request/response with optional deterministic seed.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        schemaName: { type: 'string', description: 'Component schema name' },
        endpoint: { type: 'string', description: 'Endpoint in "METHOD:/path" format' },
        target: { type: 'string', enum: ['request', 'response'], description: 'Generate for endpoint requestBody or response (default: request)', default: 'request' },
        statusCode: { type: 'string', description: 'Response status code when target="response" (default: first 2xx)' },
        count: { type: 'number', description: 'Number of mock items (1-50, default 3)', default: 3 },
        realistic: { type: 'boolean', default: true },
        seed: { type: 'number', description: 'Optional numeric PRNG seed for deterministic output' },
        format: { type: 'string', enum: ['json', 'javascript', 'typescript'], default: 'json' },
        specId: { type: 'string', description: 'Optional specId (defaults to active spec)' },
      },
    },
  },
  {
    name: 'find_unused_schemas',
    description: 'Identify component schemas that are unreachable from any path operation or webhook (accords with transitive reachability).',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        includeIndirectReferences: { type: 'boolean', default: true },
        specId: { type: 'string', description: 'Optional specId (defaults to active spec)' },
      },
    },
  },
  {
    name: 'analyze_schema_evolution',
    description: 'Assess schema extensibility, breaking-change risk, and versioning recommendations with pagination.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        schemaName: { type: 'string', description: 'Specific schema name (omit to analyze all schemas)' },
        suggestVersioning: { type: 'boolean', default: true },
        limit: { type: 'number', description: 'Max schemas to return (default 50)', default: 50 },
        offset: { type: 'number', description: 'Pagination offset (default 0)', default: 0 },
        specId: { type: 'string', description: 'Optional specId (defaults to active spec)' },
      },
    },
  },
  // --- 4 New High-Value v2.0 Tools ---
  {
    name: 'get_schema_details',
    description: 'Inspect a single component schema with cycle-safe resolved structure, dependencies, dependents, referencing endpoints, TypeScript type, and sample mock JSON.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        schemaName: { type: 'string', description: 'Component schema name' },
        maxDepth: { type: 'number', description: 'Max $ref dereference depth (1-10, default 4)', default: 4 },
        includeTypeScript: { type: 'boolean', default: true },
        includeMock: { type: 'boolean', default: true },
        specId: { type: 'string', description: 'Optional specId (defaults to active spec)' },
      },
      required: ['schemaName'],
    },
  },
  {
    name: 'get_endpoint_bundle',
    description: 'One-shot AI coding agent bundle for an endpoint: returns resolved contract (base URL, auth, parameters, req/res schemas), TypeScript types (+ optional Zod), runnable code snippet, and sample request/response payloads in a single call.',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        method: { type: 'string', description: 'HTTP method (or omit if using operationId)' },
        path: { type: 'string', description: 'Endpoint path (or omit if using operationId)' },
        operationId: { type: 'string', description: 'Alternative lookup by operationId' },
        language: {
          type: 'string',
          enum: ['curl', 'javascript', 'python', 'typescript', 'go', 'httpie'],
          default: 'typescript',
        },
        includeZod: { type: 'boolean', default: false },
        maxDepth: { type: 'number', default: 4 },
        specId: { type: 'string', description: 'Optional specId (defaults to active spec)' },
      },
    },
  },
  {
    name: 'diff_specs',
    description: 'Compare two OpenAPI specifications to detect breaking changes, non-breaking additions, and recommended semantic version bump (major/minor/patch/none).',
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        baseSpecId: { type: 'string', description: 'Base specId in store (defaults to active spec)' },
        targetSpecId: { type: 'string', description: 'Target specId in store (if already loaded)' },
        targetSource: { type: 'string', description: 'Alternative target spec text, file path, or URL to compare against base' },
        targetSourceType: { type: 'string', enum: ['text', 'file', 'url'], default: 'text' },
      },
    },
  },
  {
    name: 'list_specs',
    description: 'Manage multiple loaded OpenAPI specifications: list all loaded specs, switch the active specId, or remove a spec.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'switch', 'remove'], default: 'list' },
        specId: { type: 'string', description: 'Required when action is "switch" or "remove"' },
      },
    },
  },
];

// Zod input schemas for runtime argument validation
const LoadSpecArgsSchema = z.object({
  source: z.string().min(1, 'source is required'),
  sourceType: z.enum(['text', 'url', 'file']).default('text'),
  specId: z.string().optional(),
  name: z.string().optional(),
  watch: z.boolean().default(false),
});

const SearchEndpointsArgsSchema = z.object({
  query: z.string().optional(),
  methods: z.array(z.string()).optional(),
  tags: z.array(z.string()).optional(),
  complexity: z.array(z.enum(['low', 'medium', 'high'])).optional(),
  deprecated: z.boolean().optional(),
  hasParameters: z.boolean().optional(),
  hasRequestBody: z.boolean().optional(),
  security: z.array(z.string()).optional(),
  limit: z.number().int().min(1).max(200).default(20),
  offset: z.number().int().min(0).default(0),
  compact: z.boolean().default(false),
  specId: z.string().optional(),
});

export interface ToolHandlerOptions extends SpecStoreOptions {
  store?: SpecStore;
  onSpecLoaded?: (spec: OpenAPISpec, endpoints: EndpointData[], entry: LoadedSpecEntry) => void;
}

export class OpenAPIToolHandlers {
  public readonly store: SpecStore;
  public readonly parser: OpenAPIParser;
  private readonly onSpecLoaded?: (spec: OpenAPISpec, endpoints: EndpointData[], entry: LoadedSpecEntry) => void;

  constructor(options: ToolHandlerOptions = {}) {
    this.store = options.store ?? new SpecStore(options);
    this.parser = new OpenAPIParser();
    this.onSpecLoaded = options.onSpecLoaded;
  }

  public get currentEntry(): LoadedSpecEntry | null {
    return this.store.getActive();
  }

  public get currentIndex(): SpecIndex | null {
    return this.store.getActive()?.index ?? null;
  }

  public get currentSpec(): OpenAPISpec | null {
    return this.store.getActive()?.index.spec ?? null;
  }

  public get currentEndpoints(): EndpointData[] {
    return this.store.getActive()?.index.endpoints ?? [];
  }

  /**
   * Parse and load a spec directly into the shared store (used by HTTP `/api/sync`).
   */
  public async loadSpecFromText(content: string, options: LoadSpecOptions = {}): Promise<LoadSpecResult> {
    return this.store.loadFromText(content, options);
  }

  private requireEntry(specId?: string): LoadedSpecEntry {
    const entry = this.store.get(specId);
    if (!entry) {
      throw new Error(
        specId
          ? `Spec "${specId}" is not loaded. Use load_openapi_spec or list_specs.`
          : 'No OpenAPI specification loaded. Please load a spec first using load_openapi_spec.'
      );
    }
    return entry;
  }

  private resolveEndpoint(
    index: SpecIndex,
    args: { method?: string; path?: string; operationId?: string }
  ): EndpointData {
    if (args.operationId) {
      const byOp = index.getEndpointByOperationId(args.operationId);
      if (!byOp) {
        throw new Error(`Endpoint with operationId "${args.operationId}" not found.`);
      }
      return byOp;
    }
    if (!args.method || !args.path) {
      throw new Error('Provide either (method and path) or operationId.');
    }
    const ep = index.getEndpoint(args.method, args.path);
    if (!ep) {
      throw new Error(`Endpoint ${args.method.toUpperCase()} ${args.path} not found.`);
    }
    return ep;
  }

  private percentage(count: number, total: number): string {
    return total > 0 ? ((count / total) * 100).toFixed(1) : '0.0';
  }

  public async callTool(name: string, rawArgs: unknown = {}): Promise<any> {
    const args = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as Record<string, any>;

    switch (name) {
      case 'load_openapi_spec':
        return await this.loadOpenAPISpec(args);
      case 'get_api_overview':
        return this.getAPIOverview(args);
      case 'search_endpoints':
        return this.searchEndpoints(args);
      case 'get_endpoint_details':
        return this.getEndpointDetails(args);
      case 'generate_code_examples':
        return this.generateCodeExamples(args);
      case 'get_api_analytics':
        return this.getAPIAnalytics(args);
      case 'validate_api_design':
        return this.validateAPIDesign(args);
      case 'export_documentation':
        return this.exportDocumentation(args);
      case 'search_request_body_properties':
        return this.searchRequestBodyProperties(args);
      case 'generate_typescript_types':
        return this.generateTypeScriptTypesTool(args);
      case 'find_schema_dependencies':
        return this.findSchemaDependencies(args);
      case 'validate_request_examples':
        return this.validateRequestExamples(args);
      case 'extract_auth_patterns':
        return this.extractAuthPatterns(args);
      case 'generate_mock_data':
        return this.generateMockData(args);
      case 'find_unused_schemas':
        return this.findUnusedSchemas(args);
      case 'analyze_schema_evolution':
        return this.analyzeSchemaEvolution(args);
      case 'get_schema_details':
        return this.getSchemaDetails(args);
      case 'get_endpoint_bundle':
        return this.getEndpointBundle(args);
      case 'diff_specs':
        return await this.diffSpecsTool(args);
      case 'list_specs':
        return this.listSpecsTool(args);
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }

  private async loadOpenAPISpec(rawArgs: Record<string, any>) {
    const parsed = LoadSpecArgsSchema.safeParse(rawArgs);
    if (!parsed.success) {
      throw new Error(`Invalid arguments: ${parsed.error.issues.map((i) => i.message).join('; ')}`);
    }

    const { source, sourceType, specId, name, watch } = parsed.data;
    try {
      let result: LoadSpecResult;
      if (sourceType === 'url') {
        result = await this.store.loadFromUrl(source, { specId, name, source: 'mcp' });
      } else if (sourceType === 'file') {
        result = this.store.loadFromFile(source, { specId, name, source: 'mcp', watch });
      } else {
        result = this.store.loadFromText(source, { specId, name, source: 'mcp' });
      }

      const { entry, status } = result;
      if (this.onSpecLoaded && status === 'synced') {
        this.onSpecLoaded(entry.index.spec, entry.index.endpoints, entry);
      }

      const { metadata, index } = entry;
      const analytics = index.analytics;

      return {
        content: [
          {
            type: 'text',
            text: `✅ Successfully loaded OpenAPI specification (${status})!

**API Information:**
- Spec ID: \`${metadata.specId}\` (revision ${metadata.revision}, hash \`${metadata.specHash}\`)
- Title: ${metadata.title}
- Version: ${metadata.version}
- OpenAPI Version: ${metadata.openapiVersion}
- Description: ${index.spec.info.description || 'No description provided'}
- Indexed in: ${metadata.parseTimeMs}ms${watch && sourceType === 'file' ? ' (hot-reload watching active)' : ''}

**Statistics:**
- Total Endpoints: ${analytics.totalEndpoints}
- Component Schemas: ${analytics.totalSchemas}
- Webhooks: ${analytics.totalWebhooks}
- HTTP Methods: ${Object.keys(analytics.methodDistribution).join(', ') || 'None'}
- Tags: ${index.tags.length}
- Deprecated Endpoints: ${analytics.deprecatedCount}`,
          },
        ],
      };
    } catch (error) {
      throw new Error(`Failed to load OpenAPI spec: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  private getAPIOverview(args: Record<string, any>) {
    const entry = this.requireEntry(args.specId);
    const { index, metadata } = entry;
    const analytics = index.analytics;
    const servers = index.spec.servers || [];

    return {
      content: [
        {
          type: 'text',
          text: `# ${index.spec.info.title} - API Overview

## Basic Information
- **Spec ID:** \`${metadata.specId}\` (rev ${metadata.revision}, hash \`${metadata.specHash}\`)
- **Version:** ${index.spec.info.version}
- **OpenAPI Version:** ${index.spec.openapi}
- **Description:** ${index.spec.info.description || 'No description provided'}
- **Servers:** ${servers.length > 0 ? servers.map((s) => `\`${s.url}\`${s.description ? ` (${s.description})` : ''}`).join(', ') : 'None declared'}

## Statistics
- **Total Endpoints:** ${analytics.totalEndpoints}
- **Component Schemas:** ${analytics.totalSchemas}
- **Webhooks:** ${analytics.totalWebhooks}
- **Deprecated Endpoints:** ${analytics.deprecatedCount} (${this.percentage(analytics.deprecatedCount, analytics.totalEndpoints)}%)
- **Secured Endpoints:** ${analytics.securedEndpointCount}/${analytics.totalEndpoints} (${this.percentage(analytics.securedEndpointCount, analytics.totalEndpoints)}%)
- **Average Parameters per Endpoint:** ${analytics.averageParametersPerEndpoint.toFixed(1)}
- **Security Schemes:** ${analytics.securitySchemes.length > 0 ? analytics.securitySchemes.join(', ') : 'None'}

## HTTP Methods Distribution
${
  Object.entries(analytics.methodDistribution)
    .map(([method, count]) => `- **${method}:** ${count} endpoints`)
    .join('\n') || 'No endpoints defined'
}

## Tags (${index.tags.length})
${index.tags.length > 0 ? index.tags.map((tag) => `- ${tag} (${analytics.tagDistribution[tag] || 0})`).join('\n') : 'No tags defined'}

## Complexity Distribution
${
  Object.entries(analytics.complexityDistribution)
    .map(([complexity, count]) => `- **${complexity.charAt(0).toUpperCase() + complexity.slice(1)}:** ${count} endpoints`)
    .join('\n') || 'No endpoints defined'
}

## Top Response Codes
${
  Object.entries(analytics.responseCodeDistribution)
    .sort(([, a], [, b]) => b - a)
    .slice(0, 8)
    .map(([code, count]) => `- **${code}:** ${count} endpoints`)
    .join('\n') || 'No response codes defined'
}`,
        },
      ],
    };
  }

  private searchEndpoints(rawArgs: Record<string, any>) {
    const parsed = SearchEndpointsArgsSchema.safeParse(rawArgs);
    if (!parsed.success) {
      throw new Error(`Invalid search parameters: ${parsed.error.issues.map((i) => i.message).join('; ')}`);
    }
    const opts = parsed.data;
    const entry = this.requireEntry(opts.specId);
    const result = entry.index.searchEndpoints(opts);

    if (opts.compact) {
      const lines = result.items.map(({ endpoint }) => {
        const op = endpoint.operationId ? ` [${endpoint.operationId}]` : '';
        const dep = endpoint.deprecated ? ' (DEPRECATED)' : '';
        return `- \`${endpoint.method} ${endpoint.path}\`${op}${dep} — ${endpoint.summary || 'No summary'}`;
      });
      return {
        content: [
          {
            type: 'text',
            text: `Found **${result.total}** endpoints (showing ${result.items.length}, offset ${result.offset}${result.hasMore ? `, more available with offset=${result.offset + result.items.length}` : ''}):\n\n${lines.join('\n') || '_No matching endpoints._'}`,
          },
        ],
      };
    }

    return {
      content: [
        {
          type: 'text',
          text: `# Search Results

Found **${result.total}** endpoints matching your criteria (showing ${result.items.length}, offset ${result.offset}${result.hasMore ? `, next offset=${result.offset + result.items.length}` : ''}):

${
  result.items
    .map(
      ({ endpoint }) => `## ${endpoint.method} ${endpoint.path}${endpoint.operationId ? ` (\`${endpoint.operationId}\`)` : ''}
- **Summary:** ${endpoint.summary || 'No summary'}
- **Tags:** ${endpoint.tags.join(', ') || 'None'}
- **Complexity:** ${endpoint.complexity || 'Unknown'}
- **Parameters:** ${endpoint.parameters.length}
- **Deprecated:** ${endpoint.deprecated ? 'Yes' : 'No'}
- **Has Request Body:** ${endpoint.requestBody ? 'Yes' : 'No'}
- **Auth:** ${endpoint.effectiveSecurity.length > 0 ? endpoint.effectiveSecurity.map((s) => Object.keys(s).join('+')).join(' | ') : 'None'}${endpoint.description ? `\n- **Description:** ${endpoint.description}` : ''}`
    )
    .join('\n\n') || '_No matching endpoints._'
}`,
        },
      ],
    };
  }

  private getEndpointDetails(args: Record<string, any>) {
    const entry = this.requireEntry(args.specId);
    const index = entry.index;
    const endpoint = this.resolveEndpoint(index, args);
    const resolveRefs = args.resolveRefs !== false;
    const maxDepth = Math.min(Math.max(Number(args.maxDepth ?? 4), 1), 10);

    const baseUrl = resolveBaseUrl(index);

    const paramsSection =
      endpoint.parameters.length > 0
        ? endpoint.parameters
            .map((p) => {
              const resolvedSchema = p.schema
                ? isReference(p.schema)
                  ? index.resolver.resolve<Schema>(p.schema)
                  : p.schema
                : undefined;
              const { types, nullable } = normalizeSchemaTypes(resolvedSchema);
              const typeLabel = types.length > 0 ? `${types.join(' | ')}${nullable ? ' | null' : ''}` : 'any';
              const extras: string[] = [];
              if (resolvedSchema?.format) extras.push(`format: ${resolvedSchema.format}`);
              if (resolvedSchema?.enum) extras.push(`enum: [${resolvedSchema.enum.join(', ')}]`);
              if (resolvedSchema?.default !== undefined) extras.push(`default: ${JSON.stringify(resolvedSchema.default)}`);
              if (resolvedSchema?.minimum !== undefined) extras.push(`min: ${resolvedSchema.minimum}`);
              if (resolvedSchema?.maximum !== undefined) extras.push(`max: ${resolvedSchema.maximum}`);
              return `### \`${p.name}\` (${p.in}${p.required ? ', **required**' : ', optional'}${p.deprecated ? ', deprecated' : ''})
- **Type:** \`${typeLabel}\`${extras.length > 0 ? ` (${extras.join(', ')})` : ''}
- **Description:** ${p.description || 'No description'}`;
            })
            .join('\n\n')
        : 'No parameters';

    let reqBodySection = 'No request body required';
    if (endpoint.requestBody) {
      const parts: string[] = [];
      parts.push(`- **Required:** ${endpoint.requestBody.required ? 'Yes' : 'No'}`);
      if (endpoint.requestBody.description) {
        parts.push(`- **Description:** ${endpoint.requestBody.description}`);
      }
      for (const [mt, media] of Object.entries(endpoint.requestBody.content || {})) {
        const schemaObj = media.schema
          ? resolveRefs
            ? index.resolver.dereferenceSchema(media.schema, { maxDepth })
            : media.schema
          : undefined;
        parts.push(
          `### Media Type: \`${mt}\`\n\`\`\`json\n${JSON.stringify(schemaObj ?? {}, null, 2)}\n\`\`\``
        );
      }
      reqBodySection = parts.join('\n\n');
    }

    const responsesSection = Object.entries(endpoint.responses)
      .map(([code, resp]) => {
        const lines = [`### ${code} — ${resp.description || 'No description'}`];
        if (resp.headers && Object.keys(resp.headers).length > 0) {
          lines.push(`**Headers:** ${Object.keys(resp.headers).map((h) => `\`${h}\``).join(', ')}`);
        }
        if (resp.content) {
          for (const [mt, media] of Object.entries(resp.content)) {
            if (media.schema) {
              const schemaObj = resolveRefs
                ? index.resolver.dereferenceSchema(media.schema, { maxDepth })
                : media.schema;
              lines.push(`**${mt}:**\n\`\`\`json\n${JSON.stringify(schemaObj, null, 2)}\n\`\`\``);
            }
          }
        }
        return lines.join('\n');
      })
      .join('\n\n');

    const authSummary =
      endpoint.effectiveSecurity.length > 0
        ? endpoint.effectiveSecurity
            .map((req) =>
              Object.entries(req)
                .map(([k, scopes]) => (scopes.length > 0 ? `${k} (${scopes.join(', ')})` : k))
                .join(' + ')
            )
            .join(' OR ')
        : endpoint.securityOptOut
          ? 'Public (explicitly opted out via security: [])'
          : 'None';

    return {
      content: [
        {
          type: 'text',
          text: `# ${endpoint.method} ${endpoint.path}

## Overview
- **Full URL:** \`${baseUrl}${endpoint.path}\`
- **Operation ID:** ${endpoint.operationId ? `\`${endpoint.operationId}\`` : 'None'}
- **Summary:** ${endpoint.summary || 'No summary provided'}
- **Description:** ${endpoint.description || 'No description provided'}
- **Tags:** ${endpoint.tags.join(', ') || 'None'}
- **Authentication:** ${authSummary}
- **Deprecated:** ${endpoint.deprecated ? '⚠️ Yes' : '✅ No'}
- **Complexity:** ${endpoint.complexity || 'Unknown'}
- **Referenced Schemas:** ${endpoint.referencedSchemas?.length ? endpoint.referencedSchemas.map((s) => `\`${s}\``).join(', ') : 'None'}

## Parameters (${endpoint.parameters.length})
${paramsSection}

## Request Body
${reqBodySection}

## Responses
${responsesSection || 'No responses declared'}

## Business Context
${endpoint.businessContext || 'No business context available'}`,
        },
      ],
    };
  }

  private generateCodeExamples(args: Record<string, any>) {
    const entry = this.requireEntry(args.specId);
    const endpoint = this.resolveEndpoint(entry.index, args);
    const language = (args.language || 'curl') as CodeExampleLanguage;
    const supported: CodeExampleLanguage[] = ['curl', 'javascript', 'python', 'typescript', 'go', 'httpie'];
    if (!supported.includes(language)) {
      throw new Error(`Unsupported language "${language}". Supported: ${supported.join(', ')}`);
    }

    const example = generateCodeExample(endpoint, entry.index, language);
    const fence = language === 'curl' || language === 'httpie' ? 'bash' : language;

    return {
      content: [
        {
          type: 'text',
          text: `# Code Example: ${endpoint.method} ${endpoint.path}

## ${language.charAt(0).toUpperCase() + language.slice(1)} Example

\`\`\`${fence}
${example}
\`\`\`

## Endpoint Summary
- **Operation ID:** ${endpoint.operationId || 'None'}
- **Summary:** ${endpoint.summary || 'No summary'}
- **Parameters:** ${endpoint.parameters.length}
- **Request Body:** ${endpoint.requestBody ? (endpoint.requestBody.required ? 'Required' : 'Optional') : 'None'}`,
        },
      ],
    };
  }

  private getAPIAnalytics(args: Record<string, any>) {
    const entry = this.requireEntry(args.specId);
    const includeDistributions = args.includeDistributions !== false;
    const analytics = entry.index.analytics;

    let result = `# API Analytics

## Overview Statistics
- **Total Endpoints:** ${analytics.totalEndpoints}
- **Component Schemas:** ${analytics.totalSchemas}
- **Webhooks:** ${analytics.totalWebhooks}
- **Deprecated Endpoints:** ${analytics.deprecatedCount} (${this.percentage(analytics.deprecatedCount, analytics.totalEndpoints)}%)
- **Secured Endpoints:** ${analytics.securedEndpointCount}/${analytics.totalEndpoints} (${this.percentage(analytics.securedEndpointCount, analytics.totalEndpoints)}%)
- **Average Parameters per Endpoint:** ${analytics.averageParametersPerEndpoint.toFixed(1)}
- **Security Schemes:** ${analytics.securitySchemes.length}

## Security Analysis
${
  analytics.securitySchemes.length > 0
    ? `**Security Schemes:** ${analytics.securitySchemes.join(', ')}`
    : '⚠️ **No security schemes detected** - Consider adding authentication'
}`;

    if (includeDistributions) {
      result += `

## Method Distribution
${
  Object.entries(analytics.methodDistribution)
    .sort(([, a], [, b]) => b - a)
    .map(([method, count]) => `- **${method}:** ${count} endpoints (${this.percentage(count, analytics.totalEndpoints)}%)`)
    .join('\n') || 'None'
}

## Complexity Distribution
${
  Object.entries(analytics.complexityDistribution)
    .map(([c, count]) => `- **${c.charAt(0).toUpperCase() + c.slice(1)}:** ${count} endpoints (${this.percentage(count, analytics.totalEndpoints)}%)`)
    .join('\n') || 'None'
}

## Response Code Distribution
${
  Object.entries(analytics.responseCodeDistribution)
    .sort(([, a], [, b]) => b - a)
    .slice(0, 10)
    .map(([code, count]) => `- **${code}:** ${count} endpoints`)
    .join('\n') || 'None'
}

## Tag Distribution (Top 10)
${
  Object.entries(analytics.tagDistribution)
    .sort(([, a], [, b]) => b - a)
    .slice(0, 10)
    .map(([tag, count]) => `- **${tag}:** ${count} endpoints`)
    .join('\n') || 'None'
}`;
    }

    return { content: [{ type: 'text', text: result }] };
  }

  private validateAPIDesign(args: Record<string, any>) {
    const entry = this.requireEntry(args.specId);
    const focus = (args.focus || 'all') as ValidationFocus;
    const format = args.format || 'markdown';
    const limit = Math.min(Math.max(Number(args.limit ?? 50), 1), 200);

    const report = validateApiSpec(entry.index, focus);

    if (format === 'json') {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                ...report,
                diagnostics: report.diagnostics.slice(0, limit),
                truncated: report.diagnostics.length > limit,
              },
              null,
              2
            ),
          },
        ],
      };
    }

    const shown = report.diagnostics.slice(0, limit);
    const sevIcon = (s: string) => (s === 'error' ? '❌' : s === 'warning' ? '⚠️' : 'ℹ️');

    return {
      content: [
        {
          type: 'text',
          text: `# API Design Validation Report

- **Quality Score:** **${report.score}/100**
- **Focus:** ${focus.charAt(0).toUpperCase() + focus.slice(1)}
- **Findings:** ${report.summary.errors} errors, ${report.summary.warnings} warnings, ${report.summary.info} info

## Recommendations
${
  shown.length > 0
    ? shown
        .map(
          (d) =>
            `${sevIcon(d.severity)} **[${d.ruleId}]** (${d.category}) ${d.message}\n  - Pointer: \`${d.pointer}\`${d.suggestion ? `\n  - Fix: ${d.suggestion}` : ''}`
        )
        .join('\n\n')
    : '✅ **Great job!** No issues detected for this focus area.'
}${report.diagnostics.length > limit ? `\n\n_Showing ${limit} of ${report.diagnostics.length} findings._` : ''}

## Summary Statistics
- **Total Endpoints:** ${report.summary.totalEndpoints}
- **Security Coverage:** ${report.summary.securityCoveragePct}%
- **Documentation Coverage:** ${report.summary.documentationCoveragePct}%
- **Tag Coverage:** ${report.summary.tagCoveragePct}%
- **OperationId Coverage:** ${report.summary.operationIdCoveragePct}%`,
        },
      ],
    };
  }

  private exportDocumentation(args: Record<string, any>) {
    const entry = this.requireEntry(args.specId);
    const index = entry.index;
    const format = args.format || 'markdown';
    const includeExamples = args.includeExamples !== false;
    const includeAnalytics = Boolean(args.includeAnalytics);
    const limit = Math.min(Math.max(Number(args.limit ?? 100), 1), 500);
    const offset = Math.max(Number(args.offset ?? 0), 0);

    let endpoints = index.endpoints;
    if (Array.isArray(args.tags) && args.tags.length > 0) {
      const wanted = new Set(args.tags.map((t: string) => t.toLowerCase()));
      endpoints = endpoints.filter((ep) => ep.tags.some((t) => wanted.has(t.toLowerCase())));
    }

    const total = endpoints.length;
    const slice = endpoints.slice(offset, offset + limit);

    if (format === 'summary') {
      return {
        content: [
          {
            type: 'text',
            text: `# ${index.spec.info.title} - API Summary

**Version:** ${index.spec.info.version}
**Total Endpoints:** ${total} (showing ${slice.length}, offset ${offset})

## Endpoints by Method
${Object.entries(index.analytics.methodDistribution)
  .map(([method, count]) => `- ${method}: ${count}`)
  .join('\n')}

## Endpoints
${slice.map((ep) => `- ${ep.method} ${ep.path}${ep.summary ? ` - ${ep.summary}` : ''}`).join('\n')}`,
          },
        ],
      };
    }

    if (format === 'json') {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                api: {
                  title: index.spec.info.title,
                  version: index.spec.info.version,
                  openapi: index.spec.openapi,
                  description: index.spec.info.description,
                  servers: index.spec.servers,
                },
                pagination: { total, offset, limit, hasMore: offset + slice.length < total },
                endpoints: slice.map((ep) => ({
                  method: ep.method,
                  path: ep.path,
                  operationId: ep.operationId,
                  summary: ep.summary,
                  description: ep.description,
                  tags: ep.tags,
                  deprecated: ep.deprecated,
                  complexity: ep.complexity,
                  parameters: ep.parameters.length,
                  hasRequestBody: ep.hasRequestBody,
                  responseCodes: Object.keys(ep.responses),
                })),
                ...(includeAnalytics ? { analytics: index.analytics } : {}),
              },
              null,
              2
            ),
          },
        ],
      };
    }

    let markdown = `# ${index.spec.info.title}

**Version:** ${index.spec.info.version}
**OpenAPI Version:** ${index.spec.openapi}

${index.spec.info.description ? `## Description\n${index.spec.info.description}\n\n` : ''}## Endpoints (${slice.length} of ${total})

`;

    for (const ep of slice) {
      markdown += `### ${ep.method} ${ep.path}\n\n`;
      if (ep.summary) markdown += `**Summary:** ${ep.summary}\n\n`;
      if (ep.description) markdown += `**Description:** ${ep.description}\n\n`;
      if (ep.tags.length > 0) markdown += `**Tags:** ${ep.tags.join(', ')}\n\n`;
      if (ep.deprecated) markdown += `⚠️ **This endpoint is deprecated**\n\n`;
      if (ep.parameters.length > 0) {
        markdown += `**Parameters:**\n`;
        for (const p of ep.parameters) {
          markdown += `- \`${p.name}\` (${p.in}${p.required ? ', required' : ''}) - ${p.description || 'No description'}\n`;
        }
        markdown += '\n';
      }
      markdown += `**Responses:**\n`;
      for (const [code, resp] of Object.entries(ep.responses)) {
        markdown += `- \`${code}\` - ${resp.description}\n`;
      }
      markdown += '\n';
      if (includeExamples) {
        markdown += `**Example:**\n\`\`\`bash\n${generateCodeExample(ep, index, 'curl')}\n\`\`\`\n\n`;
      }
      markdown += '---\n\n';
    }

    if (includeAnalytics) {
      const a = index.analytics;
      markdown += `## Analytics\n\n- **Total Endpoints:** ${a.totalEndpoints}\n- **Schemas:** ${a.totalSchemas}\n- **Deprecated:** ${a.deprecatedCount}\n`;
    }

    return { content: [{ type: 'text', text: markdown }] };
  }

  private searchRequestBodyProperties(args: Record<string, any>) {
    const entry = this.store.get(args.specId);
    if (!entry) {
      return {
        content: [{ type: 'text', text: 'No OpenAPI specification loaded. Please load a spec first.' }],
        isError: true,
      };
    }

    const {
      propertyName,
      propertyType,
      schemaPattern,
      required,
      methods,
      includeResponses = false,
    } = args;
    const limit = Math.min(Math.max(Number(args.limit ?? 50), 1), 200);
    const offset = Math.max(Number(args.offset ?? 0), 0);

    let patternRegex: RegExp | null = null;
    if (schemaPattern) {
      patternRegex = compileSafeRegex(String(schemaPattern), 'i');
    }

    const methodSet = Array.isArray(methods) && methods.length > 0
      ? new Set(methods.map((m: string) => m.toUpperCase()))
      : null;

    const allProps = entry.index.getIndexedProperties(Boolean(includeResponses));
    const matched = allProps.filter((p) => {
      if (methodSet && !methodSet.has(p.method.toUpperCase())) return false;
      if (propertyName && !p.propertyName.toLowerCase().includes(String(propertyName).toLowerCase())) {
        return false;
      }
      if (propertyType && p.propertyType !== propertyType) return false;
      if (typeof required === 'boolean' && p.required !== required) return false;
      if (patternRegex && !patternRegex.test(p.propertyName) && !patternRegex.test(p.description || '')) {
        return false;
      }
      return true;
    });

    const page = matched.slice(offset, offset + limit);

    // Group matches by endpoint+mediaType for clean readability
    const grouped = new Map<string, { endpoint: string; location: string; statusCode?: string; mediaType: string; properties: any[] }>();
    for (const prop of page) {
      const key = `${prop.endpoint}|${prop.location}|${prop.statusCode || ''}|${prop.mediaType}`;
      let grp = grouped.get(key);
      if (!grp) {
        grp = {
          endpoint: prop.endpoint,
          location: prop.location,
          ...(prop.statusCode ? { statusCode: prop.statusCode } : {}),
          mediaType: prop.mediaType,
          properties: [],
        };
        grouped.set(key, grp);
      }
      grp.properties.push({
        propertyName: prop.propertyName,
        propertyType: prop.propertyType,
        path: prop.propertyPath,
        required: prop.required,
        nullable: prop.nullable,
        description: prop.description,
        format: prop.format,
        example: prop.example,
        enum: prop.enum,
      });
    }

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              searchCriteria: { propertyName, propertyType, schemaPattern, required, methods, includeResponses },
              totalMatches: matched.length,
              offset,
              limit,
              hasMore: offset + page.length < matched.length,
              results: Array.from(grouped.values()),
            },
            null,
            2
          ),
        },
      ],
    };
  }

  private generateTypeScriptTypesTool(args: Record<string, any>) {
    const entry = this.store.get(args.specId);
    if (!entry) {
      return {
        content: [{ type: 'text', text: 'No OpenAPI specification loaded. Please load a spec first.' }],
        isError: true,
      };
    }

    const result = generateTypeScriptTypes(entry.index, {
      schemaName: args.schemaName,
      includeRequestBodies: args.includeRequestBodies ?? true,
      includeResponses: args.includeResponses ?? true,
      exportFormat: args.exportFormat ?? 'individual',
      addValidation: Boolean(args.addValidation),
      includeZod: Boolean(args.includeZod),
      limit: args.limit,
      offset: args.offset,
    });

    const footer = result.hasMore
      ? `\n\n// Showing ${result.returnedDeclarations} of ${result.totalDeclarations} declarations. Pass offset=${(args.offset ?? 0) + result.returnedDeclarations} for more.`
      : '';

    return {
      content: [{ type: 'text', text: result.code + footer }],
    };
  }

  private findSchemaDependencies(args: Record<string, any>) {
    const entry = this.store.get(args.specId);
    if (!entry || entry.index.schemaNames.length === 0) {
      return {
        content: [{ type: 'text', text: 'No OpenAPI specification or schemas loaded.' }],
        isError: true,
      };
    }

    const { schemaName, direction = 'both', depth = 5 } = args;
    const index = entry.index;

    if (!schemaName || !index.getSchema(schemaName)) {
      return {
        content: [{ type: 'text', text: `Schema '${schemaName}' not found.` }],
        isError: true,
      };
    }

    const maxDepth = Math.min(Math.max(Number(depth), 1), 15);
    const depsInfo = direction === 'dependents' ? { dependencies: [], cycles: [] } : index.getSchemaDependencies(schemaName, maxDepth);
    const dependents = direction === 'dependencies' ? [] : index.getSchemaDependents(schemaName, maxDepth);

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              schema: schemaName,
              dependencies: depsInfo.dependencies.length > 0 ? depsInfo.dependencies : undefined,
              dependents: dependents.length > 0 ? dependents : undefined,
              cycles: depsInfo.cycles.length > 0 ? depsInfo.cycles : undefined,
              usedByEndpoints: index.schemaUsedByEndpoints.get(schemaName) || [],
              dependencyTree:
                direction !== 'dependents' ? index.buildDependencyTree(schemaName, maxDepth) : undefined,
            },
            null,
            2
          ),
        },
      ],
    };
  }

  private validateRequestExamples(args: Record<string, any>) {
    const entry = this.store.get(args.specId);
    if (!entry) {
      return {
        content: [{ type: 'text', text: 'No OpenAPI specification loaded.' }],
        isError: true,
      };
    }

    const report = validateSpecExamples(entry.index, {
      endpoint: args.endpoint,
      strictMode: Boolean(args.strictMode),
    });

    return {
      content: [{ type: 'text', text: JSON.stringify(report, null, 2) }],
    };
  }

  private extractAuthPatterns(args: Record<string, any>) {
    const entry = this.store.get(args.specId);
    if (!entry) {
      return {
        content: [{ type: 'text', text: 'No OpenAPI specification loaded.' }],
        isError: true,
      };
    }

    const report = analyzeAuthPatterns(entry.index, {
      includeEndpointMapping: args.includeEndpointMapping !== false,
      analyzeScopes: args.analyzeScopes !== false,
      limit: args.limit,
      offset: args.offset,
    });

    return {
      content: [{ type: 'text', text: JSON.stringify(report, null, 2) }],
    };
  }

  private generateMockData(args: Record<string, any>) {
    const entry = this.store.get(args.specId);
    if (!entry) {
      return {
        content: [{ type: 'text', text: 'No OpenAPI specification loaded.' }],
        isError: true,
      };
    }

    const index = entry.index;
    const {
      schemaName,
      endpoint,
      target = 'request',
      statusCode,
      count = 3,
      realistic = true,
      seed,
      format = 'json',
    } = args;

    const clampedCount = Math.min(Math.max(Number(count), 1), 50);
    let targetSchema: any = null;

    if (schemaName) {
      targetSchema = index.getSchema(schemaName);
      if (!targetSchema) {
        return {
          content: [{ type: 'text', text: `Schema '${schemaName}' not found.` }],
          isError: true,
        };
      }
    } else if (endpoint) {
      const colonIdx = String(endpoint).indexOf(':');
      const method = colonIdx > 0 ? endpoint.slice(0, colonIdx).trim() : '';
      const path = colonIdx > 0 ? endpoint.slice(colonIdx + 1).trim() : '';
      const ep = index.getEndpoint(method, path);
      if (!ep) {
        return {
          content: [{ type: 'text', text: `Endpoint '${endpoint}' not found.` }],
          isError: true,
        };
      }

      if (target === 'response') {
        const chosenCode =
          statusCode ||
          Object.keys(ep.responses).find((c) => c.startsWith('2')) ||
          Object.keys(ep.responses)[0];
        const resp = chosenCode ? ep.responses[chosenCode] : undefined;
        const firstMedia = resp?.content ? Object.values(resp.content)[0] : undefined;
        targetSchema = firstMedia?.schema;
      } else if (ep.requestBody?.content) {
        const firstMedia = Object.values(ep.requestBody.content)[0];
        targetSchema = firstMedia?.schema;
      }
    } else {
      return {
        content: [{ type: 'text', text: 'Provide either schemaName or endpoint.' }],
        isError: true,
      };
    }

    const mockData = targetSchema
      ? Array.from({ length: clampedCount }, (_, i) =>
          generateMockValue(targetSchema, index, {
            realistic,
            seed: seed !== undefined ? Number(seed) + i : undefined,
          })
        )
      : [];

    let output: string;
    switch (format) {
      case 'javascript':
        output = `const mockData = ${JSON.stringify(mockData, null, 2)};`;
        break;
      case 'typescript': {
        const typeName = schemaName || 'MockData';
        output = `const mockData: ${typeName}[] = ${JSON.stringify(mockData, null, 2)} as ${typeName}[];`;
        break;
      }
      default:
        output = JSON.stringify(mockData, null, 2);
    }

    return { content: [{ type: 'text', text: output }] };
  }

  private findUnusedSchemas(args: Record<string, any>) {
    const entry = this.store.get(args.specId);
    if (!entry || entry.index.schemaNames.length === 0) {
      return {
        content: [{ type: 'text', text: 'No OpenAPI specification or schemas loaded.' }],
        isError: true,
      };
    }

    const report = entry.index.getUnusedSchemas(args.includeIndirectReferences !== false);
    return {
      content: [{ type: 'text', text: JSON.stringify(report, null, 2) }],
    };
  }

  private analyzeSchemaEvolution(args: Record<string, any>) {
    const entry = this.store.get(args.specId);
    if (!entry || entry.index.schemaNames.length === 0) {
      return {
        content: [{ type: 'text', text: 'No OpenAPI specification or schemas loaded.' }],
        isError: true,
      };
    }

    const index = entry.index;
    const { schemaName, suggestVersioning = true } = args;

    const analyzeOne = (name: string) => {
      const raw = index.getSchema(name);
      const schema = (isReference(raw) ? index.resolver.resolve<Schema>(raw) : raw) || {};
      const extensibility = assessExtensibility(schema);
      const breakingChangeRisk = assessBreakingChangeRisk(schema);
      const dependentsCount = index.getSchemaDependents(name, 3).length;
      const usedByEndpoints = index.schemaUsedByEndpoints.get(name)?.length || 0;

      return {
        schemaName: name,
        extensibility,
        breakingChangeRisk,
        blastRadius: {
          dependentSchemas: dependentsCount,
          endpointsUsingSchema: usedByEndpoints,
        },
        versioningStrategy: suggestVersioning
          ? suggestVersioningStrategy(schema, extensibility)
          : undefined,
        evolutionRecommendations: generateEvolutionRecommendations(schema),
      };
    };

    if (schemaName) {
      if (!index.getSchema(schemaName)) {
        return {
          content: [{ type: 'text', text: `Schema '${schemaName}' not found.` }],
          isError: true,
        };
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(analyzeOne(schemaName), null, 2) }],
      };
    }

    const limit = Math.min(Math.max(Number(args.limit ?? 50), 1), 200);
    const offset = Math.max(Number(args.offset ?? 0), 0);
    const allNames = index.schemaNames;
    const pageNames = allNames.slice(offset, offset + limit);
    const analyses = pageNames.map(analyzeOne);

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              overallAnalysis: {
                totalSchemas: allNames.length,
                returned: analyses.length,
                offset,
                hasMore: offset + analyses.length < allNames.length,
                highRiskSchemas: analyses.filter((a) => a.breakingChangeRisk === 'high').length,
                recommendationsCount: analyses.reduce((sum, a) => sum + a.evolutionRecommendations.length, 0),
              },
              schemaAnalyses: analyses,
            },
            null,
            2
          ),
        },
      ],
    };
  }

  // --- New v2.0 Tools ---

  private getSchemaDetails(args: Record<string, any>) {
    const entry = this.requireEntry(args.specId);
    const index = entry.index;
    const schemaName = String(args.schemaName || '');
    const raw = index.getSchema(schemaName);
    if (!raw) {
      return {
        content: [{ type: 'text', text: `Schema '${schemaName}' not found.` }],
        isError: true,
      };
    }

    const maxDepth = Math.min(Math.max(Number(args.maxDepth ?? 4), 1), 10);
    const dereferenced = index.resolver.dereferenceSchema(raw, { maxDepth });
    const { dependencies, cycles } = index.getSchemaDependencies(schemaName, maxDepth);
    const dependents = index.getSchemaDependents(schemaName, maxDepth);
    const usedByEndpoints = index.schemaUsedByEndpoints.get(schemaName) || [];

    const payload: Record<string, unknown> = {
      schemaName,
      dereferenced,
      dependencies,
      dependents,
      cycles: cycles.length > 0 ? cycles : undefined,
      usedByEndpoints,
    };

    if (args.includeTypeScript !== false) {
      payload.typescript = generateTypeScriptTypes(index, {
        schemaName,
        includeRequestBodies: false,
        includeResponses: false,
        exportFormat: 'merged',
      }).code;
    }

    if (args.includeMock !== false) {
      payload.sampleMock = generateMockValue(raw, index, { seed: 42, realistic: true });
    }

    return {
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    };
  }

  private getEndpointBundle(args: Record<string, any>) {
    const entry = this.requireEntry(args.specId);
    const index = entry.index;
    const endpoint = this.resolveEndpoint(index, args);
    const language = (args.language || 'typescript') as CodeExampleLanguage;
    const maxDepth = Math.min(Math.max(Number(args.maxDepth ?? 4), 1), 10);
    const includeZod = Boolean(args.includeZod);

    // Collect TypeScript types for all schemas referenced by this endpoint (plus direct transitive deps)
    const relevantSchemas = new Set<string>();
    for (const s of endpoint.referencedSchemas || []) {
      relevantSchemas.add(s);
      for (const dep of index.getSchemaDependencies(s, 3).dependencies) {
        relevantSchemas.add(dep);
      }
    }

    const typeBlocks: string[] = [];
    for (const sName of Array.from(relevantSchemas).sort()) {
      const gen = generateTypeScriptTypes(index, {
        schemaName: sName,
        includeRequestBodies: false,
        includeResponses: false,
        exportFormat: 'merged',
        includeZod,
      });
      typeBlocks.push(gen.code);
    }

    const reqMedia = endpoint.requestBody?.content?.['application/json'] ||
      (endpoint.requestBody?.content ? Object.values(endpoint.requestBody.content)[0] : undefined);
    const okResp =
      endpoint.responses['200'] ||
      endpoint.responses['201'] ||
      Object.values(endpoint.responses)[0];
    const respMedia = okResp?.content?.['application/json'] ||
      (okResp?.content ? Object.values(okResp.content)[0] : undefined);

    const bundle = {
      endpoint: {
        method: endpoint.method,
        path: endpoint.path,
        fullUrl: `${resolveBaseUrl(index)}${endpoint.path}`,
        operationId: endpoint.operationId,
        summary: endpoint.summary,
        description: endpoint.description,
        deprecated: endpoint.deprecated,
        tags: endpoint.tags,
        effectiveSecurity: endpoint.effectiveSecurity,
      },
      parameters: endpoint.parameters.map((p) => ({
        name: p.name,
        in: p.in,
        required: Boolean(p.required),
        description: p.description,
        type: schemaToTypeScriptInline(p.schema, index),
      })),
      requestBody: reqMedia?.schema
        ? {
            required: Boolean(endpoint.requestBody?.required),
            schema: index.resolver.dereferenceSchema(reqMedia.schema, { maxDepth }),
            sample: generateMockValue(reqMedia.schema, index, { seed: 42, realistic: true }),
          }
        : null,
      primaryResponse: respMedia?.schema
        ? {
            schema: index.resolver.dereferenceSchema(respMedia.schema, { maxDepth }),
            sample: generateMockValue(respMedia.schema, index, { seed: 42, realistic: true }),
          }
        : null,
      types: typeBlocks.join('\n\n') || null,
      codeExample: {
        language,
        code: generateCodeExample(endpoint, index, language),
      },
    };

    return {
      content: [{ type: 'text', text: JSON.stringify(bundle, null, 2) }],
    };
  }

  private async diffSpecsTool(args: Record<string, any>) {
    const baseEntry = this.requireEntry(args.baseSpecId);

    let targetIndex: SpecIndex;
    if (args.targetSpecId) {
      targetIndex = this.requireEntry(args.targetSpecId).index;
    } else if (args.targetSource) {
      const tempStore = new SpecStore({
        rootDir: this.store.rootDir,
        allowPrivateNetwork: this.store.allowPrivateNetwork,
      });
      const sourceType = args.targetSourceType || 'text';
      if (sourceType === 'url') {
        targetIndex = (await tempStore.loadFromUrl(args.targetSource)).entry.index;
      } else if (sourceType === 'file') {
        targetIndex = tempStore.loadFromFile(args.targetSource).entry.index;
      } else {
        targetIndex = tempStore.loadFromText(args.targetSource).entry.index;
      }
    } else {
      throw new Error('Provide either targetSpecId (another loaded spec) or targetSource to diff against.');
    }

    const report = diffSpecs(baseEntry.index, targetIndex);
    return {
      content: [{ type: 'text', text: JSON.stringify(report, null, 2) }],
    };
  }

  private listSpecsTool(args: Record<string, any>) {
    const action = args.action || 'list';

    if (action === 'switch') {
      if (!args.specId) throw new Error('specId is required when action is "switch".');
      const entry = this.store.switchActive(args.specId);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              { status: 'switched', activeSpecId: entry.metadata.specId, metadata: entry.metadata },
              null,
              2
            ),
          },
        ],
      };
    }

    if (action === 'remove') {
      if (!args.specId) throw new Error('specId is required when action is "remove".');
      const removed = this.store.remove(args.specId);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              { status: removed ? 'removed' : 'not_found', specId: args.specId, activeSpecId: this.store.getActiveSpecId() },
              null,
              2
            ),
          },
        ],
      };
    }

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              activeSpecId: this.store.getActiveSpecId(),
              revision: this.store.getRevision(),
              specs: this.store.list(),
            },
            null,
            2
          ),
        },
      ],
    };
  }
}

function assessExtensibility(schema: Schema): 'low' | 'medium' | 'high' {
  let score = 0;
  if (schema.additionalProperties === true) score += 2;
  if (schema.additionalProperties && typeof schema.additionalProperties === 'object') score += 1;
  if (schema.oneOf || schema.anyOf) score += 2;
  if (schema.allOf) score += 1;
  if (score >= 3) return 'high';
  if (score >= 1) return 'medium';
  return 'low';
}

function assessBreakingChangeRisk(schema: Schema): 'low' | 'medium' | 'high' {
  let risk = 0;
  if (schema.required && schema.required.length > 0) risk += 2;
  if (schema.additionalProperties === false) risk += 2;
  if (schema.enum) risk += 1;
  if (schema.pattern) risk += 1;
  if (schema.minimum !== undefined || schema.maximum !== undefined) risk += 1;
  if (risk >= 4) return 'high';
  if (risk >= 2) return 'medium';
  return 'low';
}

function suggestVersioningStrategy(schema: Schema, extensibility: string) {
  const recommendations: string[] = [];
  if (schema.required && schema.required.length > 0) {
    recommendations.push('Keep new fields optional to preserve backward compatibility.');
  }
  if (schema.additionalProperties === false) {
    recommendations.push('Strict additionalProperties: false — bump major version when introducing new fields.');
  }
  if (schema.enum) {
    recommendations.push('Enum removals are breaking; prefer additive values or extensible strings.');
  }
  return {
    strategy: extensibility === 'high' ? 'minor-version-friendly' : 'requires-careful-versioning',
    recommendations,
  };
}

function generateEvolutionRecommendations(schema: Schema): string[] {
  const recs: string[] = [];
  if (!schema.description) recs.push('Add a clear schema description.');
  if (schema.type === 'object' && schema.additionalProperties === undefined) {
    recs.push('Explicitly declare additionalProperties behavior for predictable schema evolution.');
  }
  if (schema.required && schema.required.length > 3) {
    recs.push('High number of required properties increases coupling for clients.');
  }
  if (schema.example === undefined && !schema.examples) {
    recs.push('Add representative examples for contract testing and documentation.');
  }
  return recs;
}
