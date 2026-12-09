import { Reference, Schema } from '../types/openapi.js';
import { SpecIndex } from '../core/spec-index.js';
import { isReference, normalizeSchemaTypes } from '../core/ref-resolver.js';
import { compileSafeRegex, ownHas } from '../security/http-guard.js';

export interface ExampleValidationIssue {
  path: string;
  error: string;
  expected?: string;
  actual?: string;
}

export interface ExampleValidationEntry {
  endpoint: string;
  type: 'request' | 'response' | 'parameter';
  statusCode?: string;
  mediaType?: string;
  exampleName?: string;
  errors: ExampleValidationIssue[];
}

export interface ExampleValidationReport {
  validationMode: 'strict' | 'lenient';
  examplesChecked: number;
  totalIssues: number;
  results: ExampleValidationEntry[];
}

const FORMAT_VALIDATORS: Record<string, (val: string) => boolean> = {
  email: (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v),
  uuid: (v) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v),
  date: (v) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)),
  'date-time': (v) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(v) && !Number.isNaN(Date.parse(v)),
  uri: (v) => {
    try {
      new URL(v);
      return true;
    } catch {
      return false;
    }
  },
  url: (v) => {
    try {
      new URL(v);
      return true;
    } catch {
      return false;
    }
  },
  ipv4: (v) =>
    /^((25[0-5]|2[0-4]\d|[01]?\d\d?)\.){3}(25[0-5]|2[0-4]\d|[01]?\d\d?)$/.test(v),
};

export function validateValueAgainstSchema(
  value: unknown,
  rawSchema: Schema | Reference | undefined,
  index: SpecIndex,
  path: string,
  strictMode = false,
  visitedRefs = new Set<string>(),
  depth = 0
): ExampleValidationIssue[] {
  const issues: ExampleValidationIssue[] = [];
  if (!rawSchema || depth > 20) return issues;

  if (isReference(rawSchema)) {
    if (visitedRefs.has(rawSchema.$ref)) return issues;
    const resolved = index.resolver.resolve<Schema>(rawSchema);
    if (!resolved) {
      issues.push({ path, error: `Unresolved schema $ref "${rawSchema.$ref}"` });
      return issues;
    }
    const nextVisited = new Set(visitedRefs);
    nextVisited.add(rawSchema.$ref);
    return validateValueAgainstSchema(value, resolved, index, path, strictMode, nextVisited, depth + 1);
  }

  const schema = rawSchema as Schema;
  const { types, nullable } = normalizeSchemaTypes(schema);

  if (value === null) {
    if (!nullable && types.length > 0) {
      issues.push({
        path,
        error: `Type mismatch: expected ${types.join(' | ')}, got null`,
        expected: types.join(' | '),
        actual: 'null',
      });
    }
    return issues;
  }

  // const check (OpenAPI 3.1 / JSON Schema)
  if (schema.const !== undefined && JSON.stringify(value) !== JSON.stringify(schema.const)) {
    issues.push({
      path,
      error: `Value does not match const ${JSON.stringify(schema.const)}`,
    });
  }

  // enum check
  if (Array.isArray(schema.enum)) {
    const serialized = JSON.stringify(value);
    const matches = schema.enum.some((e) => JSON.stringify(e) === serialized);
    if (!matches) {
      issues.push({
        path,
        error: `Value ${JSON.stringify(value)} is not in enum [${schema.enum.map((e) => JSON.stringify(e)).join(', ')}]`,
      });
    }
  }

  // Composition: allOf / oneOf / anyOf
  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) {
      issues.push(...validateValueAgainstSchema(value, sub, index, path, strictMode, visitedRefs, depth + 1));
    }
  }
  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    const anyValid = schema.anyOf.some(
      (sub) => validateValueAgainstSchema(value, sub, index, path, strictMode, visitedRefs, depth + 1).length === 0
    );
    if (!anyValid) {
      issues.push({ path, error: 'Value does not match any schema in anyOf' });
    }
  }
  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    const validCount = schema.oneOf.filter(
      (sub) => validateValueAgainstSchema(value, sub, index, path, strictMode, visitedRefs, depth + 1).length === 0
    ).length;
    if (validCount !== 1) {
      issues.push({
        path,
        error: `Value must match exactly one schema in oneOf (matched ${validCount})`,
      });
    }
  }

  if (types.length === 0) return issues;

  const actualType = Array.isArray(value) ? 'array' : typeof value;
  const typeMatches = types.some((t) => {
    if (t === 'integer') return typeof value === 'number' && Number.isInteger(value);
    return t === actualType;
  });

  if (!typeMatches) {
    issues.push({
      path,
      error: `Type mismatch: expected ${types.join(' | ')}, got ${
        typeof value === 'number' && !Number.isInteger(value) ? 'float' : actualType
      }`,
      expected: types.join(' | '),
      actual: actualType,
    });
    return issues;
  }

  // String validations
  if (typeof value === 'string' && types.includes('string')) {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      issues.push({ path, error: `String too short: length ${value.length} < minLength ${schema.minLength}` });
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      issues.push({ path, error: `String too long: length ${value.length} > maxLength ${schema.maxLength}` });
    }
    if (schema.pattern) {
      try {
        const re = compileSafeRegex(schema.pattern, '');
        if (!re.test(value)) {
          issues.push({ path, error: `String does not match pattern /${schema.pattern}/` });
        }
      } catch {
        // Ignore unsafe/invalid regex in third-party schema without crashing
      }
    }
    if (schema.format && ownHas(FORMAT_VALIDATORS, schema.format)) {
      if (!FORMAT_VALIDATORS[schema.format](value)) {
        issues.push({ path, error: `String "${value}" is not a valid ${schema.format}` });
      }
    }
  }

  // Number / Integer validations (supports OAS 3.0 boolean & OAS 3.1 numeric exclusiveMin/Max)
  if (typeof value === 'number' && (types.includes('number') || types.includes('integer'))) {
    if (schema.minimum !== undefined) {
      const exclusive = schema.exclusiveMinimum === true;
      if (exclusive ? value <= schema.minimum : value < schema.minimum) {
        issues.push({ path, error: `Number ${value} violates minimum ${schema.minimum}` });
      }
    }
    if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum) {
      issues.push({ path, error: `Number ${value} must be > ${schema.exclusiveMinimum}` });
    }
    if (schema.maximum !== undefined) {
      const exclusive = schema.exclusiveMaximum === true;
      if (exclusive ? value >= schema.maximum : value > schema.maximum) {
        issues.push({ path, error: `Number ${value} violates maximum ${schema.maximum}` });
      }
    }
    if (typeof schema.exclusiveMaximum === 'number' && value >= schema.exclusiveMaximum) {
      issues.push({ path, error: `Number ${value} must be < ${schema.exclusiveMaximum}` });
    }
    if (schema.multipleOf && schema.multipleOf > 0) {
      const rem = Math.abs(value / schema.multipleOf - Math.round(value / schema.multipleOf));
      if (rem > 1e-9) {
        issues.push({ path, error: `Number ${value} is not a multiple of ${schema.multipleOf}` });
      }
    }
  }

  // Object validations
  if (typeof value === 'object' && !Array.isArray(value) && types.includes('object')) {
    const obj = value as Record<string, unknown>;
    if (Array.isArray(schema.required)) {
      for (const reqProp of schema.required) {
        if (!ownHas(obj, reqProp)) {
          issues.push({ path: `${path}.${reqProp}`, error: `Required property "${reqProp}" is missing` });
        }
      }
    }

    const propKeys = Object.keys(obj);
    if (schema.minProperties !== undefined && propKeys.length < schema.minProperties) {
      issues.push({ path, error: `Object has ${propKeys.length} properties (< minProperties ${schema.minProperties})` });
    }
    if (schema.maxProperties !== undefined && propKeys.length > schema.maxProperties) {
      issues.push({ path, error: `Object has ${propKeys.length} properties (> maxProperties ${schema.maxProperties})` });
    }

    if (schema.properties) {
      for (const [prop, propVal] of Object.entries(obj)) {
        if (ownHas(schema.properties, prop)) {
          issues.push(
            ...validateValueAgainstSchema(
              propVal,
              schema.properties[prop],
              index,
              `${path}.${prop}`,
              strictMode,
              visitedRefs,
              depth + 1
            )
          );
        } else if (schema.additionalProperties === false || strictMode) {
          issues.push({
            path: `${path}.${prop}`,
            error: `Additional property "${prop}" is not allowed`,
          });
        } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
          issues.push(
            ...validateValueAgainstSchema(
              propVal,
              schema.additionalProperties,
              index,
              `${path}.${prop}`,
              strictMode,
              visitedRefs,
              depth + 1
            )
          );
        }
      }
    }
  }

  // Array validations
  if (Array.isArray(value) && types.includes('array')) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      issues.push({ path, error: `Array has ${value.length} items (< minItems ${schema.minItems})` });
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      issues.push({ path, error: `Array has ${value.length} items (> maxItems ${schema.maxItems})` });
    }
    if (schema.uniqueItems) {
      const seen = new Set(value.map((v) => JSON.stringify(v)));
      if (seen.size !== value.length) {
        issues.push({ path, error: 'Array items must be unique' });
      }
    }
    if (schema.items) {
      value.forEach((item, idx) => {
        issues.push(
          ...validateValueAgainstSchema(
            item,
            schema.items,
            index,
            `${path}[${idx}]`,
            strictMode,
            visitedRefs,
            depth + 1
          )
        );
      });
    }
  }

  return issues;
}

export function validateSpecExamples(
  index: SpecIndex,
  options: { endpoint?: string; strictMode?: boolean } = {}
): ExampleValidationReport {
  const strictMode = Boolean(options.strictMode);
  const results: ExampleValidationEntry[] = [];
  let examplesChecked = 0;

  const targetEndpoints = options.endpoint
    ? index.endpoints.filter(
        (ep) =>
          `${ep.method.toUpperCase()}:${ep.path}` === options.endpoint ||
          `${ep.method.toUpperCase()} ${ep.path}` === options.endpoint
      )
    : index.endpoints;

  const checkMediaExamples = (
    mediaType: string,
    content: any,
    meta: { endpoint: string; type: 'request' | 'response'; statusCode?: string; rootPath: string }
  ) => {
    if (!content?.schema) return;

    if (content.example !== undefined) {
      examplesChecked++;
      const errors = validateValueAgainstSchema(content.example, content.schema, index, meta.rootPath, strictMode);
      if (errors.length > 0) {
        results.push({
          endpoint: meta.endpoint,
          type: meta.type,
          statusCode: meta.statusCode,
          mediaType,
          errors,
        });
      }
    }

    if (content.examples && typeof content.examples === 'object') {
      for (const [exName, rawEx] of Object.entries<any>(content.examples)) {
        const resolvedEx = isReference(rawEx) ? index.resolver.resolve<any>(rawEx) : rawEx;
        if (resolvedEx && resolvedEx.value !== undefined) {
          examplesChecked++;
          const errors = validateValueAgainstSchema(
            resolvedEx.value,
            content.schema,
            index,
            `${meta.rootPath}[example:${exName}]`,
            strictMode
          );
          if (errors.length > 0) {
            results.push({
              endpoint: meta.endpoint,
              type: meta.type,
              statusCode: meta.statusCode,
              mediaType,
              exampleName: exName,
              errors,
            });
          }
        }
      }
    }
  };

  for (const ep of targetEndpoints) {
    const endpointId = `${ep.method.toUpperCase()} ${ep.path}`;

    // Parameter examples
    for (const param of ep.parameters) {
      if (!param.schema) continue;
      if (param.example !== undefined) {
        examplesChecked++;
        const errors = validateValueAgainstSchema(
          param.example,
          param.schema,
          index,
          `parameter.${param.name}`,
          strictMode
        );
        if (errors.length > 0) {
          results.push({ endpoint: endpointId, type: 'parameter', errors });
        }
      }
    }

    // Request body examples
    if (ep.requestBody?.content) {
      for (const [mediaType, content] of Object.entries(ep.requestBody.content)) {
        checkMediaExamples(mediaType, content, {
          endpoint: endpointId,
          type: 'request',
          rootPath: 'requestBody',
        });
      }
    }

    // Response examples
    for (const [statusCode, response] of Object.entries(ep.responses)) {
      if (response.content) {
        for (const [mediaType, content] of Object.entries(response.content)) {
          checkMediaExamples(mediaType, content, {
            endpoint: endpointId,
            type: 'response',
            statusCode,
            rootPath: `response.${statusCode}`,
          });
        }
      }
    }
  }

  return {
    validationMode: strictMode ? 'strict' : 'lenient',
    examplesChecked,
    totalIssues: results.reduce((sum, r) => sum + r.errors.length, 0),
    results,
  };
}
