# Changelog

All notable changes to `@ryancardin/openapi-spec-master-mcp` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.0.0] - 2026-12-09

### Added
- **Modular Core OpenAPI Engine (`src/core/`)**:
  - Atomic JSON/YAML parser with full Swagger 2.0 → OpenAPI 3.0 conversion (`securityDefinitions`, `security`, `consumes`/`produces`, global `parameters`/`responses`, `formData` + multipart file uploads, JSON Schema constraints, `x-nullable`).
  - OpenAPI 3.1 support (`webhooks`, type arrays `["string", "null"]`, `const`, `examples`, `$ref` sibling descriptions, numeric `exclusiveMinimum`/`exclusiveMaximum`, `components.pathItems`).
  - Cycle-safe RFC 6901 JSON Pointer `RefResolver` resolving parameters (with path/operation deduplication), `requestBodies`, `responses`, `pathItems`, and schemas without stack overflows.
  - Precomputed immutable `SpecIndex` with O(1) endpoint/`operationId` maps, weighted full-text search, schema dependency/cycle/reachability graphs, cached analytics, and lazily indexed schema properties (~14ms for 500 endpoints / 250 schemas).
  - Multi-spec `SpecStore` with SHA-256 `specHash` deduplication, monotonic revisions, LRU eviction, and debounced parent-directory `fs.watch` hot-reload (`--watch`).
- **4 New High-Value MCP Tools (20 total)** + MCP tool annotations (`readOnlyHint`, `idempotentHint`, `openWorldHint`) + Zod validation + pagination:
  - `get_schema_details`, `get_endpoint_bundle`, `diff_specs` (breaking vs. non-breaking diff + semver bump), `list_specs`.
  - `load_openapi_spec` now supports `sourceType: "file"` with optional `watch` and `specId`.
- **MCP Resources, Resource Templates, Prompts & Completions**:
  - 5 static resources (`openapi://spec/{overview,endpoints,schemas,security,raw}`), 3 templates (`endpoints/{operationId}`, `schemas/{schemaName}`, `tags/{tag}`), 4 prompts (`implement-endpoint-client`, `api-security-audit`, `review-breaking-changes`, `design-review`), autocomplete handler, and `notifications/resources/list_changed` on spec updates.
- **Upgraded Analysis & Codegen (`src/analysis/`)**:
  - Spectral-style `validate_api_design` linter (broken `$ref`s, duplicate `operationId`s, path params, global security inheritance, unpaginated arrays, 0–100 score).
  - Schema-aware `generate_code_examples` across 6 languages (`curl`, `javascript`, `typescript`, `python`, `go`, `httpie`) using resolved server URL, auth headers, parameters, and generated JSON body.
  - Valid TypeScript generator (`export type` for enums/unions/intersections, `nullable`, quoted keys, fixed `class-validator` decorators) with optional **Zod** schema generation (`includeZod`).
  - Cycle-safe seeded mock generator (`seed`, request or response target) and full JSON Schema example validator (handles falsy values `0`/`false`/`""`, `integer`, formats, `examples` map, `allOf`/`oneOf`/`anyOf`).
- **Live Sync v2 HTTP/SSE Protocol & CLI**:
  - Enriched `GET /health` (`status: "ok"`, `protocolVersion: 2`, dynamic `version`, `specHash`, `revision`, `schemas`, `activeSessions`, `capabilities`).
  - `GET /api/spec`, `POST /api/focus`, `POST /api/sync` deduplication + `clientId` echo-loop prevention, SSE `retry: 3000` + `id:` + `?summary=1` + dead-client pruning.
  - Full CLI flags: `--port`, `--host`, `--spec`, `--watch`, `--root`, `--allow-origin`, `--allow-private-network`, `--version`, `--help`.
- **Security Hardening (`src/security/`)**:
  - Dual loopback binding (`127.0.0.1` + `::1`, never `0.0.0.0` unless explicit), Host header DNS-rebinding guard, Origin/CORS allowlist, DNS-pinned SSRF guard (always blocks cloud metadata/link-local IPs, enforces redirect/size/timeout caps), `realpath` file jail (`--root`), safe regex guard, `Object.hasOwn` lookups, session TTL (30m) & cap (100), and per-IP rate limiting.
- **Test & Benchmark Suite**: Expanded from 38 to 123 Vitest tests covering parser, `$ref` cycles, SpecIndex/SpecStore/hot-reload, analyzers/diff/codegen, all 20 tools, real stdio MCP client, Streamable HTTP MCP client (tools/resources/prompts/completions), SSE, security, and a 500-endpoint/250-schema benchmark.

### Fixed
- Fixed global `spec.security` inheritance and explicit `security: []` opt-out in endpoint extraction, validation, and auth analysis.
- Fixed `find_unused_schemas` false negatives where orphaned schemas referencing each other were marked used.
- Fixed circular `$ref` stack overflow crashes across property search, mock generation, validation, and dereferencing.
- Fixed hardcoded version `'1.0.0'` in stdio server (`src/mcp/server.ts`) and removed stray `dist/.DS_Store` & unused devDependencies.

## [1.2.0] - 2026-07-03

### Added
- Modern MCP Streamable HTTP transport mounted at `/mcp` (POST/GET/DELETE) with stateful session management.
- Vitest test suite covering parser, 16 tool handlers, and HTTP server.

### Changed
- Upgraded `@modelcontextprotocol/sdk` from `^0.5.0` to `^1.29.0`.
- HTTP server `start()` returns `http.Server`; added `stop()` and `getPort()`.
