import { randomUUID } from 'node:crypto';
import http, { Server as HttpServer } from 'node:http';
import express from 'express';
import cors from 'cors';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ErrorCode, McpError, isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { PACKAGE_VERSION, PROTOCOL_VERSION } from '../utils/version.js';
import {
  TokenBucketRateLimiter,
  isHostHeaderAllowed,
  isOriginAllowed,
} from '../security/http-guard.js';
import { SSRFError, safeHttpRequest } from '../security/ssrf.js';
import { LoadedSpecEntry, SpecStore, SpecStoreOptions } from '../core/spec-store.js';
import { SyncSource } from '../types/openapi.js';
import { OpenAPIToolHandlers, toolDefinitions } from './tool-handlers.js';
import { createConfiguredMcpServer } from './server.js';
import { RESOURCE_TEMPLATES, STATIC_RESOURCES } from './resources.js';
import { promptDefinitions } from './prompts.js';

const MAX_SESSIONS = 100;
const SESSION_TTL_MS = 30 * 60 * 1000; // 30 minutes
const MAX_SSE_CLIENTS = 100;
const SSE_PING_INTERVAL_MS = 25_000;
const PROXY_MAX_BYTES = 10 * 1024 * 1024;
const PROXY_MAX_TIMEOUT_MS = 30_000;

interface SessionRecord {
  transport: StreamableHTTPServerTransport;
  server: Server;
  lastActivity: number;
}

interface SseClient {
  res: express.Response;
  summaryOnly: boolean;
  keepAlive: ReturnType<typeof setInterval>;
}

export interface HTTPServerOptions extends SpecStoreOptions {
  port?: number;
  host?: string;
  allowOrigins?: string[];
  allowPrivateNetwork?: boolean;
  rateLimitPerMinute?: number;
  store?: SpecStore;
}

export class OpenAPIExplorerHTTPServer {
  public readonly app: express.Application;
  public readonly handlers: OpenAPIToolHandlers;
  private readonly port: number;
  private readonly host: string;
  private readonly allowOrigins: string[];
  private readonly allowPrivateNetwork: boolean;
  private readonly rateLimiter: TokenBucketRateLimiter;

  private sseClients = new Set<SseClient>();
  private sseEventSeq = 0;
  private sessions = new Map<string, SessionRecord>();
  private sessionCleanupTimer: ReturnType<typeof setInterval> | null = null;
  private httpServer: HttpServer | null = null;
  private ipv6Server: HttpServer | null = null;

  constructor(portOrOptions: number | HTTPServerOptions = 3001) {
    const opts: HTTPServerOptions =
      typeof portOrOptions === 'number' ? { port: portOrOptions } : portOrOptions;

    this.port = opts.port ?? 3001;
    this.host = opts.host ?? 'localhost';
    this.allowOrigins = opts.allowOrigins ?? [];
    this.allowPrivateNetwork = Boolean(opts.allowPrivateNetwork);
    this.rateLimiter = new TokenBucketRateLimiter(opts.rateLimitPerMinute ?? 600);

    this.app = express();
    this.handlers = new OpenAPIToolHandlers({
      store: opts.store,
      rootDir: opts.rootDir,
      allowPrivateNetwork: this.allowPrivateNetwork,
      maxSpecs: opts.maxSpecs,
    });

    // React to spec changes from any source (tools, /api/sync, --watch, list_specs switch)
    this.handlers.store.on('spec_changed', ({ entry }: { entry: LoadedSpecEntry }) => {
      this.broadcastSpecUpdate(entry);
      this.notifyMcpResourcesChanged();
    });

    this.setupMiddleware();
    this.setupRoutes();

    this.sessionCleanupTimer = setInterval(() => this.evictIdleSessions(), 60_000);
    this.sessionCleanupTimer.unref();
  }

  private setupMiddleware(): void {
    // 1. DNS rebinding Host header guard
    this.app.use((req, res, next) => {
      if (!isHostHeaderAllowed(req.headers.host, this.host)) {
        res.status(403).json({
          error: {
            code: 'FORBIDDEN_HOST',
            message: `Host header "${req.headers.host}" is not allowed on loopback server.`,
          },
        });
        return;
      }
      next();
    });

    // 2. Origin allowlist enforcement for browser requests
    this.app.use((req, res, next) => {
      const origin = req.headers.origin;
      if (origin && !isOriginAllowed(origin, this.allowOrigins)) {
        res.status(403).json({
          error: {
            code: 'FORBIDDEN_ORIGIN',
            message: `Origin "${origin}" is not allowed. Configure --allow-origin to permit it.`,
          },
        });
        return;
      }
      next();
    });

    // 3. CORS with strict dynamic allowlist
    this.app.use(
      cors({
        origin: (origin, callback) => {
          if (isOriginAllowed(origin, this.allowOrigins)) {
            callback(null, true);
          } else {
            callback(null, false);
          }
        },
        methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
        allowedHeaders: ['Content-Type', 'Authorization', 'Mcp-Session-Id', 'Last-Event-ID'],
        exposedHeaders: ['Mcp-Session-Id'],
      })
    );

    // 4. Lightweight per-IP rate limiting (skip /health)
    this.app.use((req, res, next) => {
      if (req.path === '/health') {
        next();
        return;
      }
      const key = req.ip || req.socket.remoteAddress || 'local';
      if (!this.rateLimiter.allow(key)) {
        res.status(429).json({
          error: {
            code: 'RATE_LIMITED',
            message: 'Too many requests; please slow down.',
          },
        });
        return;
      }
      next();
    });

    this.app.use(express.json({ limit: '15mb' }));
    this.app.use(express.urlencoded({ extended: true, limit: '15mb' }));
  }

  private setupRoutes(): void {
    // -----------------------------------------------------------------------
    // Health Check (Protocol v2)
    // -----------------------------------------------------------------------
    this.app.get('/health', (_req, res) => {
      const active = this.handlers.currentEntry;
      res.json({
        status: 'ok',
        version: PACKAGE_VERSION,
        protocolVersion: PROTOCOL_VERSION,
        timestamp: new Date().toISOString(),
        hasSpec: Boolean(active),
        specId: active?.metadata.specId ?? null,
        specName: active?.metadata.name ?? null,
        specTitle: active?.metadata.title ?? null,
        specHash: active?.metadata.specHash ?? null,
        revision: this.handlers.store.getRevision(),
        endpoints: active?.index.endpoints.length ?? 0,
        schemas: active?.index.schemaNames.length ?? 0,
        activeSessions: this.sessions.size,
        capabilities: [
          'streamable-http',
          'tools',
          'resources',
          'prompts',
          'completions',
          'live-sync-v2',
          'focus',
          'diff',
          'multi-spec',
          'watch',
        ],
      });
    });

    // -----------------------------------------------------------------------
    // Modern MCP Streamable HTTP Transport (POST / GET / DELETE /mcp)
    // -----------------------------------------------------------------------
    this.app.post('/mcp', async (req, res) => {
      try {
        const sessionId = req.headers['mcp-session-id'] as string | undefined;
        let record: SessionRecord | undefined;

        if (sessionId && this.sessions.has(sessionId)) {
          record = this.sessions.get(sessionId)!;
          record.lastActivity = Date.now();
        } else if (!sessionId && isInitializeRequest(req.body)) {
          this.evictIdleSessions();
          if (this.sessions.size >= MAX_SESSIONS) {
            res.status(503).json({
              jsonrpc: '2.0',
              error: { code: -32000, message: `Session limit reached (${MAX_SESSIONS})` },
              id: null,
            });
            return;
          }

          const server = createConfiguredMcpServer(this.handlers);
          const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => randomUUID(),
            onsessioninitialized: (sid) => {
              this.sessions.set(sid, { transport, server, lastActivity: Date.now() });
            },
          });

          transport.onclose = () => {
            if (transport.sessionId) {
              this.sessions.delete(transport.sessionId);
            }
          };

          await server.connect(transport);
          record = { transport, server, lastActivity: Date.now() };
        } else {
          res.status(400).json({
            jsonrpc: '2.0',
            error: { code: -32000, message: 'Bad Request: No valid session ID provided' },
            id: null,
          });
          return;
        }

        await record.transport.handleRequest(req, res, req.body);
      } catch (error) {
        console.error('Error handling MCP POST request:', error);
        if (!res.headersSent) {
          res.status(500).json({
            jsonrpc: '2.0',
            error: { code: -32603, message: 'Internal server error' },
            id: null,
          });
        }
      }
    });

    const handleSessionRequest = async (req: express.Request, res: express.Response) => {
      const sessionId = req.headers['mcp-session-id'] as string | undefined;
      if (!sessionId || !this.sessions.has(sessionId)) {
        res.status(400).send('Invalid or missing session ID');
        return;
      }
      const record = this.sessions.get(sessionId)!;
      record.lastActivity = Date.now();
      await record.transport.handleRequest(req, res);
    };

    this.app.get('/mcp', handleSessionRequest);
    this.app.delete('/mcp', handleSessionRequest);

    // -----------------------------------------------------------------------
    // Legacy MCP REST Routes
    // -----------------------------------------------------------------------
    this.app.post('/mcp/tools/list', (_req, res) => {
      res.json({ tools: toolDefinitions });
    });

    this.app.post('/mcp/tools/call', async (req, res) => {
      try {
        const { name, arguments: args } = req.body || {};
        const result = await this.handleCallTool(name, args);
        res.json(result);
      } catch (error) {
        this.handleError(res, error);
      }
    });

    this.app.post('/mcp/execute', async (req, res) => {
      const { tool, args, stream = false } = req.body || {};

      if (stream) {
        const headers: Record<string, string> = {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        };
        if (req.headers.origin && isOriginAllowed(req.headers.origin, this.allowOrigins)) {
          headers['Access-Control-Allow-Origin'] = req.headers.origin;
        }
        res.writeHead(200, headers);

        try {
          res.write(`data: ${JSON.stringify({ type: 'start', tool, timestamp: new Date().toISOString() })}\n\n`);
          const result = await this.handleCallTool(tool, args);
          res.write(`data: ${JSON.stringify({ type: 'result', data: result, timestamp: new Date().toISOString() })}\n\n`);
          res.write(`data: ${JSON.stringify({ type: 'complete', timestamp: new Date().toISOString() })}\n\n`);
          res.end();
        } catch (error) {
          res.write(
            `data: ${JSON.stringify({
              type: 'error',
              error: error instanceof Error ? error.message : 'Unknown error',
              timestamp: new Date().toISOString(),
            })}\n\n`
          );
          res.end();
        }
      } else {
        try {
          const result = await this.handleCallTool(tool, args);
          res.json(result);
        } catch (error) {
          this.handleError(res, error);
        }
      }
    });

    // -----------------------------------------------------------------------
    // Live-Sync v2 SSE Stream (GET /mcp/stream)
    // -----------------------------------------------------------------------
    this.app.get('/mcp/stream', (req, res) => {
      if (this.sseClients.size >= MAX_SSE_CLIENTS) {
        res.status(503).json({ error: 'Too many SSE clients connected' });
        return;
      }

      const summaryOnly = req.query.summary === '1' || req.query.summary === 'true';
      const sseHeaders: Record<string, string> = {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      };
      if (req.headers.origin && isOriginAllowed(req.headers.origin, this.allowOrigins)) {
        sseHeaders['Access-Control-Allow-Origin'] = req.headers.origin;
      }

      res.writeHead(200, sseHeaders);
      res.write('retry: 3000\n\n');

      const client: SseClient = {
        res,
        summaryOnly,
        keepAlive: setInterval(() => {
          this.writeSseEvent(client, {
            type: 'ping',
            revision: this.handlers.store.getRevision(),
            timestamp: new Date().toISOString(),
          });
        }, SSE_PING_INTERVAL_MS),
      };
      client.keepAlive.unref();

      this.sseClients.add(client);

      // Immediate connection event
      this.writeSseEvent(client, {
        type: 'connection',
        message: 'Connected to OpenAPI Spec Master MCP Server',
        version: PACKAGE_VERSION,
        protocolVersion: PROTOCOL_VERSION,
        revision: this.handlers.store.getRevision(),
        timestamp: new Date().toISOString(),
      });

      // Immediately push active spec if already loaded
      const active = this.handlers.currentEntry;
      if (active) {
        this.writeSseEvent(client, this.buildSpecUpdatedPayload(active, summaryOnly, 'server'));
      }

      req.on('close', () => this.removeSseClient(client));
    });

    // -----------------------------------------------------------------------
    // Real-time Sync Endpoint (POST /api/sync)
    // -----------------------------------------------------------------------
    this.app.post('/api/sync', async (req, res) => {
      try {
        const { spec, name, specId, source, sourcePath, clientId } = req.body || {};
        if (!spec) {
          res.status(400).json({ error: 'Missing specification data in request body' });
          return;
        }

        const specContent = typeof spec === 'string' ? spec : JSON.stringify(spec);
        const syncSource: SyncSource =
          source && ['vscode', 'webapp', 'mcp', 'cli', 'sync'].includes(source) ? source : 'sync';

        const { entry, status } = await this.handlers.loadSpecFromText(specContent, {
          specId,
          name,
          source: syncSource,
          sourcePath,
          clientId,
        });

        res.json({
          status,
          success: true,
          revision: entry.metadata.revision,
          specHash: entry.metadata.specHash,
          specId: entry.metadata.specId,
          name: entry.metadata.name,
          endpoints: entry.index.endpoints.length,
          schemas: entry.index.schemaNames.length,
          timestamp: entry.metadata.loadedAt,
        });
      } catch (error) {
        res.status(400).json({
          error: error instanceof Error ? error.message : 'Unknown error during synchronization',
        });
      }
    });

    // -----------------------------------------------------------------------
    // Fetch Loaded Spec on Demand (GET /api/spec)
    // -----------------------------------------------------------------------
    this.app.get('/api/spec', (req, res) => {
      const specId = typeof req.query.specId === 'string' ? req.query.specId : undefined;
      const entry = this.handlers.store.get(specId);
      if (!entry) {
        res.status(404).json({ error: 'No OpenAPI specification loaded' });
        return;
      }

      res.json({
        revision: entry.metadata.revision,
        specHash: entry.metadata.specHash,
        specId: entry.metadata.specId,
        name: entry.metadata.name,
        source: entry.metadata.source,
        timestamp: entry.metadata.loadedAt,
        spec: entry.index.spec,
        endpoints: entry.index.endpoints,
      });
    });

    // -----------------------------------------------------------------------
    // Cross-Client Endpoint Focus Broadcast (POST /api/focus)
    // -----------------------------------------------------------------------
    this.app.post('/api/focus', (req, res) => {
      const { method, path, operationId, clientId } = req.body || {};
      if (!method || !path) {
        res.status(400).json({ error: 'Missing required fields: method and path' });
        return;
      }

      const payload = {
        type: 'focus_endpoint',
        method: String(method).toUpperCase(),
        path: String(path),
        operationId: operationId ? String(operationId) : undefined,
        clientId: clientId ? String(clientId) : undefined,
        timestamp: new Date().toISOString(),
      };

      for (const client of Array.from(this.sseClients)) {
        this.writeSseEvent(client, payload);
      }

      res.json({
        status: 'ok',
        method: payload.method,
        path: payload.path,
        operationId: payload.operationId,
        timestamp: payload.timestamp,
      });
    });

    // -----------------------------------------------------------------------
    // Hardened CORS Proxy for Visual API Testing (POST /api/proxy)
    // -----------------------------------------------------------------------
    this.app.post('/api/proxy', async (req, res) => {
      try {
        const { url, method, headers, body, timeoutMs } = req.body || {};
        if (!url || typeof url !== 'string') {
          res.status(400).json({ code: 'PROXY_INVALID_URL', error: 'Missing url in request body' });
          return;
        }

        const clampedTimeout =
          typeof timeoutMs === 'number' && Number.isFinite(timeoutMs)
            ? Math.min(Math.max(timeoutMs, 1000), PROXY_MAX_TIMEOUT_MS)
            : PROXY_MAX_TIMEOUT_MS;

        const result = await safeHttpRequest(url, {
          method: typeof method === 'string' ? method : 'GET',
          headers: headers && typeof headers === 'object' ? headers : undefined,
          body,
          // Local API testing allows localhost/127.0.0.1/::1, blocks metadata ALWAYS, blocks RFC1918 unless opted in
          allowLoopback: true,
          allowPrivateNetwork: this.allowPrivateNetwork,
          maxBytes: PROXY_MAX_BYTES,
          timeoutMs: clampedTimeout,
          maxRedirects: 5,
        });

        res.json({
          status: result.status,
          statusText: result.statusText,
          duration: result.duration,
          size: result.size,
          headers: result.headers,
          body: result.body,
          isJson: result.isJson,
        });
      } catch (error) {
        if (error instanceof SSRFError) {
          res.status(error.statusCode).json({
            code: error.code,
            error: error.message,
          });
          return;
        }
        res.status(500).json({
          code: 'PROXY_NETWORK_ERROR',
          error: error instanceof Error ? error.message : 'Unknown error during proxied request',
        });
      }
    });

    // -----------------------------------------------------------------------
    // API Info & Ranked Endpoint Search Helpers
    // -----------------------------------------------------------------------
    this.app.get('/api/info', (req, res) => {
      const specId = typeof req.query.specId === 'string' ? req.query.specId : undefined;
      const entry = this.handlers.store.get(specId);
      if (!entry) {
        res.status(404).json({ error: 'No OpenAPI specification loaded' });
        return;
      }

      res.json({
        specId: entry.metadata.specId,
        revision: entry.metadata.revision,
        specHash: entry.metadata.specHash,
        title: entry.index.spec.info.title,
        version: entry.index.spec.info.version,
        openapiVersion: entry.index.spec.openapi,
        description: entry.index.spec.info.description,
        endpoints: entry.index.endpoints.length,
        schemas: entry.index.schemaNames.length,
        analytics: entry.index.analytics,
      });
    });

    this.app.get('/api/endpoints', (req, res) => {
      const specId = typeof req.query.specId === 'string' ? req.query.specId : undefined;
      const entry = this.handlers.store.get(specId);
      if (!entry || entry.index.endpoints.length === 0) {
        res.status(404).json({ error: 'No endpoints available' });
        return;
      }

      const query = typeof req.query.query === 'string' ? req.query.query : undefined;
      const method = typeof req.query.method === 'string' ? req.query.method : undefined;
      const tag = typeof req.query.tag === 'string' ? req.query.tag : undefined;
      const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? '50'), 10) || 50, 1), 200);
      const offset = Math.max(parseInt(String(req.query.offset ?? '0'), 10) || 0, 0);

      const result = entry.index.searchEndpoints({
        query,
        methods: method ? [method] : undefined,
        tags: tag ? [tag] : undefined,
        limit,
        offset,
      });

      res.json({
        total: result.total,
        offset: result.offset,
        limit: result.limit,
        hasMore: result.hasMore,
        results: result.items.map(({ endpoint: ep, score }) => ({
          method: ep.method,
          path: ep.path,
          operationId: ep.operationId,
          summary: ep.summary,
          tags: ep.tags,
          complexity: ep.complexity,
          deprecated: ep.deprecated,
          score,
        })),
      });
    });

    // -----------------------------------------------------------------------
    // Self-Describing Server Catalog (GET /docs)
    // -----------------------------------------------------------------------
    this.app.get('/docs', (_req, res) => {
      res.json({
        name: 'OpenAPI Spec Master MCP Server',
        package: '@ryancardin/openapi-spec-master-mcp',
        version: PACKAGE_VERSION,
        protocolVersion: PROTOCOL_VERSION,
        description: 'OpenAPI 2.0/3.0/3.1 MCP server with Streamable HTTP, live sync v2, linting, diffing, and codegen',
        endpoints: {
          'GET /health': 'Server health, version, protocolVersion, active spec metadata',
          'POST /mcp': 'MCP Streamable HTTP transport (initialize + JSON-RPC)',
          'GET /mcp': 'MCP Streamable HTTP server->client SSE stream (Mcp-Session-Id required)',
          'DELETE /mcp': 'Terminate an MCP Streamable HTTP session',
          'POST /api/sync': 'Synchronize an OpenAPI specification (deduplicated by specHash)',
          'GET /api/spec': 'Fetch current loaded specification and extracted endpoints',
          'POST /api/focus': 'Broadcast an endpoint focus event to connected SSE clients',
          'POST /api/proxy': 'SSRF-hardened CORS proxy for visual API testing',
          'GET /mcp/stream': 'SSE stream for real-time spec_updated & focus_endpoint events',
          'GET /api/info': 'Loaded API info and precomputed analytics',
          'GET /api/endpoints': 'Ranked endpoint search with pagination',
          'POST /mcp/tools/list': 'List MCP tools (legacy REST)',
          'POST /mcp/tools/call': 'Invoke an MCP tool (legacy REST)',
          'POST /mcp/execute': 'Execute tool with optional SSE streaming (legacy REST)',
          'GET /docs': 'This catalog',
        },
        tools: toolDefinitions.map((t) => ({ name: t.name, description: t.description })),
        resources: STATIC_RESOURCES.map((r) => ({ uri: r.uri, name: r.name })),
        resourceTemplates: RESOURCE_TEMPLATES.map((t) => ({ uriTemplate: t.uriTemplate, name: t.name })),
        prompts: promptDefinitions.map((p) => ({ name: p.name, description: p.description })),
      });
    });
  }

  private buildSpecUpdatedPayload(
    entry: LoadedSpecEntry,
    summaryOnly: boolean,
    overrideSource?: SyncSource
  ): Record<string, unknown> {
    const base: Record<string, unknown> = {
      type: 'spec_updated',
      revision: entry.metadata.revision,
      specHash: entry.metadata.specHash,
      specId: entry.metadata.specId,
      name: entry.metadata.name,
      source: overrideSource ?? entry.metadata.source,
      clientId: entry.metadata.clientId,
      timestamp: entry.metadata.loadedAt,
    };

    if (summaryOnly) {
      return {
        ...base,
        endpointsCount: entry.index.endpoints.length,
        schemasCount: entry.index.schemaNames.length,
      };
    }

    return {
      ...base,
      spec: entry.index.spec,
      endpoints: entry.index.endpoints,
    };
  }

  private writeSseEvent(client: SseClient, payload: Record<string, unknown>): void {
    try {
      const id = ++this.sseEventSeq;
      client.res.write(`id: ${id}\ndata: ${JSON.stringify(payload)}\n\n`);
    } catch {
      this.removeSseClient(client);
    }
  }

  private removeSseClient(client: SseClient): void {
    clearInterval(client.keepAlive);
    this.sseClients.delete(client);
    try {
      if (!client.res.writableEnded) {
        client.res.end();
      }
    } catch {
      // ignore
    }
  }

  private broadcastSpecUpdate(entry: LoadedSpecEntry): void {
    for (const client of Array.from(this.sseClients)) {
      const payload = this.buildSpecUpdatedPayload(entry, client.summaryOnly);
      this.writeSseEvent(client, payload);
    }
  }

  private notifyMcpResourcesChanged(): void {
    for (const record of this.sessions.values()) {
      record.server.sendResourceListChanged().catch(() => {
        // Ignore sessions not listening for server->client notifications
      });
    }
  }

  private evictIdleSessions(): void {
    const cutoff = Date.now() - SESSION_TTL_MS;
    for (const [sid, record] of this.sessions.entries()) {
      if (record.lastActivity < cutoff) {
        this.sessions.delete(sid);
        record.transport.close().catch(() => {});
      }
    }
  }

  private async handleCallTool(name: string, args: unknown) {
    try {
      return await this.handlers.callTool(name, args);
    } catch (error) {
      if (error instanceof McpError) throw error;
      if (error instanceof Error && error.message.startsWith('Unknown tool:')) {
        throw new McpError(ErrorCode.MethodNotFound, error.message);
      }
      throw new McpError(
        ErrorCode.InternalError,
        `Error executing tool ${name}: ${error instanceof Error ? error.message : 'Unknown error'}`
      );
    }
  }

  private handleError(res: express.Response, error: unknown): void {
    if (error instanceof McpError) {
      res.status(400).json({ error: { code: error.code, message: error.message } });
    } else {
      res.status(500).json({
        error: {
          code: 'INTERNAL_ERROR',
          message: error instanceof Error ? error.message : 'Unknown error occurred',
        },
      });
    }
  }

  /**
   * Start listening synchronously (returning the primary HttpServer).
   * When host is `"localhost"`, binds `127.0.0.1` and also attempts `::1` on the
   * same port so `http://localhost:<port>` works over both IPv4 and IPv6 on macOS
   * without ever exposing `0.0.0.0`.
   */
  public start(): HttpServer {
    const primaryHost = this.host === 'localhost' ? '127.0.0.1' : this.host;
    const server = http.createServer(this.app);

    server.listen(this.port, primaryHost, () => {
      const boundPort = this.getPort();
      if (this.host === 'localhost') {
        this.bindIpv6Loopback(boundPort);
      }
    });

    this.httpServer = server;
    return server;
  }

  /**
   * Async helper that resolves once the primary socket is bound and returns the actual port.
   */
  public async listen(): Promise<number> {
    const primaryHost = this.host === 'localhost' ? '127.0.0.1' : this.host;
    const server = http.createServer(this.app);
    this.httpServer = server;

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.port, primaryHost, () => {
        server.off('error', reject);
        resolve();
      });
    });

    const boundPort = this.getPort();
    if (this.host === 'localhost') {
      await this.bindIpv6Loopback(boundPort);
    }

    return boundPort;
  }

  private async bindIpv6Loopback(port: number): Promise<void> {
    try {
      const v6 = http.createServer(this.app);
      await new Promise<void>((resolve) => {
        v6.once('error', () => {
          // IPv6 loopback unavailable or port already bound on ::1 — primary 127.0.0.1 still works
          resolve();
        });
        v6.listen({ port, host: '::1', ipv6Only: true }, () => {
          this.ipv6Server = v6;
          resolve();
        });
      });
    } catch {
      // Ignore optional IPv6 loopback failures
    }
  }

  public async stop(): Promise<void> {
    if (this.sessionCleanupTimer) {
      clearInterval(this.sessionCleanupTimer);
      this.sessionCleanupTimer = null;
    }

    for (const client of Array.from(this.sseClients)) {
      this.removeSseClient(client);
    }

    for (const record of this.sessions.values()) {
      try {
        await record.transport.close();
      } catch {
        // ignore close errors during shutdown
      }
    }
    this.sessions.clear();

    this.handlers.store.dispose();

    const closeServer = (srv: HttpServer | null) =>
      srv
        ? new Promise<void>((resolve) => {
            srv.close(() => resolve());
            srv.closeIdleConnections?.();
          })
        : Promise.resolve();

    await Promise.all([closeServer(this.httpServer), closeServer(this.ipv6Server)]);
    this.httpServer = null;
    this.ipv6Server = null;
  }

  public getPort(): number {
    const addr = this.httpServer?.address();
    return addr && typeof addr === 'object' ? addr.port : this.port;
  }

  public getActiveSessionCount(): number {
    return this.sessions.size;
  }
}
