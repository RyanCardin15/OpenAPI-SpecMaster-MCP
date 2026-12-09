import { SecurityScheme } from '../types/openapi.js';
import { SpecIndex } from '../core/spec-index.js';
import { isReference } from '../core/ref-resolver.js';

export interface AuthAnalysisReport {
  securitySchemes: Array<{
    name: string;
    type: string;
    description?: string;
    details: Record<string, unknown>;
  }>;
  globalSecurity: Array<Record<string, string[]>>;
  summary: {
    totalEndpoints: number;
    securedEndpoints: number;
    unsecuredEndpoints: number;
    explicitOptOutEndpoints: number;
  };
  endpointSecurity?: Array<{
    endpoint: string;
    effectiveSecurity: Array<Record<string, string[]>>;
    inheritedFromGlobal: boolean;
    explicitOptOut: boolean;
    authRequired: boolean;
    authOptions: string[];
  }>;
  scopeAnalysis?: {
    totalDefinedScopes: number;
    totalUsedScopes: number;
    scopeUsage: Record<string, string[]>;
    unusedScopes: string[];
    undefinedScopes: string[];
  } | null;
  recommendations: string[];
}

export function analyzeAuthPatterns(
  index: SpecIndex,
  options: { includeEndpointMapping?: boolean; analyzeScopes?: boolean; limit?: number; offset?: number } = {}
): AuthAnalysisReport {
  const { includeEndpointMapping = true, analyzeScopes = true } = options;
  const rawSchemes = index.spec.components?.securitySchemes || {};
  const resolvedSchemes: Record<string, SecurityScheme> = {};

  for (const [name, raw] of Object.entries(rawSchemes)) {
    const resolved = isReference(raw) ? index.resolver.resolve<SecurityScheme>(raw) : raw;
    if (resolved) resolvedSchemes[name] = resolved;
  }

  const globalSecurity = index.spec.security || [];

  const securitySchemes = Object.entries(resolvedSchemes).map(([name, scheme]) => ({
    name,
    type: scheme.type,
    description: scheme.description,
    details: extractSchemeDetails(scheme),
  }));

  const optOutCount = index.endpoints.filter((ep) => ep.securityOptOut).length;

  let endpointSecurity: AuthAnalysisReport['endpointSecurity'];
  if (includeEndpointMapping) {
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
    const offset = Math.max(options.offset ?? 0, 0);
    endpointSecurity = index.endpoints.slice(offset, offset + limit).map((ep) => ({
      endpoint: `${ep.method} ${ep.path}`,
      effectiveSecurity: ep.effectiveSecurity,
      inheritedFromGlobal: ep.security === undefined && globalSecurity.length > 0,
      explicitOptOut: Boolean(ep.securityOptOut),
      authRequired: ep.effectiveSecurity.length > 0,
      authOptions: Array.from(new Set(ep.effectiveSecurity.flatMap((req) => Object.keys(req)))),
    }));
  }

  const scopeAnalysis = analyzeScopes ? computeScopeAnalysis(resolvedSchemes, index) : undefined;
  const recommendations = computeSecurityRecommendations(resolvedSchemes, globalSecurity, index);

  return {
    securitySchemes,
    globalSecurity,
    summary: {
      totalEndpoints: index.endpoints.length,
      securedEndpoints: index.analytics.securedEndpointCount,
      unsecuredEndpoints: index.analytics.unsecuredEndpointCount,
      explicitOptOutEndpoints: optOutCount,
    },
    endpointSecurity,
    scopeAnalysis,
    recommendations,
  };
}

function extractSchemeDetails(scheme: SecurityScheme): Record<string, unknown> {
  const details: Record<string, unknown> = { type: scheme.type };
  switch (scheme.type) {
    case 'apiKey':
      details.in = scheme.in;
      details.name = scheme.name;
      break;
    case 'http':
      details.scheme = scheme.scheme;
      if (scheme.bearerFormat) details.bearerFormat = scheme.bearerFormat;
      break;
    case 'oauth2': {
      details.flows = scheme.flows;
      const scopes = new Set<string>();
      if (scheme.flows) {
        for (const flow of Object.values(scheme.flows)) {
          if (flow?.scopes) {
            for (const s of Object.keys(flow.scopes)) scopes.add(s);
          }
        }
      }
      details.availableScopes = Array.from(scopes).sort();
      break;
    }
    case 'openIdConnect':
      details.openIdConnectUrl = scheme.openIdConnectUrl;
      break;
  }
  return details;
}

function computeScopeAnalysis(
  schemes: Record<string, SecurityScheme>,
  index: SpecIndex
): AuthAnalysisReport['scopeAnalysis'] {
  const oauthSchemes = Object.entries(schemes).filter(([, s]) => s.type === 'oauth2');
  if (oauthSchemes.length === 0) return null;

  const definedScopes = new Set<string>();
  for (const [, scheme] of oauthSchemes) {
    if (scheme.flows) {
      for (const flow of Object.values(scheme.flows)) {
        if (flow?.scopes) {
          for (const scope of Object.keys(flow.scopes)) definedScopes.add(scope);
        }
      }
    }
  }

  const scopeUsage: Record<string, string[]> = {};
  for (const ep of index.endpoints) {
    const epId = `${ep.method} ${ep.path}`;
    for (const sec of ep.effectiveSecurity) {
      for (const scopes of Object.values(sec)) {
        if (!Array.isArray(scopes)) continue;
        for (const scope of scopes) {
          if (!scopeUsage[scope]) scopeUsage[scope] = [];
          scopeUsage[scope].push(epId);
        }
      }
    }
  }

  const usedScopes = new Set(Object.keys(scopeUsage));
  const unusedScopes = Array.from(definedScopes)
    .filter((s) => !usedScopes.has(s))
    .sort();
  const undefinedScopes = Array.from(usedScopes)
    .filter((s) => !definedScopes.has(s))
    .sort();

  return {
    totalDefinedScopes: definedScopes.size,
    totalUsedScopes: usedScopes.size,
    scopeUsage,
    unusedScopes,
    undefinedScopes,
  };
}

function computeSecurityRecommendations(
  schemes: Record<string, SecurityScheme>,
  globalSecurity: Array<Record<string, string[]>>,
  index: SpecIndex
): string[] {
  const recs: string[] = [];
  const schemeList = Object.values(schemes);

  if (schemeList.length === 0) {
    recs.push('Define authentication schemes in components.securitySchemes.');
  }
  if (globalSecurity.length === 0 && index.analytics.unsecuredEndpointCount > 0) {
    recs.push('Consider setting global security requirements and explicitly opting out only public endpoints with `security: []`.');
  }
  if (schemeList.some((s) => s.type === 'apiKey' && s.in === 'query')) {
    recs.push('Avoid passing API keys in query strings (leaks into server logs and browser history); prefer headers.');
  }
  if (index.analytics.unsecuredEndpointCount > 0) {
    recs.push(`${index.analytics.unsecuredEndpointCount} endpoint(s) have no effective security requirements.`);
  }
  return recs;
}
