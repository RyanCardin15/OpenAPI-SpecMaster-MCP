# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.2.0] - 2026-07-03

### Added
- **Modern MCP Streamable HTTP transport** mounted at `/mcp` (POST/GET/DELETE) on
  the HTTP server, using the SDK's `StreamableHTTPServerTransport` with stateful
  session management. Modern MCP clients can now connect over HTTP with full
  protocol support (initialize, `tools/list`, `tools/call`, server→client SSE,
  session teardown). The Streamable HTTP MCP instance shares the same
  `OpenAPIToolHandlers` state as the REST routes, so a spec loaded via
  `POST /api/sync` is visible to Streamable HTTP clients and vice-versa.
- **Vitest test suite** (`npm test`) covering the OpenAPI parser (JSON + YAML
  parsing, Swagger 2.0 → OpenAPI 3.0 conversion, endpoint extraction, `$ref`
  response resolution), all 16 tool handlers (with empty-spec and no-spec edge
  cases), and the HTTP server (health, tool listing, `/api/sync` round-trip,
  proxy scheme rejection, tool execution, and a real Streamable HTTP handshake).

### Changed
- Upgraded `@modelcontextprotocol/sdk` from `^0.5.0` to `^1.29.0`. The low-level
  `Server` API was retained, so stdio and the existing REST routes behave
  identically.
- HTTP server `start()` now returns the underlying `http.Server`; added `stop()`
  and `getPort()` for graceful shutdown and ephemeral-port testing.
- CORS on the HTTP server now allows the `DELETE` method and the
  `Mcp-Session-Id` / `Last-Event-ID` headers (and exposes `Mcp-Session-Id`) to
  support the Streamable HTTP transport.

### Notes
- All 16 tools continue to work over stdio; stdout remains clean JSON-RPC.
- All legacy REST routes (`/health`, `/api/sync`, `/mcp/stream`, `/api/proxy`,
  `/mcp/tools/*`, `/mcp/execute`, `/api/info`, `/api/endpoints`, `/docs`) are
  unchanged. The exact-path `/mcp` handlers do not conflict with the
  `/mcp/tools/*`, `/mcp/stream`, or `/mcp/execute` sub-paths.
