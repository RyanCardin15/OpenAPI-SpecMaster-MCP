import { EndpointData, Reference, Schema, SecurityScheme } from '../types/openapi.js';
import { SpecIndex } from '../core/spec-index.js';
import { extractSchemaNameFromRef, isReference, normalizeSchemaTypes } from '../core/ref-resolver.js';
import { ownGet } from '../security/http-guard.js';

// Deterministic Mulberry32 PRNG when a seed is supplied
function createRng(seed?: number): () => number {
  if (seed === undefined) return Math.random;
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface MockOptions {
  realistic?: boolean;
  seed?: number;
  maxDepth?: number;
  arrayLength?: number;
}

export function generateMockValue(
  rawSchema: Schema | Reference | undefined,
  index: SpecIndex,
  options: MockOptions = {},
  fieldName?: string,
  visitedRefs = new Set<string>(),
  depth = 0,
  rng?: () => number
): unknown {
  const rand = rng ?? createRng(options.seed);
  const realistic = options.realistic !== false;
  const maxDepth = options.maxDepth ?? 6;
  const arrayLen = Math.min(Math.max(options.arrayLength ?? 2, 1), 5);

  if (!rawSchema || depth > maxDepth) return null;

  if (isReference(rawSchema)) {
    if (visitedRefs.has(rawSchema.$ref)) {
      return null; // Break cycle cleanly
    }
    const resolved = index.resolver.resolve<Schema>(rawSchema);
    if (!resolved) return null;
    const nextVisited = new Set(visitedRefs);
    nextVisited.add(rawSchema.$ref);
    return generateMockValue(resolved, index, options, fieldName, nextVisited, depth + 1, rand);
  }

  const schema = rawSchema as Schema;

  if (schema.const !== undefined) return schema.const;
  if (schema.example !== undefined) return schema.example;
  if (Array.isArray(schema.examples) && schema.examples.length > 0) return schema.examples[0];
  if (schema.default !== undefined) return schema.default;
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    return schema.enum[Math.floor(rand() * schema.enum.length)];
  }

  // Handle composition
  if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
    const merged: Record<string, unknown> = {};
    for (const part of schema.allOf) {
      const val = generateMockValue(part, index, options, fieldName, visitedRefs, depth + 1, rand);
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        Object.assign(merged, val);
      }
    }
    return merged;
  }

  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    return generateMockValue(schema.oneOf[0], index, options, fieldName, visitedRefs, depth + 1, rand);
  }

  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    return generateMockValue(schema.anyOf[0], index, options, fieldName, visitedRefs, depth + 1, rand);
  }

  const { primaryType } = normalizeSchemaTypes(schema);

  switch (primaryType) {
    case 'string':
      return generateMockString(schema, fieldName, realistic, rand);
    case 'integer':
    case 'number':
      return generateMockNumber(schema, primaryType === 'integer', rand);
    case 'boolean':
      return rand() >= 0.5;
    case 'array': {
      const count = schema.minItems !== undefined ? Math.max(schema.minItems, 1) : arrayLen;
      const capped = schema.maxItems !== undefined ? Math.min(count, schema.maxItems) : Math.min(count, 5);
      return Array.from({ length: capped }, () =>
        generateMockValue(schema.items, index, options, fieldName, visitedRefs, depth + 1, rand)
      );
    }
    case 'object': {
      const obj: Record<string, unknown> = {};
      if (schema.properties) {
        const reqSet = new Set(schema.required || []);
        for (const [propName, propSchema] of Object.entries(schema.properties)) {
          if (reqSet.has(propName) || rand() > 0.15) {
            obj[propName] = generateMockValue(
              propSchema,
              index,
              options,
              propName,
              visitedRefs,
              depth + 1,
              rand
            );
          }
        }
      }
      return obj;
    }
    default:
      return null;
  }
}

function generateMockString(schema: Schema, fieldName: string | undefined, realistic: boolean, rand: () => number): string {
  const num = Math.floor(rand() * 900) + 100;
  if (schema.format) {
    switch (schema.format) {
      case 'email':
        return realistic ? `user${num}@example.com` : 'user@example.com';
      case 'uri':
      case 'url':
        return 'https://api.example.com/resource';
      case 'date':
        return '2026-01-15';
      case 'date-time':
        return '2026-01-15T12:00:00.000Z';
      case 'uuid':
        return `550e8400-e29b-41d4-a716-446655440${num}`;
      case 'ipv4':
        return '192.0.2.1';
      case 'hostname':
        return 'api.example.com';
      case 'binary':
      case 'byte':
        return 'SGVsbG8gV29ybGQ=';
    }
  }

  if (realistic && fieldName) {
    const lower = fieldName.toLowerCase();
    if (lower.includes('email')) return `alex.smith${num}@example.com`;
    if (lower.includes('username')) return `alex_${num}`;
    if (lower.includes('name')) return 'Fluffy';
    if (lower.includes('phone')) return '+1-555-0199';
    if (lower.includes('street') || lower.includes('address')) return '123 Main St';
    if (lower.includes('city')) return 'Austin';
    if (lower.includes('country')) return 'US';
    if (lower.includes('url') || lower.includes('website') || lower.includes('avatar')) {
      return 'https://example.com/asset.png';
    }
    if (lower === 'id' || lower.endsWith('id')) return `id_${num}`;
    if (lower.includes('tag')) return 'featured';
    if (lower.includes('status')) return 'active';
  }

  const minLen = schema.minLength ?? 4;
  const maxLen = Math.min(schema.maxLength ?? 20, 48);
  const len = Math.max(minLen, Math.min(maxLen, 12));
  return 'sample_value_text_data_example'.repeat(2).slice(0, len);
}

function generateMockNumber(schema: Schema, isInteger: boolean, rand: () => number): number {
  const min =
    typeof schema.exclusiveMinimum === 'number'
      ? schema.exclusiveMinimum + (isInteger ? 1 : 0.1)
      : schema.minimum ?? 1;
  const max =
    typeof schema.exclusiveMaximum === 'number'
      ? schema.exclusiveMaximum - (isInteger ? 1 : 0.1)
      : schema.maximum ?? Math.max(min + 100, 100);
  const val = min + rand() * Math.max(0, max - min);
  return isInteger ? Math.floor(val) : Math.round(val * 100) / 100;
}

// ---------------------------------------------------------------------------
// Schema-Aware Code Example Generator (6 languages)
// ---------------------------------------------------------------------------

export type CodeExampleLanguage = 'curl' | 'javascript' | 'python' | 'typescript' | 'go' | 'httpie';

export function resolveBaseUrl(index: SpecIndex): string {
  const server = index.spec.servers?.[0];
  if (!server?.url) return 'https://api.example.com';
  let url = server.url;
  if (server.variables) {
    for (const [k, v] of Object.entries(server.variables)) {
      url = url.replace(new RegExp(`\\{${k}\\}`, 'g'), v.default || '');
    }
  }
  return url.replace(/\/$/, '');
}

function buildSampleUrlAndHeaders(endpoint: EndpointData, index: SpecIndex): {
  fullUrl: string;
  headers: Record<string, string>;
  body: unknown | undefined;
  mediaType: string;
} {
  const baseUrl = resolveBaseUrl(index);
  let resolvedPath = endpoint.path;
  const queryParts: string[] = [];
  const headers: Record<string, string> = {};

  for (const param of endpoint.parameters) {
    const sample =
      param.example !== undefined
        ? param.example
        : generateMockValue(param.schema, index, { seed: 42, realistic: true }, param.name);
    const valStr = sample !== null && sample !== undefined ? String(sample) : 'example';

    if (param.in === 'path') {
      resolvedPath = resolvedPath.replace(`{${param.name}}`, encodeURIComponent(valStr));
    } else if (param.in === 'query') {
      queryParts.push(`${encodeURIComponent(param.name)}=${encodeURIComponent(valStr)}`);
    } else if (param.in === 'header') {
      headers[param.name] = valStr;
    }
  }

  // Populate auth header from effectiveSecurity + securitySchemes
  const firstSec = endpoint.effectiveSecurity[0];
  if (firstSec) {
    const schemes = index.spec.components?.securitySchemes || {};
    for (const schemeName of Object.keys(firstSec)) {
      const rawScheme = ownGet(schemes, schemeName);
      const scheme = isReference(rawScheme) ? index.resolver.resolve<SecurityScheme>(rawScheme) : rawScheme;
      if (!scheme) continue;
      if (scheme.type === 'http') {
        if (scheme.scheme?.toLowerCase() === 'bearer') {
          headers['Authorization'] = 'Bearer <YOUR_TOKEN>';
        } else if (scheme.scheme?.toLowerCase() === 'basic') {
          headers['Authorization'] = 'Basic <BASE64_CREDENTIALS>';
        }
      } else if (scheme.type === 'apiKey' && scheme.name) {
        if (scheme.in === 'header') {
          headers[scheme.name] = '<YOUR_API_KEY>';
        } else if (scheme.in === 'query') {
          queryParts.push(`${encodeURIComponent(scheme.name)}=YOUR_API_KEY`);
        }
      } else if (scheme.type === 'oauth2' || scheme.type === 'openIdConnect') {
        headers['Authorization'] = 'Bearer <OAUTH_ACCESS_TOKEN>';
      }
    }
  }

  let body: unknown = undefined;
  let mediaType = 'application/json';
  if (endpoint.requestBody?.content) {
    const entries = Object.entries(endpoint.requestBody.content);
    const preferred = entries.find(([mt]) => mt.includes('json')) ?? entries[0];
    if (preferred) {
      mediaType = preferred[0];
      const media = preferred[1];
      headers['Content-Type'] = mediaType;
      if (media.example !== undefined) {
        body = media.example;
      } else if (media.schema) {
        body = generateMockValue(media.schema, index, { seed: 42, realistic: true });
      }
    }
  }

  const qs = queryParts.length > 0 ? `?${queryParts.join('&')}` : '';
  return { fullUrl: `${baseUrl}${resolvedPath}${qs}`, headers, body, mediaType };
}

export function generateCodeExample(
  endpoint: EndpointData,
  index: SpecIndex,
  language: CodeExampleLanguage = 'curl'
): string {
  const { fullUrl, headers, body } = buildSampleUrlAndHeaders(endpoint, index);
  const method = endpoint.method.toUpperCase();
  const hasBody = body !== undefined && !['GET', 'HEAD'].includes(method);
  const bodyJson = hasBody ? JSON.stringify(body, null, 2) : '';

  switch (language) {
    case 'curl': {
      const lines = [`curl -X ${method} "${fullUrl}"`];
      for (const [k, v] of Object.entries(headers)) {
        lines.push(`  -H "${k}: ${v}"`);
      }
      if (hasBody) {
        lines.push(`  -d '${JSON.stringify(body)}'`);
      }
      return lines.join(' \\\n');
    }

    case 'httpie': {
      const parts = [`http ${method} "${fullUrl}"`];
      for (const [k, v] of Object.entries(headers)) {
        parts.push(`  "${k}:${v}"`);
      }
      if (hasBody && typeof body === 'object' && body !== null && !Array.isArray(body)) {
        for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
          parts.push(typeof v === 'string' ? `  ${k}="${v}"` : `  ${k}:='${JSON.stringify(v)}'`);
        }
      }
      return parts.join(' \\\n');
    }

    case 'javascript': {
      const headerEntries = Object.entries(headers)
        .map(([k, v]) => `    '${k}': '${v}',`)
        .join('\n');
      return `const response = await fetch('${fullUrl}', {
  method: '${method}',${
    headerEntries
      ? `
  headers: {
${headerEntries}
  },`
      : ''
  }${
    hasBody
      ? `
  body: JSON.stringify(${bodyJson.replace(/\n/g, '\n  ')}),`
      : ''
  }
});

if (!response.ok) {
  throw new Error(\`HTTP \${response.status}: \${await response.text()}\`);
}
const data = await response.json();
console.log(data);`;
    }

    case 'typescript': {
      const headerEntries = Object.entries(headers)
        .map(([k, v]) => `    '${k}': '${v}',`)
        .join('\n');

      // Pick primary response schema name if available
      const okResp = endpoint.responses['200'] || endpoint.responses['201'];
      const respSchema = okResp?.content?.['application/json']?.schema;
      const respType = respSchema ? schemaToTypeScriptInline(respSchema, index) : 'unknown';

      const reqMedia = endpoint.requestBody?.content?.['application/json']?.schema;
      const reqType = reqMedia ? schemaToTypeScriptInline(reqMedia, index) : 'Record<string, unknown>';

      return `type ApiResponse = ${respType};
${hasBody ? `type RequestPayload = ${reqType};\n\n` : '\n'}const response = await fetch('${fullUrl}', {
  method: '${method}',${
    headerEntries
      ? `
  headers: {
${headerEntries}
  },`
      : ''
  }${
    hasBody
      ? `
  body: JSON.stringify(${bodyJson.replace(/\n/g, '\n  ')} satisfies RequestPayload),`
      : ''
  }
});

if (!response.ok) {
  throw new Error(\`HTTP \${response.status}: \${await response.text()}\`);
}
const data: ApiResponse = await response.json();
console.log(data);`;
    }

    case 'python': {
      const pyHeaders = JSON.stringify(headers, null, 4);
      const pyBody = hasBody
        ? `\npayload = ${bodyJson
            .replace(/\btrue\b/g, 'True')
            .replace(/\bfalse\b/g, 'False')
            .replace(/\bnull\b/g, 'None')}\n`
        : '';
      return `import requests

url = "${fullUrl}"
headers = ${pyHeaders}${pyBody}
response = requests.${method.toLowerCase()}(url, headers=headers${hasBody ? ', json=payload' : ''}, timeout=30)
response.raise_for_status()
print(response.json())`;
    }

    case 'go': {
      const goHeaders = Object.entries(headers)
        .map(([k, v]) => `\treq.Header.Set("${k}", "${v}")`)
        .join('\n');
      return `package main

import (
\t"fmt"
\t"io"
\t"net/http"${hasBody ? '\n\t"strings"' : ''}
)

func main() {
${hasBody ? `\tbody := strings.NewReader(\`${bodyJson}\`)\n\treq, err := http.NewRequest("${method}", "${fullUrl}", body)` : `\treq, err := http.NewRequest("${method}", "${fullUrl}", nil)`}
\tif err != nil {
\t\tpanic(err)
\t}
${goHeaders}
\tresp, err := http.DefaultClient.Do(req)
\tif err != nil {
\t\tpanic(err)
\t}
\tdefer resp.Body.Close()
\tdata, _ := io.ReadAll(resp.Body)
\tfmt.Println(resp.Status, string(data))
}`;
    }
  }
}

// ---------------------------------------------------------------------------
// Valid TypeScript & Optional Zod Schema Generator
// ---------------------------------------------------------------------------

function safePropKey(key: string): string {
  return /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(key) ? key : `'${key.replace(/'/g, "\\'")}'`;
}

function sanitizeTypeIdentifier(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_$]/g, '_');
  return /^[0-9]/.test(cleaned) ? `_${cleaned}` : cleaned || 'AnonymousType';
}

function generateValidationDecorator(schema: Schema, isRequired: boolean): string {
  const decorators: string[] = [];
  const { primaryType } = normalizeSchemaTypes(schema);

  if (isRequired) decorators.push('@IsDefined()');
  if (primaryType === 'string') {
    decorators.push('@IsString()');
    if (schema.minLength !== undefined) decorators.push(`@MinLength(${schema.minLength})`);
    if (schema.maxLength !== undefined) decorators.push(`@MaxLength(${schema.maxLength})`);
    if (schema.pattern) decorators.push(`@Matches(/${schema.pattern}/)`);
    if (schema.format === 'email') decorators.push('@IsEmail()');
    if (schema.format === 'url' || schema.format === 'uri') decorators.push('@IsUrl()');
    if (schema.format === 'uuid') decorators.push('@IsUUID()');
  } else if (primaryType === 'number' || primaryType === 'integer') {
    decorators.push(primaryType === 'integer' ? '@IsInt()' : '@IsNumber()');
    if (schema.minimum !== undefined) decorators.push(`@Min(${schema.minimum})`);
    if (schema.maximum !== undefined) decorators.push(`@Max(${schema.maximum})`);
  } else if (primaryType === 'boolean') {
    decorators.push('@IsBoolean()');
  }

  return decorators.length > 0 ? decorators.map((d) => `  ${d}`).join('\n') + '\n' : '';
}

export function schemaToTypeScriptInline(
  rawSchema: Schema | Reference | undefined,
  index: SpecIndex,
  options: { addValidation?: boolean; indent?: string } = {},
  depth = 0
): string {
  if (!rawSchema || depth > 12) return 'unknown';

  if (isReference(rawSchema)) {
    const name = extractSchemaNameFromRef(rawSchema.$ref);
    if (name) return sanitizeTypeIdentifier(name);
    const resolved = index.resolver.resolve<Schema>(rawSchema);
    return resolved ? schemaToTypeScriptInline(resolved, index, options, depth + 1) : 'unknown';
  }

  const schema = rawSchema as Schema;
  const indent = options.indent ?? '';

  if (schema.const !== undefined) {
    return JSON.stringify(schema.const);
  }

  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    const base = schema.enum.map((v) => (typeof v === 'string' ? `'${v.replace(/'/g, "\\'")}'` : JSON.stringify(v))).join(' | ');
    return normalizeSchemaTypes(schema).nullable ? `${base} | null` : base;
  }

  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    const parts = schema.oneOf.map((s) => schemaToTypeScriptInline(s, index, options, depth + 1));
    return parts.join(' | ');
  }

  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    const parts = schema.anyOf.map((s) => schemaToTypeScriptInline(s, index, options, depth + 1));
    return parts.join(' | ');
  }

  if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
    const parts = schema.allOf.map((s) => schemaToTypeScriptInline(s, index, options, depth + 1));
    return parts.join(' & ');
  }

  const { types, nullable } = normalizeSchemaTypes(schema);
  if (types.length === 0) {
    return nullable ? 'null' : 'unknown';
  }

  const mappedTypes = types.map((t) => {
    switch (t) {
      case 'string':
        return 'string';
      case 'number':
      case 'integer':
        return 'number';
      case 'boolean':
        return 'boolean';
      case 'array': {
        const itemType = schema.items
          ? schemaToTypeScriptInline(schema.items, index, options, depth + 1)
          : 'unknown';
        const needsParens = itemType.includes(' | ') || itemType.includes(' & ');
        return needsParens ? `(${itemType})[]` : `${itemType}[]`;
      }
      case 'object': {
        if (schema.properties && Object.keys(schema.properties).length > 0) {
          const reqSet = new Set(schema.required || []);
          const nextIndent = `${indent}  `;
          const lines = Object.entries(schema.properties).map(([propName, propRaw]) => {
            const isReq = reqSet.has(propName);
            const propResolved = isReference(propRaw)
              ? index.resolver.resolve<Schema>(propRaw)
              : (propRaw as Schema);
            const propType = schemaToTypeScriptInline(
              propRaw,
              index,
              { ...options, indent: nextIndent },
              depth + 1
            );
            const doc = propResolved?.description
              ? `${nextIndent}/** ${propResolved.description.replace(/\*\//g, '*\\/')} */\n`
              : '';
            const dec =
              options.addValidation && propResolved
                ? generateValidationDecorator(propResolved, isReq)
                : '';
            const readonlyPrefix = propResolved?.readOnly ? 'readonly ' : '';
            return `${doc}${dec}${nextIndent}${readonlyPrefix}${safePropKey(propName)}${isReq ? '' : '?'}: ${propType};`;
          });
          if (schema.additionalProperties === true) {
            lines.push(`${nextIndent}[key: string]: unknown;`);
          } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
            const addType = schemaToTypeScriptInline(schema.additionalProperties, index, { ...options, indent: nextIndent }, depth + 1);
            lines.push(`${nextIndent}[key: string]: ${addType};`);
          }
          return `{\n${lines.join('\n')}\n${indent}}`;
        }
        if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
          const valType = schemaToTypeScriptInline(schema.additionalProperties, index, options, depth + 1);
          return `Record<string, ${valType}>`;
        }
        return 'Record<string, unknown>';
      }
      default:
        return 'unknown';
    }
  });

  const combined = mappedTypes.join(' | ');
  return nullable ? `${combined} | null` : combined;
}

export function schemaToZodInline(
  rawSchema: Schema | Reference | undefined,
  index: SpecIndex,
  depth = 0
): string {
  if (!rawSchema || depth > 10) return 'z.unknown()';

  if (isReference(rawSchema)) {
    const name = extractSchemaNameFromRef(rawSchema.$ref);
    return name ? `${sanitizeTypeIdentifier(name)}Schema` : 'z.unknown()';
  }

  const schema = rawSchema as Schema;
  const { primaryType, nullable } = normalizeSchemaTypes(schema);

  let expr = 'z.unknown()';

  if (schema.const !== undefined) {
    expr = `z.literal(${JSON.stringify(schema.const)})`;
  } else if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    if (schema.enum.every((v) => typeof v === 'string')) {
      expr = `z.enum([${schema.enum.map((v) => `'${String(v).replace(/'/g, "\\'")}'`).join(', ')}])`;
    } else {
      expr = `z.union([${schema.enum.map((v) => `z.literal(${JSON.stringify(v)})`).join(', ')}])`;
    }
  } else if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    expr = `z.union([${schema.oneOf.map((s) => schemaToZodInline(s, index, depth + 1)).join(', ')}])`;
  } else if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
    expr = schema.allOf
      .map((s) => schemaToZodInline(s, index, depth + 1))
      .reduce((acc, cur) => `${acc}.and(${cur})`);
  } else {
    switch (primaryType) {
      case 'string': {
        expr = 'z.string()';
        if (schema.format === 'email') expr += '.email()';
        if (schema.format === 'url' || schema.format === 'uri') expr += '.url()';
        if (schema.format === 'uuid') expr += '.uuid()';
        if (schema.minLength !== undefined) expr += `.min(${schema.minLength})`;
        if (schema.maxLength !== undefined) expr += `.max(${schema.maxLength})`;
        break;
      }
      case 'integer':
      case 'number': {
        expr = primaryType === 'integer' ? 'z.number().int()' : 'z.number()';
        if (schema.minimum !== undefined) expr += `.min(${schema.minimum})`;
        if (schema.maximum !== undefined) expr += `.max(${schema.maximum})`;
        break;
      }
      case 'boolean':
        expr = 'z.boolean()';
        break;
      case 'array': {
        const inner = schema.items ? schemaToZodInline(schema.items, index, depth + 1) : 'z.unknown()';
        expr = `z.array(${inner})`;
        break;
      }
      case 'object': {
        if (schema.properties && Object.keys(schema.properties).length > 0) {
          const reqSet = new Set(schema.required || []);
          const fields = Object.entries(schema.properties).map(([k, v]) => {
            const sub = schemaToZodInline(v, index, depth + 1);
            return `  ${safePropKey(k)}: ${reqSet.has(k) ? sub : `${sub}.optional()`},`;
          });
          expr = `z.object({\n${fields.join('\n')}\n})`;
        } else {
          expr = 'z.record(z.unknown())';
        }
        break;
      }
    }
  }

  return nullable ? `${expr}.nullable()` : expr;
}

export interface GenerateTypeScriptOptions {
  schemaName?: string;
  includeRequestBodies?: boolean;
  includeResponses?: boolean;
  exportFormat?: 'individual' | 'merged';
  addValidation?: boolean;
  includeZod?: boolean;
  limit?: number;
  offset?: number;
}

export function generateTypeScriptTypes(index: SpecIndex, options: GenerateTypeScriptOptions = {}): {
  code: string;
  totalDeclarations: number;
  returnedDeclarations: number;
  hasMore: boolean;
} {
  const {
    schemaName,
    includeRequestBodies = true,
    includeResponses = true,
    exportFormat = 'individual',
    addValidation = false,
    includeZod = false,
  } = options;

  const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
  const offset = Math.max(options.offset ?? 0, 0);

  const declarations: Array<{ name: string; code: string }> = [];

  const emitDeclaration = (rawName: string, schema: Schema | Reference) => {
    const id = sanitizeTypeIdentifier(rawName);
    const resolved = isReference(schema) ? undefined : (schema as Schema);
    const tsBody = schemaToTypeScriptInline(schema, index, { addValidation });
    const doc = resolved?.description ? `/** ${resolved.description.replace(/\*\//g, '*\\/')} */\n` : '';

    // Valid TS: only use `interface` when body is a plain object literal `{ ... }`
    const isPlainObjectBody = tsBody.startsWith('{') && tsBody.endsWith('}');
    let decl = isPlainObjectBody
      ? `${doc}export interface ${id} ${tsBody}`
      : `${doc}export type ${id} = ${tsBody};`;

    if (includeZod) {
      decl += `\n\nexport const ${id}Schema = ${schemaToZodInline(schema, index)};`;
    }

    declarations.push({ name: id, code: decl });
  };

  if (schemaName) {
    const target = index.getSchema(schemaName);
    if (!target) {
      throw new Error(`Schema "${schemaName}" not found.`);
    }
    emitDeclaration(schemaName, target);
  } else {
    for (const name of index.schemaNames) {
      const s = index.getSchema(name);
      if (s) emitDeclaration(name, s);
    }

    if (includeRequestBodies) {
      for (const ep of index.endpoints) {
        if (!ep.requestBody?.content) continue;
        for (const content of Object.values(ep.requestBody.content)) {
          if (content?.schema && !isReference(content.schema)) {
            const typeName = `${ep.method}${ep.path.replace(/[^a-zA-Z0-9]/g, '')}Request`;
            emitDeclaration(typeName, content.schema);
          }
        }
      }
    }

    if (includeResponses) {
      for (const ep of index.endpoints) {
        for (const [statusCode, response] of Object.entries(ep.responses)) {
          if (!response.content) continue;
          for (const content of Object.values(response.content)) {
            if (content?.schema && !isReference(content.schema)) {
              const typeName = `${ep.method}${ep.path.replace(/[^a-zA-Z0-9]/g, '')}Response${statusCode}`;
              emitDeclaration(typeName, content.schema);
            }
          }
        }
      }
    }
  }

  const slice = declarations.slice(offset, offset + limit);
  const header = includeZod ? `import { z } from 'zod';\n\n` : '';
  const body =
    exportFormat === 'merged'
      ? slice.map((d) => d.code).join('\n\n')
      : slice.map((d) => `// ${d.name}.ts\n${d.code}`).join('\n\n');

  return {
    code: `${header}${body}`,
    totalDeclarations: declarations.length,
    returnedDeclarations: slice.length,
    hasMore: offset + slice.length < declarations.length,
  };
}
