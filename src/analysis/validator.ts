import { Diagnostic, DiagnosticSeverity } from '../types/openapi.js';
import { SpecIndex } from '../core/spec-index.js';
import { encodeJsonPointerSegment, isReference } from '../core/ref-resolver.js';
import { ownHas } from '../security/http-guard.js';

export type ValidationFocus = 'security' | 'performance' | 'design' | 'documentation' | 'structure' | 'all';

export interface ValidationReport {
  focus: ValidationFocus;
  score: number;
  summary: {
    errors: number;
    warnings: number;
    info: number;
    total: number;
    totalEndpoints: number;
    securityCoveragePct: number;
    documentationCoveragePct: number;
    tagCoveragePct: number;
    operationIdCoveragePct: number;
  };
  diagnostics: Diagnostic[];
}

export function validateApiSpec(index: SpecIndex, focus: ValidationFocus = 'all'): ValidationReport {
  const diagnostics: Diagnostic[] = [];
  const want = (cat: Diagnostic['category']) => focus === 'all' || focus === cat;

  const spec = index.spec;
  const endpoints = index.endpoints;
  const definedSchemes = spec.components?.securitySchemes || {};

  // 1. Structural integrity rules
  if (want('structure') || want('design')) {
    // Broken $ref detection
    for (const broken of index.resolver.findBrokenRefs()) {
      diagnostics.push({
        ruleId: 'no-broken-refs',
        category: 'structure',
        severity: 'error',
        message: `Unresolved $ref "${broken.ref}".`,
        pointer: broken.pointer,
        suggestion: 'Fix the JSON Pointer target or define the missing component.',
      });
    }

    // Duplicate operationIds
    const opIds = new Map<string, string>();
    for (const ep of endpoints) {
      if (!ep.operationId) continue;
      const epLabel = `${ep.method} ${ep.path}`;
      const prev = opIds.get(ep.operationId);
      if (prev) {
        diagnostics.push({
          ruleId: 'operation-operationId-unique',
          category: 'structure',
          severity: 'error',
          message: `Duplicate operationId "${ep.operationId}" (also used by ${prev}).`,
          pointer: `#/paths/${encodeJsonPointerSegment(ep.path)}/${ep.method.toLowerCase()}/operationId`,
          endpoint: epLabel,
          suggestion: 'Assign a globally unique operationId to every operation.',
        });
      } else {
        opIds.set(ep.operationId, epLabel);
      }
    }

    // Path template parameters must match declared path parameters
    for (const ep of endpoints) {
      const epLabel = `${ep.method} ${ep.path}`;
      const templateParams = new Set<string>();
      for (const match of ep.path.matchAll(/\{([^}]+)\}/g)) {
        templateParams.add(match[1]);
      }
      const declaredPathParams = new Map<string, boolean>();
      for (const p of ep.parameters) {
        if (p.in === 'path') {
          declaredPathParams.set(p.name, Boolean(p.required));
        }
      }

      for (const tpl of templateParams) {
        if (!declaredPathParams.has(tpl)) {
          diagnostics.push({
            ruleId: 'path-params-defined',
            category: 'structure',
            severity: 'error',
            message: `Path template parameter "{${tpl}}" is not declared in parameters.`,
            pointer: `#/paths/${encodeJsonPointerSegment(ep.path)}/${ep.method.toLowerCase()}/parameters`,
            endpoint: epLabel,
            suggestion: `Declare parameter "${tpl}" with in: "path" and required: true.`,
          });
        } else if (!declaredPathParams.get(tpl)) {
          diagnostics.push({
            ruleId: 'path-params-required',
            category: 'structure',
            severity: 'error',
            message: `Path parameter "${tpl}" must have required: true per OpenAPI specification.`,
            pointer: `#/paths/${encodeJsonPointerSegment(ep.path)}/${ep.method.toLowerCase()}/parameters`,
            endpoint: epLabel,
          });
        }
      }

      for (const declared of declaredPathParams.keys()) {
        if (!templateParams.has(declared)) {
          diagnostics.push({
            ruleId: 'path-params-used',
            category: 'structure',
            severity: 'warning',
            message: `Declared path parameter "${declared}" does not appear in path "${ep.path}".`,
            pointer: `#/paths/${encodeJsonPointerSegment(ep.path)}/${ep.method.toLowerCase()}/parameters`,
            endpoint: epLabel,
          });
        }
      }

      if (Object.keys(ep.responses).length === 0) {
        diagnostics.push({
          ruleId: 'operation-responses-required',
          category: 'structure',
          severity: 'error',
          message: `Operation ${epLabel} defines no responses.`,
          pointer: `#/paths/${encodeJsonPointerSegment(ep.path)}/${ep.method.toLowerCase()}/responses`,
          endpoint: epLabel,
        });
      }
    }

    if (!spec.servers || spec.servers.length === 0) {
      diagnostics.push({
        ruleId: 'oas3-api-servers',
        category: 'structure',
        severity: 'info',
        message: 'No servers array defined at root level.',
        pointer: '#/servers',
        suggestion: 'Define at least one server URL so clients and code generators know the base URL.',
      });
    }
  }

  // 2. Security rules (respects global security inheritance!)
  if (want('security')) {
    const schemeNames = Object.keys(definedSchemes);
    if (schemeNames.length === 0 && endpoints.length > 0) {
      diagnostics.push({
        ruleId: 'security-schemes-defined',
        category: 'security',
        severity: 'warning',
        message: 'No securitySchemes defined in components.securitySchemes.',
        pointer: '#/components/securitySchemes',
        suggestion: 'Define authentication schemes (e.g., Bearer JWT, OAuth2, or API key).',
      });
    }

    // Check for insecure HTTP servers (excluding localhost/127.0.0.1)
    for (const [idx, srv] of (spec.servers || []).entries()) {
      if (
        srv.url.startsWith('http://') &&
        !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(\/|$)/i.test(srv.url)
      ) {
        diagnostics.push({
          ruleId: 'server-https',
          category: 'security',
          severity: 'warning',
          message: `Server URL "${srv.url}" uses plaintext HTTP instead of HTTPS.`,
          pointer: `#/servers/${idx}/url`,
          suggestion: 'Use https:// for non-local server URLs.',
        });
      }
    }

    for (const ep of endpoints) {
      const epLabel = `${ep.method} ${ep.path}`;
      const pointer = `#/paths/${encodeJsonPointerSegment(ep.path)}/${ep.method.toLowerCase()}`;

      // Verify referenced security schemes exist
      for (const req of ep.effectiveSecurity) {
        for (const schemeName of Object.keys(req)) {
          if (!ownHas(definedSchemes, schemeName)) {
            diagnostics.push({
              ruleId: 'security-scheme-exists',
              category: 'security',
              severity: 'error',
              message: `Operation references undefined security scheme "${schemeName}".`,
              pointer: `${pointer}/security`,
              endpoint: epLabel,
            });
          }
        }
      }

      if (ep.effectiveSecurity.length === 0) {
        const isMutating = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(ep.method);
        diagnostics.push({
          ruleId: isMutating ? 'mutating-endpoint-secured' : 'endpoint-secured',
          category: 'security',
          severity: isMutating ? 'warning' : 'info',
          message: `${epLabel} has no effective security requirements${ep.securityOptOut ? ' (explicitly opted out via security: [])' : ''}.`,
          pointer: `${pointer}/security`,
          endpoint: epLabel,
          suggestion: isMutating
            ? 'Protect mutating operations with authentication unless intentionally public.'
            : 'Verify whether public read access is intentional.',
        });
      }
    }
  }

  // 3. Documentation rules
  if (want('documentation')) {
    if (!spec.info.description) {
      diagnostics.push({
        ruleId: 'info-description',
        category: 'documentation',
        severity: 'info',
        message: 'API info.description is missing.',
        pointer: '#/info/description',
      });
    }

    for (const ep of endpoints) {
      const epLabel = `${ep.method} ${ep.path}`;
      const pointer = `#/paths/${encodeJsonPointerSegment(ep.path)}/${ep.method.toLowerCase()}`;

      if (!ep.summary && !ep.description) {
        diagnostics.push({
          ruleId: 'operation-description',
          category: 'documentation',
          severity: 'warning',
          message: `${epLabel} lacks both summary and description.`,
          pointer,
          endpoint: epLabel,
        });
      }

      if (!ep.operationId) {
        diagnostics.push({
          ruleId: 'operation-operationId',
          category: 'documentation',
          severity: 'info',
          message: `${epLabel} is missing an operationId.`,
          pointer,
          endpoint: epLabel,
          suggestion: 'Add a stable camelCase operationId for SDK generation and direct lookups.',
        });
      }

      if (ep.tags.length === 0) {
        diagnostics.push({
          ruleId: 'operation-tags',
          category: 'documentation',
          severity: 'info',
          message: `${epLabel} has no tags.`,
          pointer,
          endpoint: epLabel,
        });
      }
    }
  }

  // 4. Design rules
  if (want('design')) {
    const unused = index.getUnusedSchemas(true);
    if (unused.unusedCount > 0) {
      diagnostics.push({
        ruleId: 'no-unused-schemas',
        category: 'design',
        severity: 'info',
        message: `${unused.unusedCount} component schema(s) are never referenced by any path or webhook: ${unused.unusedSchemas.slice(0, 10).join(', ')}${unused.unusedCount > 10 ? '…' : ''}.`,
        pointer: '#/components/schemas',
        suggestion: 'Remove orphaned schemas or wire them into endpoints.',
      });
    }

    for (const ep of endpoints) {
      const epLabel = `${ep.method} ${ep.path}`;
      const pointer = `#/paths/${encodeJsonPointerSegment(ep.path)}/${ep.method.toLowerCase()}`;

      if ((ep.method === 'GET' || ep.method === 'HEAD') && ep.hasRequestBody) {
        diagnostics.push({
          ruleId: 'no-get-request-body',
          category: 'design',
          severity: 'warning',
          message: `${epLabel} declares a requestBody on a ${ep.method} operation.`,
          pointer: `${pointer}/requestBody`,
          endpoint: epLabel,
          suggestion: 'Use query parameters for GET requests or switch to POST for complex payloads.',
        });
      }

      if (ep.path.length > 1 && ep.path.endsWith('/')) {
        diagnostics.push({
          ruleId: 'path-no-trailing-slash',
          category: 'design',
          severity: 'info',
          message: `Path "${ep.path}" ends with a trailing slash.`,
          pointer: `#/paths/${encodeJsonPointerSegment(ep.path)}`,
          endpoint: epLabel,
        });
      }

      if (ep.deprecated) {
        diagnostics.push({
          ruleId: 'operation-deprecated',
          category: 'design',
          severity: 'warning',
          message: `${epLabel} is marked deprecated.`,
          pointer: `${pointer}/deprecated`,
          endpoint: epLabel,
          suggestion: 'Document a sunset date and replacement endpoint in the description.',
        });
      }

      const codes = Object.keys(ep.responses);
      const hasErrorResp = codes.some((c) => c.startsWith('4') || c.startsWith('5') || c === 'default');
      if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(ep.method) && !hasErrorResp) {
        diagnostics.push({
          ruleId: 'operation-error-responses',
          category: 'design',
          severity: 'info',
          message: `${epLabel} does not document any 4xx/5xx or default error response.`,
          pointer: `${pointer}/responses`,
          endpoint: epLabel,
        });
      }
    }
  }

  // 5. Performance rules
  if (want('performance')) {
    for (const ep of endpoints) {
      const epLabel = `${ep.method} ${ep.path}`;
      const pointer = `#/paths/${encodeJsonPointerSegment(ep.path)}/${ep.method.toLowerCase()}`;

      if (ep.method === 'GET' && !ep.hasPathParams) {
        const okResp = ep.responses['200'];
        const jsonSchema = okResp?.content?.['application/json']?.schema;
        const resolved = jsonSchema && isReference(jsonSchema) ? index.resolver.resolve<any>(jsonSchema) : jsonSchema;
        const returnsArray = resolved && resolved.type === 'array';
        const hasPagination = ep.parameters.some((p) =>
          /limit|offset|page|cursor|per_page|page_size|after|before/i.test(p.name)
        );
        if (returnsArray && !hasPagination) {
          diagnostics.push({
            ruleId: 'collection-pagination',
            category: 'performance',
            severity: 'warning',
            message: `${epLabel} returns an array without pagination query parameters.`,
            pointer: `${pointer}/parameters`,
            endpoint: epLabel,
            suggestion: 'Add cursor or limit/offset pagination parameters to bound response payloads.',
          });
        }
      }

      if (ep.estimatedResponseTime === 'slow') {
        diagnostics.push({
          ruleId: 'estimated-slow-endpoint',
          category: 'performance',
          severity: 'info',
          message: `${epLabel} has high parameter/payload complexity and may be slow.`,
          pointer,
          endpoint: epLabel,
        });
      }
    }
  }

  const severityRank: Record<DiagnosticSeverity, number> = { error: 0, warning: 1, info: 2 };
  diagnostics.sort((a, b) => severityRank[a.severity] - severityRank[b.severity]);

  const errors = diagnostics.filter((d) => d.severity === 'error').length;
  const warnings = diagnostics.filter((d) => d.severity === 'warning').length;
  const info = diagnostics.filter((d) => d.severity === 'info').length;

  const score = Math.max(0, Math.min(100, 100 - errors * 12 - warnings * 3 - info * 1));
  const totalEp = endpoints.length;
  const pct = (n: number) => (totalEp > 0 ? Math.round((n / totalEp) * 1000) / 10 : 100);

  return {
    focus,
    score,
    summary: {
      errors,
      warnings,
      info,
      total: diagnostics.length,
      totalEndpoints: totalEp,
      securityCoveragePct: pct(index.analytics.securedEndpointCount),
      documentationCoveragePct: pct(endpoints.filter((ep) => ep.summary || ep.description).length),
      tagCoveragePct: pct(endpoints.filter((ep) => ep.tags.length > 0).length),
      operationIdCoveragePct: pct(endpoints.filter((ep) => Boolean(ep.operationId)).length),
    },
    diagnostics,
  };
}
