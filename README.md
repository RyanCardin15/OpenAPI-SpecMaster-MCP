# OpenAPI Spec Master MCP Server (`v2.0.0`)

High-performance, security-hardened **Model Context Protocol (MCP)** server for **OpenAPI 2.0 (Swagger), 3.0.x, and 3.1.x** specifications — built for AI coding agents, the [Spec Master Web App](https://www.spexplorer.org), and the Spec Master VS Code Extension.

## Highlights

- **Full OpenAPI 2.0 / 3.0 / 3.1 Engine**: Atomic JSON/YAML parser, complete Swagger 2.0 → 3.0 normalizer, OpenAPI 3.1 (`webhooks`, type arrays, `const`, `$ref` siblings, numeric `exclusiveMin/Max`), and cycle-safe RFC 6901 `$ref` resolution.
- **Precomputed `SpecIndex` Performance**: Parses and indexes a 500-endpoint / 250-schema spec in **~14ms** with sub-millisecond cached analytics, O(1) endpoint/`operationId` lookups, weighted full-text search, and precomputed schema dependency/reachability graphs.
- **20 MCP Tools + 5 Resources + 3 Resource Templates + 4 Prompts + Autocomplete**: Includes breaking-change diffing (`diff_specs`), Spectral-style linting (`validate_api_design`), one-shot AI context bundling (`get_endpoint_bundle`), single-schema inspection (`get_schema_details`), valid TypeScript + Zod codegen, and multi-spec workspace management (`list_specs`).
- **Dual Transports**: Clean `stdio` transport and stateful **Streamable HTTP** (`/mcp`) + **Live Sync v2** REST/SSE bridge (`/api/sync`, `/api/spec`, `/api/focus`, `/mcp/stream`, `/api/proxy`).
- **Hot-Reload File Watching**: Preload any local OpenAPI file with `--spec ./openapi.yaml --watch` to auto-reindex and push live updates to connected AI clients, Web App, and VS Code.
- **Production Security**: Dual loopback binding (`127.0.0.1` + `::1`, never `0.0.0.0` unless explicit), DNS-rebinding `Host` guard, Origin/CORS allowlist, DNS-pinned SSRF protection (cloud metadata always blocked), path-traversal jail (`--root`), safe regex guard, session TTL/cap, and rate limiting.

---

## Quick Start

### Start the Local HTTP + Live Sync Server (Recommended for VS Code + Web App + AI Clients)

```bash
npx -y @ryancardin/openapi-spec-master-mcp@latest http
```

With a preloaded local OpenAPI spec and live hot-reload:

```bash
npx -y @ryancardin/openapi-spec-master-mcp@latest http --spec ./openapi.yaml --watch
```

### Run in Standalone STDIO Mode

```bash
npx -y @ryancardin/openapi-spec-master-mcp@latest
```

---

## Connect Your AI Client (Canonical `spec-master` Config)

All Spec Master surfaces use the server key **`spec-master`** and default Streamable HTTP endpoint **`http://localhost:3001/mcp`**.

### Claude Code

```bash
claude mcp add --transport http spec-master http://localhost:3001/mcp
```

### Cursor / Windsurf (`mcp.json`)

```json
{
  "mcpServers": {
    "spec-master": {
      "url": "http://localhost:3001/mcp"
    }
  }
}
```

### VS Code Copilot Agent Mode (`.vscode/mcp.json`)

```json
{
  "servers": {
    "spec-master": {
      "type": "http",
      "url": "http://localhost:3001/mcp"
    }
  }
}
```

### Claude Desktop

**Option A — Shared Live HTTP Server (via `mcp-remote`):**

```json
{
  "mcpServers": {
    "spec-master": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "http://localhost:3001/mcp"]
    }
  }
}
```

**Option B — Standalone STDIO:**

```json
{
  "mcpServers": {
    "spec-master": {
      "command": "npx",
      "args": ["-y", "@ryancardin/openapi-spec-master-mcp@latest"]
    }
  }
}
```

---

## CLI Options

```
openapi-spec-master-mcp [stdio] [options]
openapi-spec-master-mcp http [port] [options]

Options:
  -p, --port <port>        HTTP port (default: 3001, or PORT env var)
  --host <host>            Bind host (default: localhost -> 127.0.0.1 + ::1; never 0.0.0.0 unless explicit)
  -s, --spec <path|url>    Preload an OpenAPI 2.0/3.0/3.1 spec on startup
  -w, --watch              Watch local --spec file for hot-reload changes
  --root <dir>             Restrict file loading to a specific directory
  --allow-origin <origin>  Add allowed CORS origin (repeatable or comma-separated)
  --allow-private-network  Allow proxying / fetching RFC1918 private LAN targets
  -v, --version            Show version
  -h, --help               Show help
```

---

## MCP Capabilities

### 20 Tools

| Tool | Description |
| --- | --- |
| `load_openapi_spec` | Load OpenAPI 2.0/3.0/3.1 from `text`, `file` (with optional `watch`), or `url` into the multi-spec store. |
| `get_api_overview` | Precomputed overview: metadata, servers, endpoint/schema/webhook counts, security coverage, distributions. |
| `search_endpoints` | Weighted ranked search across paths, `operationId`, summaries, tags, params & schemas with pagination & `compact` mode. |
| `get_endpoint_details` | Full resolved endpoint contract (by `method`+`path` or `operationId`): parameters, requestBody/response schemas, auth, servers. |
| `get_endpoint_bundle` | **New** — One-shot AI coding bundle: contract + TypeScript (+ optional Zod) types + runnable snippet + sample payloads. |
| `get_schema_details` | **New** — Inspect a single component schema: dereferenced structure, dependencies, dependents, endpoints, TS type & mock. |
| `diff_specs` | **New** — Breaking vs. non-breaking diff between two specs with semantic version bump (`major`/`minor`/`patch`/`none`). |
| `list_specs` | **New** — List loaded specs, switch the active `specId`, or remove a spec. |
| `generate_code_examples` | Schema-aware examples with real server URL, auth headers, params & generated payload (`curl`, `javascript`, `typescript`, `python`, `go`, `httpie`). |
| `generate_typescript_types` | Valid TypeScript interfaces/types (`export type` for enums/unions/intersections), `nullable`, optional **Zod** schemas & `class-validator` decorators. |
| `validate_api_design` | Spectral-style OpenAPI linter (broken `$ref`s, duplicate `operationId`s, path params, security, pagination, docs) with 0–100 quality score. |
| `validate_request_examples` | Full JSON Schema validator for request, response, and parameter `example` & `examples` maps. |
| `search_request_body_properties` | Cycle-safe deep property search across request (and optional response) schemas with safe regex & pagination. |
| `find_schema_dependencies` | O(1) dependency graph lookup: transitive dependencies, dependents, cycles, and referencing endpoints. |
| `find_unused_schemas` | Accurate transitive reachability analysis starting strictly from `paths` and `webhooks`. |
| `extract_auth_patterns` | Security schemes, global-to-operation inheritance, explicit `security: []` opt-outs, and OAuth2 scope usage/gaps. |
| `generate_mock_data` | Cycle-safe realistic mock data with optional deterministic `seed` for schemas or endpoint request/response payloads. |
| `analyze_schema_evolution` | Extensibility, blast radius, breaking-change risk, and versioning strategy recommendations. |
| `get_api_analytics` | Precomputed distributions and API health metrics. |
| `export_documentation` | Export `markdown`, `json`, or `summary` docs with tag filtering and pagination. |

### Resources & Resource Templates

- `openapi://spec/overview` — Active spec metadata, servers, tags & analytics
- `openapi://spec/endpoints` — Compact catalog of all endpoints
- `openapi://spec/schemas` — Component schemas catalog with usage counts
- `openapi://spec/security` — Auth patterns & OAuth2 scope analysis
- `openapi://spec/raw` — Full parsed OpenAPI JSON document
- `openapi://spec/endpoints/{operationId}` — Resolved endpoint details (with autocomplete)
- `openapi://spec/schemas/{schemaName}` — Dereferenced schema & dependency info (with autocomplete)
- `openapi://spec/tags/{tag}` — Endpoints grouped by tag (with autocomplete)

### Prompts

- `implement-endpoint-client` — Generate a typed client function and unit test for an endpoint
- `api-security-audit` — Prioritized security review from live auth & linter data
- `review-breaking-changes` — Breaking change review & migration guide between two loaded specs
- `design-review` — Holistic OpenAPI design review with concrete patches

---

## HTTP & Live Sync v2 Protocol (`http` mode)

| Method & Path | Purpose |
| --- | --- |
| `POST` / `GET` / `DELETE` `/mcp` | Stateful MCP Streamable HTTP transport (`Mcp-Session-Id`, 30m idle TTL, 100-session cap) |
| `GET /health` | Protocol v2 health, version, `specHash`, `revision`, counts, active sessions & capabilities |
| `POST /api/sync` | Synchronize an OpenAPI spec (15MB cap, deduplicated by `specHash`, echo-safe via `clientId`) |
| `GET /api/spec` | Fetch current active spec + extracted endpoints (`?specId=` optional) |
| `POST /api/focus` | Broadcast `focus_endpoint` event across connected SSE clients |
| `GET /mcp/stream` | SSE stream (`retry: 3000`, `id:`, 25s `ping`, `spec_updated`, `focus_endpoint`, `?summary=1`) |
| `POST /api/proxy` | SSRF-hardened CORS proxy for local/remote API testing (10MB cap, 30s timeout, 5 redirects) |
| `GET /api/info` · `GET /api/endpoints` · `GET /docs` | Info, ranked paginated endpoint search, and full server catalog |
| `POST /mcp/tools/list` · `POST /mcp/tools/call` · `POST /mcp/execute` | Legacy REST tool helper routes |

---

## Development & Verification

```bash
npm run typecheck   # tsc --noEmit (strict + noUnusedLocals/Parameters)
npm run build       # clean + tsc + executable bin permissions
npm test            # Vitest suite (120+ tests incl. stdio, Streamable HTTP, security & 500-endpoint benchmark)
npm run check       # typecheck + build + test
```
