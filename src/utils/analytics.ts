import { EndpointData, AnalyticsData, OpenAPISpec } from '../types/openapi.js';

export function generateAnalytics(endpoints: EndpointData[], spec?: OpenAPISpec | null): AnalyticsData {
  const methodDistribution: Record<string, number> = {};
  const tagDistribution: Record<string, number> = {};
  const complexityDistribution: Record<string, number> = {};
  const responseCodeDistribution: Record<string, number> = {};
  const securitySchemes = new Set<string>(Object.keys(spec?.components?.securitySchemes || {}));
  const pathPatterns = new Set<string>();

  let deprecatedCount = 0;
  let totalParameters = 0;
  let securedEndpointCount = 0;
  let unsecuredEndpointCount = 0;

  for (const endpoint of endpoints) {
    methodDistribution[endpoint.method] = (methodDistribution[endpoint.method] || 0) + 1;

    for (const tag of endpoint.tags) {
      tagDistribution[tag] = (tagDistribution[tag] || 0) + 1;
    }

    const complexity = endpoint.complexity || 'medium';
    complexityDistribution[complexity] = (complexityDistribution[complexity] || 0) + 1;

    for (const code of Object.keys(endpoint.responses)) {
      responseCodeDistribution[code] = (responseCodeDistribution[code] || 0) + 1;
    }

    const effectiveSec = endpoint.effectiveSecurity ?? endpoint.security ?? [];
    if (effectiveSec.length > 0) {
      securedEndpointCount++;
      for (const sec of effectiveSec) {
        for (const scheme of Object.keys(sec)) {
          securitySchemes.add(scheme);
        }
      }
    } else {
      unsecuredEndpointCount++;
    }

    const pathSegments = endpoint.path.split('/').filter(Boolean);
    if (pathSegments.length > 0) {
      pathPatterns.add(`/${pathSegments[0]}`);
      pathPatterns.add(endpoint.path.replace(/\{[^}]+\}/g, '{id}'));
    }

    if (endpoint.deprecated) deprecatedCount++;
    totalParameters += endpoint.parameters.length;
  }

  return {
    totalEndpoints: endpoints.length,
    totalSchemas: Object.keys(spec?.components?.schemas || {}).length,
    totalWebhooks: Object.keys(spec?.webhooks || {}).length,
    methodDistribution,
    tagDistribution,
    complexityDistribution,
    deprecatedCount,
    securitySchemes: Array.from(securitySchemes).sort(),
    securedEndpointCount,
    unsecuredEndpointCount,
    averageParametersPerEndpoint: endpoints.length > 0 ? totalParameters / endpoints.length : 0,
    pathPatterns: Array.from(pathPatterns).slice(0, 20),
    responseCodeDistribution,
  };
}
