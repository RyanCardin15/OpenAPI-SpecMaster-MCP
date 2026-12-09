export interface OpenAPISpec {
  openapi: string;
  jsonSchemaDialect?: string;
  info: Info;
  servers?: Server[];
  paths: Paths;
  webhooks?: { [name: string]: PathItem | Reference };
  components?: Components;
  security?: SecurityRequirement[];
  tags?: Tag[];
  externalDocs?: ExternalDocumentation;
  [extension: `x-${string}`]: unknown;
}

export interface Info {
  title: string;
  summary?: string;
  description?: string;
  termsOfService?: string;
  contact?: Contact;
  license?: License;
  version: string;
}

export interface Contact {
  name?: string;
  url?: string;
  email?: string;
}

export interface License {
  name: string;
  identifier?: string;
  url?: string;
}

export interface Server {
  url: string;
  description?: string;
  variables?: { [key: string]: ServerVariable };
}

export interface ServerVariable {
  enum?: string[];
  default: string;
  description?: string;
}

export interface Paths {
  [path: string]: PathItem;
}

export interface PathItem {
  $ref?: string;
  summary?: string;
  description?: string;
  get?: Operation;
  put?: Operation;
  post?: Operation;
  delete?: Operation;
  options?: Operation;
  head?: Operation;
  patch?: Operation;
  trace?: Operation;
  servers?: Server[];
  parameters?: (Parameter | Reference)[];
}

export interface Operation {
  tags?: string[];
  summary?: string;
  description?: string;
  externalDocs?: ExternalDocumentation;
  operationId?: string;
  parameters?: (Parameter | Reference)[];
  requestBody?: RequestBody | Reference;
  responses: Responses;
  callbacks?: { [key: string]: Callback | Reference };
  deprecated?: boolean;
  security?: SecurityRequirement[];
  servers?: Server[];
}

export interface Parameter {
  name: string;
  in: 'query' | 'header' | 'path' | 'cookie';
  description?: string;
  required?: boolean;
  deprecated?: boolean;
  allowEmptyValue?: boolean;
  style?: string;
  explode?: boolean;
  allowReserved?: boolean;
  schema?: Schema | Reference;
  example?: unknown;
  examples?: { [key: string]: Example | Reference };
}

export interface RequestBody {
  description?: string;
  content: { [mediaType: string]: MediaType };
  required?: boolean;
}

export interface Responses {
  [statusCode: string]: Response | Reference;
}

export interface Response {
  description: string;
  headers?: { [key: string]: Header | Reference };
  content?: { [mediaType: string]: MediaType };
  links?: { [key: string]: Link | Reference };
}

export interface MediaType {
  schema?: Schema | Reference;
  example?: unknown;
  examples?: { [key: string]: Example | Reference };
  encoding?: { [key: string]: Encoding };
}

export interface Schema {
  $ref?: string;
  title?: string;
  multipleOf?: number;
  maximum?: number;
  exclusiveMaximum?: boolean | number;
  minimum?: number;
  exclusiveMinimum?: boolean | number;
  maxLength?: number;
  minLength?: number;
  pattern?: string;
  maxItems?: number;
  minItems?: number;
  uniqueItems?: boolean;
  maxProperties?: number;
  minProperties?: number;
  required?: string[];
  enum?: unknown[];
  const?: unknown;
  type?: string | string[];
  allOf?: (Schema | Reference)[];
  oneOf?: (Schema | Reference)[];
  anyOf?: (Schema | Reference)[];
  not?: Schema | Reference;
  items?: Schema | Reference;
  prefixItems?: (Schema | Reference)[];
  properties?: { [key: string]: Schema | Reference };
  additionalProperties?: boolean | Schema | Reference;
  description?: string;
  format?: string;
  default?: unknown;
  nullable?: boolean;
  discriminator?: Discriminator;
  readOnly?: boolean;
  writeOnly?: boolean;
  xml?: XML;
  externalDocs?: ExternalDocumentation;
  example?: unknown;
  examples?: unknown[];
  deprecated?: boolean;
}

export interface Reference {
  $ref: string;
  summary?: string;
  description?: string;
}

export interface Example {
  summary?: string;
  description?: string;
  value?: unknown;
  externalValue?: string;
}

export interface Header {
  description?: string;
  required?: boolean;
  deprecated?: boolean;
  allowEmptyValue?: boolean;
  style?: string;
  explode?: boolean;
  allowReserved?: boolean;
  schema?: Schema | Reference;
  example?: unknown;
  examples?: { [key: string]: Example | Reference };
}

export interface Tag {
  name: string;
  description?: string;
  externalDocs?: ExternalDocumentation;
}

export interface ExternalDocumentation {
  description?: string;
  url: string;
}

export interface Components {
  schemas?: { [key: string]: Schema | Reference };
  responses?: { [key: string]: Response | Reference };
  parameters?: { [key: string]: Parameter | Reference };
  examples?: { [key: string]: Example | Reference };
  requestBodies?: { [key: string]: RequestBody | Reference };
  headers?: { [key: string]: Header | Reference };
  securitySchemes?: { [key: string]: SecurityScheme | Reference };
  links?: { [key: string]: Link | Reference };
  callbacks?: { [key: string]: Callback | Reference };
  pathItems?: { [key: string]: PathItem | Reference };
}

export interface SecurityScheme {
  type: string;
  description?: string;
  name?: string;
  in?: string;
  scheme?: string;
  bearerFormat?: string;
  flows?: OAuthFlows;
  openIdConnectUrl?: string;
}

export interface OAuthFlows {
  implicit?: OAuthFlow;
  password?: OAuthFlow;
  clientCredentials?: OAuthFlow;
  authorizationCode?: OAuthFlow;
}

export interface OAuthFlow {
  authorizationUrl?: string;
  tokenUrl?: string;
  refreshUrl?: string;
  scopes: { [key: string]: string };
}

export interface SecurityRequirement {
  [key: string]: string[];
}

export interface Link {
  operationRef?: string;
  operationId?: string;
  parameters?: { [key: string]: unknown };
  requestBody?: unknown;
  description?: string;
  server?: Server;
}

export interface Callback {
  [expression: string]: PathItem;
}

export interface Discriminator {
  propertyName: string;
  mapping?: { [key: string]: string };
}

export interface XML {
  name?: string;
  namespace?: string;
  prefix?: string;
  attribute?: boolean;
  wrapped?: boolean;
}

export interface Encoding {
  contentType?: string;
  headers?: { [key: string]: Header | Reference };
  style?: string;
  explode?: boolean;
  allowReserved?: boolean;
}

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH' | 'OPTIONS' | 'HEAD' | 'TRACE';

export const HTTP_METHODS_LOWER = [
  'get',
  'post',
  'put',
  'delete',
  'patch',
  'options',
  'head',
  'trace',
] as const;

export interface EndpointData {
  id: string;
  path: string;
  method: string;
  operationId?: string;
  operation: Operation;
  tags: string[];
  summary?: string;
  description?: string;
  parameters: Parameter[];
  requestBody?: RequestBody;
  responses: { [key: string]: Response };
  deprecated?: boolean;
  businessContext?: string;
  aiSuggestions?: string[];
  complexity?: 'low' | 'medium' | 'high';
  /** Raw operation-level security (undefined = inherits global security, [] = explicitly public). */
  security?: SecurityRequirement[];
  /** Effective security after inheriting root spec.security (empty array = unauthenticated/public). */
  effectiveSecurity: SecurityRequirement[];
  /** True when operation explicitly opted out of global security via `security: []`. */
  securityOptOut?: boolean;
  pathSegments?: string[];
  hasPathParams?: boolean;
  hasQueryParams?: boolean;
  hasRequestBody?: boolean;
  responseTypes?: string[];
  estimatedResponseTime?: 'fast' | 'medium' | 'slow';
  /** Direct + transitive component schema names referenced by this endpoint. */
  referencedSchemas?: string[];
}

export interface AnalyticsData {
  totalEndpoints: number;
  totalSchemas: number;
  totalWebhooks: number;
  methodDistribution: { [method: string]: number };
  tagDistribution: { [tag: string]: number };
  complexityDistribution: { [complexity: string]: number };
  deprecatedCount: number;
  securitySchemes: string[];
  securedEndpointCount: number;
  unsecuredEndpointCount: number;
  averageParametersPerEndpoint: number;
  pathPatterns: string[];
  responseCodeDistribution: { [code: string]: number };
}

export type DiagnosticSeverity = 'error' | 'warning' | 'info';

export interface Diagnostic {
  ruleId: string;
  category: 'security' | 'performance' | 'design' | 'documentation' | 'structure';
  severity: DiagnosticSeverity;
  message: string;
  pointer: string;
  endpoint?: string;
  suggestion?: string;
}

export type SyncSource = 'vscode' | 'webapp' | 'mcp' | 'cli' | 'watch' | 'sync' | 'tool' | 'server';

export interface SpecMetadata {
  specId: string;
  name: string;
  title: string;
  version: string;
  openapiVersion: string;
  specHash: string;
  revision: number;
  source: SyncSource;
  sourcePath?: string;
  clientId?: string;
  loadedAt: string;
  endpointsCount: number;
  schemasCount: number;
  parseTimeMs: number;
}
