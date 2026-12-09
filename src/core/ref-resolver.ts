import { OpenAPISpec, Reference, Schema } from '../types/openapi.js';
import { ownGet } from '../security/http-guard.js';

export function isReference(value: unknown): value is Reference {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as Record<string, unknown>).$ref === 'string'
  );
}

/**
 * Decode an RFC 6901 JSON Pointer segment (`~1` -> `/`, `~0` -> `~`, plus URI decoding).
 */
export function decodeJsonPointerSegment(segment: string): string {
  let decoded = segment;
  if (decoded.includes('%')) {
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      // Leave raw if malformed percent-encoding
    }
  }
  return decoded.replace(/~1/g, '/').replace(/~0/g, '~');
}

export function encodeJsonPointerSegment(segment: string): string {
  return segment.replace(/~/g, '~0').replace(/\//g, '~1');
}

export function extractSchemaNameFromRef(ref: string): string | null {
  const prefix = '#/components/schemas/';
  if (!ref.startsWith(prefix)) return null;
  const rest = ref.slice(prefix.length);
  if (!rest || rest.includes('/')) {
    // Handle nested pointers inside a schema by returning the root schema name
    const first = rest.split('/')[0];
    return first ? decodeJsonPointerSegment(first) : null;
  }
  return decodeJsonPointerSegment(rest);
}

export interface BrokenRefInfo {
  ref: string;
  pointer: string;
}

export class RefResolver {
  private readonly spec: OpenAPISpec;
  private readonly pointerCache = new Map<string, unknown>();

  constructor(spec: OpenAPISpec) {
    this.spec = spec;
  }

  /**
   * Resolve a local JSON Pointer (`#/...`) against the OpenAPI document safely.
   */
  public resolvePointer(ref: string): unknown | undefined {
    if (!ref || typeof ref !== 'string') return undefined;
    if (ref === '#') return this.spec;
    if (!ref.startsWith('#/')) return undefined;

    if (this.pointerCache.has(ref)) {
      return this.pointerCache.get(ref);
    }

    const segments = ref.slice(2).split('/').map(decodeJsonPointerSegment);
    let current: unknown = this.spec;

    for (const seg of segments) {
      if (current === null || typeof current !== 'object') {
        this.pointerCache.set(ref, undefined);
        return undefined;
      }
      if (Array.isArray(current)) {
        const idx = Number(seg);
        if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) {
          this.pointerCache.set(ref, undefined);
          return undefined;
        }
        current = current[idx];
      } else {
        current = ownGet(current as Record<string, unknown>, seg);
      }
    }

    this.pointerCache.set(ref, current);
    return current;
  }

  /**
   * Resolve a direct or chained `$ref` safely with cycle protection.
   * Preserves OpenAPI 3.1 `$ref` sibling `summary`/`description` overrides.
   */
  public resolve<T>(value: T | Reference | undefined, visited = new Set<string>()): T | undefined {
    if (value === undefined || value === null) return undefined;
    if (!isReference(value)) return value as T;

    const ref = value.$ref;
    if (visited.has(ref)) {
      return undefined;
    }

    const target = this.resolvePointer(ref);
    if (target === undefined) {
      return undefined;
    }

    const nextVisited = new Set(visited);
    nextVisited.add(ref);

    if (isReference(target)) {
      return this.resolve<T>(target, nextVisited);
    }

    // OpenAPI 3.1 allows sibling summary/description alongside $ref
    if (
      typeof target === 'object' &&
      target !== null &&
      !Array.isArray(target) &&
      (value.summary !== undefined || value.description !== undefined)
    ) {
      return {
        ...(target as Record<string, unknown>),
        ...(value.summary !== undefined ? { summary: value.summary } : {}),
        ...(value.description !== undefined ? { description: value.description } : {}),
      } as T;
    }

    return target as T;
  }

  /**
   * Deeply dereference a schema up to `maxDepth`, replacing cycles with a safe
   * `{ $circularRef }` marker so JSON serialization and recursion never blow the stack.
   */
  public dereferenceSchema(
    schema: Schema | Reference | undefined,
    options: { maxDepth?: number } = {}
  ): Record<string, unknown> | undefined {
    if (!schema) return undefined;
    const maxDepth = Math.min(Math.max(options.maxDepth ?? 6, 1), 20);
    return this.derefInternal(schema, maxDepth, 0, new Set<string>());
  }

  private derefInternal(
    node: unknown,
    maxDepth: number,
    depth: number,
    ancestors: Set<string>
  ): Record<string, unknown> {
    if (!node || typeof node !== 'object') {
      return {};
    }

    if (isReference(node)) {
      const ref = node.$ref;
      if (ancestors.has(ref)) {
        return { $circularRef: ref };
      }
      if (depth >= maxDepth) {
        return { $ref: ref, $truncated: true };
      }
      const target = this.resolvePointer(ref);
      if (!target || typeof target !== 'object') {
        return { $unresolvedRef: ref };
      }
      const nextAncestors = new Set(ancestors);
      nextAncestors.add(ref);
      const resolved = this.derefInternal(target, maxDepth, depth + 1, nextAncestors);
      return {
        ...resolved,
        ...(node.description !== undefined ? { description: node.description } : {}),
        ...(node.summary !== undefined ? { summary: node.summary } : {}),
      };
    }

    const src = node as Record<string, unknown>;
    const out: Record<string, unknown> = {};

    for (const [key, val] of Object.entries(src)) {
      if (key === 'properties' && val && typeof val === 'object' && !Array.isArray(val)) {
        const props: Record<string, unknown> = {};
        for (const [propName, propSchema] of Object.entries(val as Record<string, unknown>)) {
          props[propName] =
            depth >= maxDepth && isReference(propSchema)
              ? { $ref: propSchema.$ref, $truncated: true }
              : this.derefInternal(propSchema, maxDepth, depth + 1, ancestors);
        }
        out.properties = props;
      } else if (key === 'items' && val && typeof val === 'object') {
        out.items = this.derefInternal(val, maxDepth, depth + 1, ancestors);
      } else if (key === 'additionalProperties' && val && typeof val === 'object') {
        out.additionalProperties = this.derefInternal(val, maxDepth, depth + 1, ancestors);
      } else if ((key === 'allOf' || key === 'oneOf' || key === 'anyOf' || key === 'prefixItems') && Array.isArray(val)) {
        out[key] = val.map((sub) => this.derefInternal(sub, maxDepth, depth + 1, ancestors));
      } else if (key === 'not' && val && typeof val === 'object') {
        out.not = this.derefInternal(val, maxDepth, depth + 1, ancestors);
      } else {
        out[key] = val;
      }
    }

    return out;
  }

  /**
   * Collect all component schema names directly referenced anywhere inside `node`.
   */
  public extractDirectSchemaRefs(node: unknown): string[] {
    const refs = new Set<string>();
    const visitedObjects = new WeakSet<object>();

    const walk = (curr: unknown) => {
      if (!curr || typeof curr !== 'object') return;
      if (visitedObjects.has(curr)) return;
      visitedObjects.add(curr);

      if (Array.isArray(curr)) {
        for (const item of curr) walk(item);
        return;
      }

      const obj = curr as Record<string, unknown>;
      if (typeof obj.$ref === 'string') {
        const schemaName = extractSchemaNameFromRef(obj.$ref);
        if (schemaName) {
          refs.add(schemaName);
        } else if (obj.$ref.startsWith('#/components/')) {
          // Follow non-schema component refs (e.g. responses, parameters, requestBodies) to capture their schema refs
          const target = this.resolvePointer(obj.$ref);
          if (target) walk(target);
        }
      }

      for (const value of Object.values(obj)) {
        walk(value);
      }
    };

    walk(node);
    return Array.from(refs);
  }

  /**
   * Walk the entire spec and report any local `#/...` `$ref`s that do not resolve.
   */
  public findBrokenRefs(): BrokenRefInfo[] {
    const broken: BrokenRefInfo[] = [];
    const seen = new WeakSet<object>();

    const walk = (curr: unknown, pointer: string) => {
      if (!curr || typeof curr !== 'object') return;
      if (seen.has(curr)) return;
      seen.add(curr);

      if (Array.isArray(curr)) {
        curr.forEach((item, idx) => walk(item, `${pointer}/${idx}`));
        return;
      }

      const obj = curr as Record<string, unknown>;
      if (typeof obj.$ref === 'string' && obj.$ref.startsWith('#/')) {
        const target = this.resolvePointer(obj.$ref);
        if (target === undefined) {
          broken.push({ ref: obj.$ref, pointer });
        }
      }

      for (const [k, v] of Object.entries(obj)) {
        walk(v, `${pointer}/${encodeJsonPointerSegment(k)}`);
      }
    };

    walk(this.spec, '#');
    return broken;
  }
}

/**
 * Normalize OpenAPI 3.0 `nullable: true` and OpenAPI 3.1 `type: ["string", "null"]`
 * into a primary type list and a boolean `nullable` flag.
 */
export function normalizeSchemaTypes(schema: Schema | undefined): {
  types: string[];
  primaryType: string | undefined;
  nullable: boolean;
} {
  if (!schema) {
    return { types: [], primaryType: undefined, nullable: false };
  }

  let nullable = Boolean(schema.nullable);
  const rawType = schema.type;
  let types: string[] = [];

  if (Array.isArray(rawType)) {
    for (const t of rawType) {
      if (t === 'null') {
        nullable = true;
      } else if (typeof t === 'string') {
        types.push(t);
      }
    }
  } else if (typeof rawType === 'string') {
    if (rawType === 'null') {
      nullable = true;
    } else {
      types = [rawType];
    }
  }

  // Infer implicit types when omitted (valid in JSON Schema / OAS 3.0 & 3.1)
  if (types.length === 0) {
    if (schema.properties || schema.additionalProperties) {
      types = ['object'];
    } else if (schema.items || schema.prefixItems) {
      types = ['array'];
    }
  }

  return {
    types,
    primaryType: types[0],
    nullable,
  };
}
