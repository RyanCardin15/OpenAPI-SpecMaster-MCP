import { OpenAPISpec, EndpointData } from '../types/openapi.js';
import {
  extractEndpointsFromSpec,
  parseOpenAPIFromFile,
  parseOpenAPIFromUrl,
  parseOpenAPIText,
} from '../core/parser.js';
import { RefResolver } from '../core/ref-resolver.js';
import { SSRFPolicy } from '../security/ssrf.js';
import { FileGuardOptions } from '../security/fs-guard.js';

/**
 * Backward-compatible facade over the v2 OpenAPI parser engine.
 * Atomic: failed parses never corrupt the previously loaded spec.
 */
export class OpenAPIParser {
  private spec: OpenAPISpec | null = null;
  private resolver: RefResolver | null = null;

  async parseFromText(content: string): Promise<OpenAPISpec> {
    const parsed = parseOpenAPIText(content);
    this.spec = parsed;
    this.resolver = new RefResolver(parsed);
    return parsed;
  }

  async parseFromUrl(url: string, ssrfPolicy?: SSRFPolicy): Promise<OpenAPISpec> {
    const { spec } = await parseOpenAPIFromUrl(url, ssrfPolicy);
    this.spec = spec;
    this.resolver = new RefResolver(spec);
    return spec;
  }

  parseFromFile(filePath: string, options?: FileGuardOptions): OpenAPISpec {
    const { spec } = parseOpenAPIFromFile(filePath, options);
    this.spec = spec;
    this.resolver = new RefResolver(spec);
    return spec;
  }

  extractEndpoints(): EndpointData[] {
    if (!this.spec) return [];
    return extractEndpointsFromSpec(this.spec, this.resolver ?? undefined);
  }

  getAllTags(): string[] {
    if (!this.spec) return [];
    const tags = new Set<string>();
    this.spec.tags?.forEach((t) => tags.add(t.name));
    for (const ep of this.extractEndpoints()) {
      ep.tags.forEach((t) => tags.add(t));
    }
    return Array.from(tags).sort();
  }

  getAllMethods(): string[] {
    if (!this.spec) return [];
    const methods = new Set<string>();
    for (const ep of this.extractEndpoints()) {
      methods.add(ep.method.toUpperCase());
    }
    return Array.from(methods).sort();
  }

  getAllStatusCodes(): string[] {
    if (!this.spec) return [];
    const codes = new Set<string>();
    for (const ep of this.extractEndpoints()) {
      Object.keys(ep.responses).forEach((c) => codes.add(c));
    }
    return Array.from(codes).sort();
  }

  getSpec(): OpenAPISpec | null {
    return this.spec;
  }
}
