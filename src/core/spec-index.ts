import {
  AnalyticsData,
  EndpointData,
  OpenAPISpec,
  Reference,
  Schema,
} from '../types/openapi.js';
import { ownGet } from '../security/http-guard.js';
import { extractEndpointsFromSpec } from './parser.js';
import { RefResolver, isReference, normalizeSchemaTypes } from './ref-resolver.js';

export interface EndpointSearchOptions {
  query?: string;
  methods?: string[];
  tags?: string[];
  complexity?: string[];
  deprecated?: boolean;
  hasParameters?: boolean;
  hasRequestBody?: boolean;
  security?: string[];
  limit?: number;
  offset?: number;
}

export interface EndpointSearchHit {
  endpoint: EndpointData;
  score: number;
}

export interface PaginatedResult<T> {
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  items: T[];
}

export interface IndexedSchemaProperty {
  endpoint: string;
  method: string;
  path: string;
  location: 'request' | 'response';
  statusCode?: string;
  mediaType: string;
  propertyName: string;
  propertyType: string;
  propertyPath: string;
  required: boolean;
  description?: string;
  format?: string;
  example?: unknown;
  enum?: unknown[];
  nullable?: boolean;
}

interface IndexedEndpointDoc {
  endpoint: EndpointData;
  pathLower: string;
  opIdLower: string;
  summaryLower: string;
  descLower: string;
  tagsLower: string[];
  paramNamesLower: string[];
  schemaNamesLower: string[];
  tokens: Map<string, number>; // token -> highest field weight
}

function tokenize(text: string): string[] {
  if (!text) return [];
  // Split camelCase, snake_case, kebab-case, slashes, braces, punctuation
  const splitCamel = text.replace(/([a-z0-9])([A-Z])/g, '$1 $2');
  return splitCamel
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 0);
}

export class SpecIndex {
  public readonly spec: OpenAPISpec;
  public readonly resolver: RefResolver;
  public readonly endpoints: EndpointData[];
  public readonly endpointByKey: Map<string, EndpointData>;
  public readonly endpointByOperationId: Map<string, EndpointData>;
  public readonly endpointsByTag: Map<string, EndpointData[]>;
  public readonly schemas: Record<string, Schema | Reference>;
  public readonly schemaNames: string[];
  public readonly schemaDirectDeps: Map<string, Set<string>>;
  public readonly schemaDirectDependents: Map<string, Set<string>>;
  public readonly schemaUsedByEndpoints: Map<string, string[]>;
  public readonly reachableSchemasFromApi: Set<string>;
  public readonly tags: string[];
  public readonly methods: string[];
  public readonly statusCodes: string[];
  public readonly analytics: AnalyticsData;

  private readonly docs: IndexedEndpointDoc[];
  private readonly invertedIndex: Map<string, Array<{ docIdx: number; weight: number }>>;
  private cachedRequestProperties: IndexedSchemaProperty[] | null = null;
  private cachedAllProperties: IndexedSchemaProperty[] | null = null;

  constructor(spec: OpenAPISpec) {
    this.spec = spec;
    this.resolver = new RefResolver(spec);
    this.endpoints = extractEndpointsFromSpec(spec, this.resolver);

    this.endpointByKey = new Map();
    this.endpointByOperationId = new Map();
    this.endpointsByTag = new Map();
    this.schemaUsedByEndpoints = new Map();

    const tagSet = new Set<string>();
    const methodSet = new Set<string>();
    const statusCodeSet = new Set<string>();

    if (Array.isArray(spec.tags)) {
      for (const t of spec.tags) {
        if (t?.name) tagSet.add(t.name);
      }
    }

    for (const ep of this.endpoints) {
      this.endpointByKey.set(`${ep.method.toUpperCase()}:${ep.path}`, ep);
      if (ep.operationId) {
        this.endpointByOperationId.set(ep.operationId, ep);
        this.endpointByOperationId.set(ep.operationId.toLowerCase(), ep);
      }
      methodSet.add(ep.method.toUpperCase());
      for (const tag of ep.tags) {
        tagSet.add(tag);
        let list = this.endpointsByTag.get(tag);
        if (!list) {
          list = [];
          this.endpointsByTag.set(tag, list);
        }
        list.push(ep);
      }
      for (const code of Object.keys(ep.responses)) {
        statusCodeSet.add(code);
      }
    }

    this.tags = Array.from(tagSet).sort();
    this.methods = Array.from(methodSet).sort();
    this.statusCodes = Array.from(statusCodeSet).sort();

    // Schema graph (built in O(S) once)
    this.schemas = spec.components?.schemas || {};
    this.schemaNames = Object.keys(this.schemas).sort();
    this.schemaDirectDeps = new Map();
    this.schemaDirectDependents = new Map();

    for (const name of this.schemaNames) {
      this.schemaDirectDeps.set(name, new Set());
      this.schemaDirectDependents.set(name, new Set());
    }

    for (const name of this.schemaNames) {
      const schemaObj = ownGet(this.schemas, name);
      if (!schemaObj) continue;
      const refs = this.resolver.extractDirectSchemaRefs(schemaObj);
      const depSet = this.schemaDirectDeps.get(name)!;
      for (const refName of refs) {
        if (ownGet(this.schemas, refName) !== undefined) {
          depSet.add(refName);
          this.schemaDirectDependents.get(refName)?.add(name);
        }
      }
    }

    // Strict reachability from paths + webhooks (fixes false negatives from orphaned schemas referencing each other!)
    const directRootSchemas = new Set<string>();
    for (const ep of this.endpoints) {
      const epId = `${ep.method} ${ep.path}`;
      const seenForEp = new Set<string>();
      const queue = [...(ep.referencedSchemas || [])];
      for (const s of queue) directRootSchemas.add(s);

      while (queue.length > 0) {
        const curr = queue.pop()!;
        if (seenForEp.has(curr)) continue;
        seenForEp.add(curr);
        let epList = this.schemaUsedByEndpoints.get(curr);
        if (!epList) {
          epList = [];
          this.schemaUsedByEndpoints.set(curr, epList);
        }
        epList.push(epId);
        const deps = this.schemaDirectDeps.get(curr);
        if (deps) {
          for (const d of deps) {
            if (!seenForEp.has(d)) queue.push(d);
          }
        }
      }
    }

    if (spec.webhooks) {
      for (const refName of this.resolver.extractDirectSchemaRefs(spec.webhooks)) {
        directRootSchemas.add(refName);
      }
    }

    // Transitive closure from root API refs
    this.reachableSchemasFromApi = new Set<string>();
    const bfsQueue = Array.from(directRootSchemas);
    while (bfsQueue.length > 0) {
      const curr = bfsQueue.pop()!;
      if (this.reachableSchemasFromApi.has(curr)) continue;
      if (ownGet(this.schemas, curr) === undefined) continue;
      this.reachableSchemasFromApi.add(curr);
      const deps = this.schemaDirectDeps.get(curr);
      if (deps) {
        for (const dep of deps) {
          if (!this.reachableSchemasFromApi.has(dep)) {
            bfsQueue.push(dep);
          }
        }
      }
    }

    // Build weighted search index
    this.docs = [];
    this.invertedIndex = new Map();
    this.buildSearchIndex();

    // Precompute analytics once
    this.analytics = this.computeAnalytics();
  }

  private buildSearchIndex(): void {
    const addTokens = (map: Map<string, number>, text: string | undefined, weight: number) => {
      if (!text) return;
      for (const tok of tokenize(text)) {
        const prev = map.get(tok) ?? 0;
        if (weight > prev) map.set(tok, weight);
      }
    };

    this.endpoints.forEach((ep, idx) => {
      const tokens = new Map<string, number>();
      addTokens(tokens, ep.operationId, 10);
      addTokens(tokens, ep.path, 8);
      addTokens(tokens, ep.summary, 6);
      for (const tag of ep.tags) addTokens(tokens, tag, 5);
      for (const p of ep.parameters) addTokens(tokens, p.name, 4);
      for (const s of ep.referencedSchemas || []) addTokens(tokens, s, 4);
      addTokens(tokens, ep.description, 2);

      for (const [tok, weight] of tokens.entries()) {
        let posting = this.invertedIndex.get(tok);
        if (!posting) {
          posting = [];
          this.invertedIndex.set(tok, posting);
        }
        posting.push({ docIdx: idx, weight });
      }

      this.docs.push({
        endpoint: ep,
        pathLower: ep.path.toLowerCase(),
        opIdLower: (ep.operationId || '').toLowerCase(),
        summaryLower: (ep.summary || '').toLowerCase(),
        descLower: (ep.description || '').toLowerCase(),
        tagsLower: ep.tags.map((t) => t.toLowerCase()),
        paramNamesLower: ep.parameters.map((p) => p.name.toLowerCase()),
        schemaNamesLower: (ep.referencedSchemas || []).map((s) => s.toLowerCase()),
        tokens,
      });
    });
  }

  private computeAnalytics(): AnalyticsData {
    const methodDistribution: Record<string, number> = {};
    const tagDistribution: Record<string, number> = {};
    const complexityDistribution: Record<string, number> = {};
    const responseCodeDistribution: Record<string, number> = {};
    const securitySchemes = new Set<string>(Object.keys(this.spec.components?.securitySchemes || {}));
    const pathPatterns = new Set<string>();

    let deprecatedCount = 0;
    let totalParameters = 0;
    let securedEndpointCount = 0;
    let unsecuredEndpointCount = 0;

    for (const ep of this.endpoints) {
      methodDistribution[ep.method] = (methodDistribution[ep.method] || 0) + 1;
      for (const tag of ep.tags) {
        tagDistribution[tag] = (tagDistribution[tag] || 0) + 1;
      }
      const comp = ep.complexity || 'medium';
      complexityDistribution[comp] = (complexityDistribution[comp] || 0) + 1;
      for (const code of Object.keys(ep.responses)) {
        responseCodeDistribution[code] = (responseCodeDistribution[code] || 0) + 1;
      }

      if (ep.effectiveSecurity.length > 0) {
        securedEndpointCount++;
        for (const req of ep.effectiveSecurity) {
          for (const scheme of Object.keys(req)) securitySchemes.add(scheme);
        }
      } else {
        unsecuredEndpointCount++;
      }

      const segs = ep.path.split('/').filter(Boolean);
      if (segs.length > 0) {
        pathPatterns.add(`/${segs[0]}`);
        pathPatterns.add(ep.path.replace(/\{[^}]+\}/g, '{id}'));
      }

      if (ep.deprecated) deprecatedCount++;
      totalParameters += ep.parameters.length;
    }

    return {
      totalEndpoints: this.endpoints.length,
      totalSchemas: this.schemaNames.length,
      totalWebhooks: Object.keys(this.spec.webhooks || {}).length,
      methodDistribution,
      tagDistribution,
      complexityDistribution,
      deprecatedCount,
      securitySchemes: Array.from(securitySchemes).sort(),
      securedEndpointCount,
      unsecuredEndpointCount,
      averageParametersPerEndpoint: this.endpoints.length > 0 ? totalParameters / this.endpoints.length : 0,
      pathPatterns: Array.from(pathPatterns).slice(0, 20),
      responseCodeDistribution,
    };
  }

  public getEndpoint(method: string, path: string): EndpointData | undefined {
    return this.endpointByKey.get(`${method.toUpperCase()}:${path}`);
  }

  public getEndpointByOperationId(operationId: string): EndpointData | undefined {
    return (
      this.endpointByOperationId.get(operationId) ??
      this.endpointByOperationId.get(operationId.toLowerCase())
    );
  }

  public getSchema(name: string): Schema | Reference | undefined {
    return ownGet(this.schemas, name);
  }

  /**
   * Transitive dependencies (BFS up to `maxDepth`) with cycle reporting.
   */
  public getSchemaDependencies(schemaName: string, maxDepth = 5): {
    dependencies: string[];
    cycles: string[][];
  } {
    const visited = new Set<string>();
    const dependencies: string[] = [];
    const cycles: string[][] = [];

    const dfs = (curr: string, depth: number, stack: string[]) => {
      if (depth >= maxDepth) return;
      const direct = this.schemaDirectDeps.get(curr);
      if (!direct) return;
      for (const next of direct) {
        if (stack.includes(next)) {
          cycles.push([...stack.slice(stack.indexOf(next)), next]);
          continue;
        }
        if (!visited.has(next)) {
          visited.add(next);
          dependencies.push(next);
        }
        dfs(next, depth + 1, [...stack, next]);
      }
    };

    dfs(schemaName, 0, [schemaName]);
    return { dependencies: dependencies.sort(), cycles };
  }

  /**
   * Reverse transitive dependents (schemas that depend on `schemaName`).
   */
  public getSchemaDependents(schemaName: string, maxDepth = 5): string[] {
    const visited = new Set<string>([schemaName]);
    const dependents: string[] = [];
    let frontier = [schemaName];

    for (let depth = 0; depth < maxDepth && frontier.length > 0; depth++) {
      const nextFrontier: string[] = [];
      for (const curr of frontier) {
        const rev = this.schemaDirectDependents.get(curr);
        if (!rev) continue;
        for (const parent of rev) {
          if (!visited.has(parent)) {
            visited.add(parent);
            dependents.push(parent);
            nextFrontier.push(parent);
          }
        }
      }
      frontier = nextFrontier;
    }

    return dependents.sort();
  }

  public buildDependencyTree(
    schemaName: string,
    maxDepth = 5,
    ancestors = new Set<string>(),
    depth = 0
  ): Record<string, unknown> {
    if (ancestors.has(schemaName)) {
      return { name: schemaName, circular: true };
    }
    if (depth >= maxDepth || ownGet(this.schemas, schemaName) === undefined) {
      return { name: schemaName, truncated: depth >= maxDepth };
    }

    const nextAncestors = new Set(ancestors);
    nextAncestors.add(schemaName);
    const direct = Array.from(this.schemaDirectDeps.get(schemaName) || []).sort();

    return {
      name: schemaName,
      dependencies: direct.map((dep) => this.buildDependencyTree(dep, maxDepth, nextAncestors, depth + 1)),
    };
  }

  public getUnusedSchemas(includeIndirectReferences = true): {
    totalSchemas: number;
    usedSchemas: string[];
    unusedSchemas: string[];
    unusedCount: number;
    usagePercentage: number;
  } {
    let usedSet: Set<string>;

    if (includeIndirectReferences) {
      usedSet = this.reachableSchemasFromApi;
    } else {
      usedSet = new Set<string>();
      for (const ep of this.endpoints) {
        for (const s of ep.referencedSchemas || []) {
          if (ownGet(this.schemas, s) !== undefined) usedSet.add(s);
        }
      }
      if (this.spec.webhooks) {
        for (const s of this.resolver.extractDirectSchemaRefs(this.spec.webhooks)) {
          if (ownGet(this.schemas, s) !== undefined) usedSet.add(s);
        }
      }
    }

    const usedSchemas = Array.from(usedSet).sort();
    const unusedSchemas = this.schemaNames.filter((name) => !usedSet.has(name));

    return {
      totalSchemas: this.schemaNames.length,
      usedSchemas,
      unusedSchemas,
      unusedCount: unusedSchemas.length,
      usagePercentage:
        this.schemaNames.length > 0
          ? Math.round((usedSchemas.length / this.schemaNames.length) * 100)
          : 0,
    };
  }

  public searchEndpoints(options: EndpointSearchOptions = {}): PaginatedResult<EndpointSearchHit> {
    const limit = Math.min(Math.max(options.limit ?? 20, 1), 200);
    const offset = Math.max(options.offset ?? 0, 0);

    const methodFilter = options.methods?.length
      ? new Set(options.methods.map((m) => m.toUpperCase()))
      : null;
    const tagFilter = options.tags?.length
      ? new Set(options.tags.map((t) => t.toLowerCase()))
      : null;
    const complexityFilter = options.complexity?.length ? new Set(options.complexity) : null;
    const securityFilter = options.security?.length ? new Set(options.security) : null;

    const queryRaw = options.query?.trim() || '';
    const queryLower = queryRaw.toLowerCase();
    const queryTokens = tokenize(queryRaw);

    let candidateIndices: number[];
    const scoreByIdx = new Map<number, number>();

    if (queryLower.length > 0) {
      // Score via inverted index + prefix/substring scan for partial token queries
      const matched = new Set<number>();

      for (const qTok of queryTokens) {
        const exactPostings = this.invertedIndex.get(qTok);
        if (exactPostings) {
          for (const { docIdx, weight } of exactPostings) {
            matched.add(docIdx);
            scoreByIdx.set(docIdx, (scoreByIdx.get(docIdx) ?? 0) + weight * 2);
          }
        }
      }

      // Also check substring / prefix matches across indexed fields (handles partial words like "pet" -> "pets", "/api/v1")
      for (let i = 0; i < this.docs.length; i++) {
        const doc = this.docs[i];
        let bonus = 0;
        if (doc.opIdLower === queryLower) bonus += 30;
        else if (doc.opIdLower.includes(queryLower)) bonus += 14;

        if (doc.pathLower === queryLower) bonus += 25;
        else if (doc.pathLower.includes(queryLower)) bonus += 12;

        if (doc.summaryLower.includes(queryLower)) bonus += 8;
        if (doc.tagsLower.some((t) => t.includes(queryLower))) bonus += 6;
        if (doc.paramNamesLower.some((p) => p.includes(queryLower))) bonus += 5;
        if (doc.schemaNamesLower.some((s) => s.includes(queryLower))) bonus += 5;
        if (doc.descLower.includes(queryLower)) bonus += 3;

        if (bonus > 0) {
          matched.add(i);
          scoreByIdx.set(i, (scoreByIdx.get(i) ?? 0) + bonus);
        }
      }

      candidateIndices = Array.from(matched);
    } else {
      candidateIndices = this.docs.map((_, i) => i);
    }

    const hits: EndpointSearchHit[] = [];

    for (const idx of candidateIndices) {
      const ep = this.docs[idx].endpoint;
      if (methodFilter && !methodFilter.has(ep.method.toUpperCase())) continue;
      if (tagFilter && !ep.tags.some((t) => tagFilter.has(t.toLowerCase()))) continue;
      if (complexityFilter && (!ep.complexity || !complexityFilter.has(ep.complexity))) continue;
      if (typeof options.deprecated === 'boolean' && Boolean(ep.deprecated) !== options.deprecated) continue;
      if (typeof options.hasParameters === 'boolean' && (ep.parameters.length > 0) !== options.hasParameters) continue;
      if (typeof options.hasRequestBody === 'boolean' && Boolean(ep.requestBody) !== options.hasRequestBody) continue;
      if (securityFilter) {
        const schemes = ep.effectiveSecurity.flatMap((req) => Object.keys(req));
        if (!schemes.some((s) => securityFilter.has(s))) continue;
      }

      hits.push({
        endpoint: ep,
        score: scoreByIdx.get(idx) ?? 1,
      });
    }

    if (queryLower.length > 0) {
      hits.sort((a, b) => b.score - a.score || a.endpoint.path.localeCompare(b.endpoint.path));
    }

    const items = hits.slice(offset, offset + limit);
    return {
      total: hits.length,
      offset,
      limit,
      hasMore: offset + items.length < hits.length,
      items,
    };
  }

  /**
   * Lazily build and cache a cycle-safe flattened property index for fast schema property searches.
   */
  public getIndexedProperties(includeResponses = false): IndexedSchemaProperty[] {
    if (!includeResponses && this.cachedRequestProperties) {
      return this.cachedRequestProperties;
    }
    if (includeResponses && this.cachedAllProperties) {
      return this.cachedAllProperties;
    }

    const collected: IndexedSchemaProperty[] = [];

    const collectFromSchema = (
      rawSchema: Schema | Reference | undefined,
      ctx: {
        endpoint: string;
        method: string;
        path: string;
        location: 'request' | 'response';
        statusCode?: string;
        mediaType: string;
      },
      propPath: string[],
      visitedRefs: Set<string>,
      depth: number
    ) => {
      if (!rawSchema || typeof rawSchema !== 'object' || depth > 12) return;

      if (isReference(rawSchema)) {
        if (visitedRefs.has(rawSchema.$ref)) return;
        const resolved = this.resolver.resolve<Schema>(rawSchema);
        if (!resolved) return;
        const nextVisited = new Set(visitedRefs);
        nextVisited.add(rawSchema.$ref);
        collectFromSchema(resolved, ctx, propPath, nextVisited, depth + 1);
        return;
      }

      const schema = rawSchema as Schema;

      if (schema.properties && typeof schema.properties === 'object') {
        const reqSet = new Set(schema.required || []);
        for (const [propName, propRaw] of Object.entries(schema.properties)) {
          const propResolved = isReference(propRaw)
            ? this.resolver.resolve<Schema>(propRaw) ?? (propRaw as Schema)
            : (propRaw as Schema);
          const { primaryType, nullable } = normalizeSchemaTypes(propResolved);
          const nextPath = [...propPath, propName];

          collected.push({
            ...ctx,
            propertyName: propName,
            propertyType: primaryType || (isReference(propRaw) ? 'ref' : 'unknown'),
            propertyPath: nextPath.join('.'),
            required: reqSet.has(propName),
            description: propResolved?.description,
            format: propResolved?.format,
            example: propResolved?.example,
            enum: propResolved?.enum,
            nullable,
          });

          if (isReference(propRaw)) {
            if (!visitedRefs.has(propRaw.$ref)) {
              const nextVisited = new Set(visitedRefs);
              nextVisited.add(propRaw.$ref);
              collectFromSchema(propResolved, ctx, nextPath, nextVisited, depth + 1);
            }
          } else if (propResolved?.properties || propResolved?.allOf || propResolved?.oneOf || propResolved?.anyOf) {
            collectFromSchema(propResolved, ctx, nextPath, visitedRefs, depth + 1);
          } else if (propResolved?.items) {
            collectFromSchema(propResolved.items, ctx, [...nextPath, '[items]'], visitedRefs, depth + 1);
          }
        }
      }

      if (schema.items) {
        collectFromSchema(schema.items, ctx, [...propPath, '[items]'], visitedRefs, depth + 1);
      }

      for (const keyword of ['allOf', 'oneOf', 'anyOf'] as const) {
        const branches = schema[keyword];
        if (Array.isArray(branches)) {
          branches.forEach((sub, idx) => {
            collectFromSchema(sub, ctx, [...propPath, `${keyword}[${idx}]`], visitedRefs, depth + 1);
          });
        }
      }
    };

    for (const ep of this.endpoints) {
      const epLabel = `${ep.method.toUpperCase()} ${ep.path}`;

      if (ep.requestBody?.content) {
        for (const [mediaType, content] of Object.entries(ep.requestBody.content)) {
          if (content?.schema) {
            collectFromSchema(
              content.schema,
              { endpoint: epLabel, method: ep.method, path: ep.path, location: 'request', mediaType },
              [],
              new Set(),
              0
            );
          }
        }
      }

      if (includeResponses) {
        for (const [statusCode, response] of Object.entries(ep.responses)) {
          if (response?.content) {
            for (const [mediaType, content] of Object.entries(response.content)) {
              if (content?.schema) {
                collectFromSchema(
                  content.schema,
                  {
                    endpoint: epLabel,
                    method: ep.method,
                    path: ep.path,
                    location: 'response',
                    statusCode,
                    mediaType,
                  },
                  [],
                  new Set(),
                  0
                );
              }
            }
          }
        }
      }
    }

    if (includeResponses) {
      this.cachedAllProperties = collected;
    } else {
      this.cachedRequestProperties = collected;
    }

    return collected;
  }
}
