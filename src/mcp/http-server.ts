import { randomUUID } from 'node:crypto';
import type { Server as HttpServer } from 'node:http';
import express from 'express';
import cors from 'cors';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ErrorCode,
  isInitializeRequest,
} from '@modelcontextprotocol/sdk/types.js';
import { generateAnalytics } from '../utils/analytics.js';
import { OpenAPIToolHandlers, toolDefinitions } from './tool-handlers.js';

const PROXY_TIMEOUT_MS = 30000;

export class OpenAPIExplorerHTTPServer {
  private app: express.Application;
  private handlers: OpenAPIToolHandlers;
  private sseClients: express.Response[] = [];
  private port: number;
  private httpServer: HttpServer | null = null;
  // Active Streamable HTTP transports keyed by MCP session id. Every session
  // shares the single `this.handlers` instance, so a spec loaded via /api/sync
  // (or any REST route) is immediately visible to streamable-HTTP clients and
  // vice versa.
  private transports: Record<string, StreamableHTTPServerTransport> = {};

  constructor(port: number = 3001) {
    this.port = port;
    this.app = express();
    this.handlers = new OpenAPIToolHandlers({
      // When a spec is loaded via the load_openapi_spec tool, broadcast it
      // to connected SSE clients just like /api/sync does.
      onSpecLoaded: () => this.broadcastSpecUpdate('tool'),
    });

    this.setupMiddleware();
    this.setupRoutes();
  }

  private setupMiddleware() {
    this.app.use(cors({
      origin: '*',
      methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'Mcp-Session-Id', 'Last-Event-ID'],
      exposedHeaders: ['Mcp-Session-Id'],
    }));

    this.app.use(express.json({ limit: '10mb' }));
    this.app.use(express.urlencoded({ extended: true }));
  }

  // Build a low-level MCP Server wired to the shared tool handlers. A fresh
  // Server is created per Streamable HTTP session, but they all delegate to the
  // same `this.handlers`, keeping spec state consistent across every transport.
  private createMcpServer(): Server {
    const server = new Server(
      { name: 'openapi-explorer', version: '1.2.0' },
      { capabilities: { tools: {} } }
    );

    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: toolDefinitions,
    }));

    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args } = request.params;
      try {
        return await this.handlers.callTool(name, args);
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: `Error: ${error instanceof Error ? error.message : 'Unknown error occurred'}`,
            },
          ],
          isError: true,
        };
      }
    });

    return server;
  }

  private setupRoutes() {
    // Health check
    this.app.get('/health', (req, res) => {
      res.json({
        status: 'healthy',
        timestamp: new Date().toISOString(),
        hasSpec: !!this.handlers.currentSpec,
        endpoints: this.handlers.currentEndpoints.length
      });
    });

    // ---------------------------------------------------------------------
    // Modern MCP Streamable HTTP transport (POST/GET/DELETE on exact `/mcp`).
    // Express matches these exact paths only, so they never collide with the
    // legacy `/mcp/tools/*`, `/mcp/stream`, or `/mcp/execute` sub-paths below.
    // Stateful: an `initialize` POST mints a session id (returned via the
    // Mcp-Session-Id header); subsequent POST/GET/DELETE reuse it.
    // ---------------------------------------------------------------------
    this.app.post('/mcp', async (req, res) => {
      try {
        const sessionId = req.headers['mcp-session-id'] as string | undefined;
        let transport: StreamableHTTPServerTransport;

        if (sessionId && this.transports[sessionId]) {
          // Reuse the transport for an established session.
          transport = this.transports[sessionId];
        } else if (!sessionId && isInitializeRequest(req.body)) {
          // New initialization request: create a transport + MCP server pair.
          transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => randomUUID(),
            onsessioninitialized: (sid) => {
              this.transports[sid] = transport;
            },
          });

          transport.onclose = () => {
            if (transport.sessionId) {
              delete this.transports[transport.sessionId];
            }
          };

          const server = this.createMcpServer();
          await server.connect(transport);
        } else {
          res.status(400).json({
            jsonrpc: '2.0',
            error: { code: -32000, message: 'Bad Request: No valid session ID provided' },
            id: null,
          });
          return;
        }

        await transport.handleRequest(req, res, req.body);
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

    // GET (server->client SSE stream) and DELETE (session teardown) reuse the
    // transport bound to the supplied session id.
    const handleSessionRequest = async (req: express.Request, res: express.Response) => {
      const sessionId = req.headers['mcp-session-id'] as string | undefined;
      if (!sessionId || !this.transports[sessionId]) {
        res.status(400).send('Invalid or missing session ID');
        return;
      }
      const transport = this.transports[sessionId];
      await transport.handleRequest(req, res);
    };

    this.app.get('/mcp', handleSessionRequest);
    this.app.delete('/mcp', handleSessionRequest);

    // MCP protocol endpoints
    this.app.post('/mcp/tools/list', async (req, res) => {
      try {
        res.json({ tools: toolDefinitions });
      } catch (error) {
        this.handleError(res, error);
      }
    });

    this.app.post('/mcp/tools/call', async (req, res) => {
      try {
        const { name, arguments: args } = req.body;
        const result = await this.handleCallTool(name, args);
        res.json(result);
      } catch (error) {
        this.handleError(res, error);
      }
    });

    // Streaming endpoint for real-time updates (SSE)
    this.app.get('/mcp/stream', (req, res) => {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'Access-Control-Allow-Origin': '*',
      });

      // Register client
      this.sseClients.push(res);

      // Send initial connection message
      res.write(`data: ${JSON.stringify({
        type: 'connection',
        message: 'Connected to OpenAPI Explorer MCP Server',
        timestamp: new Date().toISOString()
      })}\n\n`);

      // If a specification is already loaded, push it immediately to this client
      if (this.handlers.currentSpec) {
        res.write(`data: ${JSON.stringify({
          type: 'spec_updated',
          source: 'server',
          name: this.handlers.currentSpec.info?.title || 'API Spec',
          spec: this.handlers.currentSpec,
          endpoints: this.handlers.currentEndpoints
        })}\n\n`);
      }

      // Keep connection alive
      const keepAlive = setInterval(() => {
        res.write(`data: ${JSON.stringify({
          type: 'ping',
          timestamp: new Date().toISOString()
        })}\n\n`);
      }, 30000);

      req.on('close', () => {
        clearInterval(keepAlive);
        this.sseClients = this.sseClients.filter(client => client !== res);
      });
    });

    // Real-time synchronization endpoint
    this.app.post('/api/sync', async (req, res) => {
      try {
        const { spec, name } = req.body;
        if (!spec) {
          return res.status(400).json({ error: 'Missing specification data in request body' });
        }

        // Handle both stringified and object formats
        const specContent = typeof spec === 'string' ? spec : JSON.stringify(spec);
        await this.handlers.loadSpecFromText(specContent);

        // Broadcast to all active SSE streams
        this.broadcastSpecUpdate('sync', name);

        res.json({
          success: true,
          message: 'Specification updated and synchronized',
          endpoints: this.handlers.currentEndpoints.length
        });
      } catch (error) {
        console.error('Error synchronizing spec:', error);
        res.status(500).json({
          error: error instanceof Error ? error.message : 'Unknown error during synchronization'
        });
      }
    });

    // CORS Proxy / Request Runner for Visual API Testing
    this.app.post('/api/proxy', async (req, res) => {
      try {
        const { url, method, headers, body } = req.body;
        if (!url) {
          return res.status(400).json({ error: 'Missing url in request body' });
        }

        let parsedUrl: URL;
        try {
          parsedUrl = new URL(url);
        } catch {
          return res.status(400).json({ error: `Invalid url: ${url}` });
        }

        if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
          return res.status(400).json({ error: `Unsupported protocol: ${parsedUrl.protocol} (only http: and https: are allowed)` });
        }

        console.log(`Executing proxied request: ${method || 'GET'} ${url}`);

        const isHttps = parsedUrl.protocol === 'https:';
        const client = isHttps ? await import('https') : await import('http');

        const requestHeaders = { ...headers };

        if (!requestHeaders['user-agent']) {
          requestHeaders['user-agent'] = 'OpenAPI-Spec-Master-Agent/1.0';
        }

        let requestBodyString = '';
        if (body) {
          requestBodyString = typeof body === 'string' ? body : JSON.stringify(body);
          if (!requestHeaders['content-length'] && (method === 'POST' || method === 'PUT' || method === 'PATCH')) {
            requestHeaders['content-length'] = Buffer.byteLength(requestBodyString);
          }
        }

        const options = {
          method: method || 'GET',
          headers: requestHeaders,
          timeout: PROXY_TIMEOUT_MS
        };

        const startTime = Date.now();

        const request = client.request(url, options, (response) => {
          let responseData = '';
          response.on('data', (chunk) => {
            responseData += chunk;
          });

          response.on('end', () => {
            const duration = Date.now() - startTime;
            let responseBody = responseData;

            const contentType = response.headers['content-type'] || '';
            if (contentType.includes('application/json')) {
              try {
                responseBody = JSON.parse(responseData);
              } catch {
                // Keep raw
              }
            }

            res.json({
              status: response.statusCode,
              statusText: response.statusMessage,
              headers: response.headers,
              duration,
              body: responseBody
            });
          });
        });

        request.on('error', (err) => {
          console.error('Proxied request failed:', err);
          res.status(500).json({
            error: `Failed to execute request: ${err.message}`
          });
        });

        request.on('timeout', () => {
          request.destroy();
          res.status(504).json({
            error: `Request timed out (${PROXY_TIMEOUT_MS / 1000}s)`
          });
        });

        if (requestBodyString) {
          request.write(requestBodyString);
        }
        request.end();

      } catch (error) {
        console.error('CORS proxy error:', error);
        res.status(500).json({
          error: error instanceof Error ? error.message : 'Unknown error during proxied request'
        });
      }
    });

    // API information endpoint
    this.app.get('/api/info', (req, res) => {
      if (!this.handlers.currentSpec) {
        return res.status(404).json({ error: 'No OpenAPI specification loaded' });
      }

      res.json({
        title: this.handlers.currentSpec.info.title,
        version: this.handlers.currentSpec.info.version,
        description: this.handlers.currentSpec.info.description,
        endpoints: this.handlers.currentEndpoints.length,
        analytics: generateAnalytics(this.handlers.currentEndpoints)
      });
    });

    // Direct endpoint search
    this.app.get('/api/endpoints', (req, res) => {
      if (!this.handlers.currentEndpoints.length) {
        return res.status(404).json({ error: 'No endpoints available' });
      }

      const { query, method, tag, limit = 50 } = req.query;
      let filtered = [...this.handlers.currentEndpoints];

      if (query) {
        const searchTerm = (query as string).toLowerCase();
        filtered = filtered.filter(ep =>
          ep.path.toLowerCase().includes(searchTerm) ||
          ep.summary?.toLowerCase().includes(searchTerm) ||
          ep.description?.toLowerCase().includes(searchTerm)
        );
      }

      if (method) {
        filtered = filtered.filter(ep => ep.method.toLowerCase() === (method as string).toLowerCase());
      }

      if (tag) {
        filtered = filtered.filter(ep => ep.tags.includes(tag as string));
      }

      const limitNum = parseInt(limit as string);
      const results = filtered.slice(0, limitNum);

      res.json({
        total: filtered.length,
        limit: limitNum,
        results: results.map(ep => ({
          method: ep.method,
          path: ep.path,
          summary: ep.summary,
          tags: ep.tags,
          complexity: ep.complexity,
          deprecated: ep.deprecated
        }))
      });
    });

    // WebSocket-like endpoint for real-time tool execution
    this.app.post('/mcp/execute', async (req, res) => {
      const { tool, args, stream = false } = req.body;

      if (stream) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive',
          'Access-Control-Allow-Origin': '*',
        });

        try {
          // Send start event
          res.write(`data: ${JSON.stringify({
            type: 'start',
            tool,
            timestamp: new Date().toISOString()
          })}\n\n`);

          const result = await this.handleCallTool(tool, args);

          // Send result event
          res.write(`data: ${JSON.stringify({
            type: 'result',
            data: result,
            timestamp: new Date().toISOString()
          })}\n\n`);

          // Send completion event
          res.write(`data: ${JSON.stringify({
            type: 'complete',
            timestamp: new Date().toISOString()
          })}\n\n`);

          res.end();
        } catch (error) {
          res.write(`data: ${JSON.stringify({
            type: 'error',
            error: error instanceof Error ? error.message : 'Unknown error',
            timestamp: new Date().toISOString()
          })}\n\n`);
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

    // Documentation endpoint
    this.app.get('/docs', (req, res) => {
      res.json({
        name: 'OpenAPI Explorer MCP Server',
        version: '1.2.0',
        description: 'HTTP transport for OpenAPI specification analysis and exploration',
        endpoints: {
          'GET /health': 'Server health check',
          'POST /mcp': 'MCP Streamable HTTP transport (initialize + JSON-RPC)',
          'GET /mcp': 'MCP Streamable HTTP server->client SSE stream (requires session id)',
          'DELETE /mcp': 'Terminate an MCP Streamable HTTP session',
          'POST /mcp/tools/list': 'List available MCP tools (legacy REST)',
          'POST /mcp/tools/call': 'Execute an MCP tool (legacy REST)',
          'GET /mcp/stream': 'Server-sent events stream for spec updates',
          'POST /mcp/execute': 'Execute tool with optional streaming',
          'POST /api/sync': 'Synchronize an OpenAPI specification',
          'POST /api/proxy': 'Proxy an API request for testing',
          'GET /api/info': 'Get loaded API information',
          'GET /api/endpoints': 'Search endpoints directly',
          'GET /docs': 'This documentation'
        },
        tools: toolDefinitions.map(tool => tool.name)
      });
    });
  }

  private async handleCallTool(name: string, args: any) {
    try {
      return await this.handlers.callTool(name, args);
    } catch (error) {
      if (error instanceof McpError) {
        throw error;
      }
      if (error instanceof Error && error.message.startsWith('Unknown tool:')) {
        throw new McpError(ErrorCode.MethodNotFound, error.message);
      }
      throw new McpError(
        ErrorCode.InternalError,
        `Error executing tool ${name}: ${error instanceof Error ? error.message : 'Unknown error'}`
      );
    }
  }

  private handleError(res: express.Response, error: any) {
    if (error instanceof McpError) {
      res.status(400).json({
        error: {
          code: error.code,
          message: error.message
        }
      });
    } else {
      res.status(500).json({
        error: {
          code: 'INTERNAL_ERROR',
          message: error instanceof Error ? error.message : 'Unknown error occurred'
        }
      });
    }
  }

  private broadcastSpecUpdate(source: 'sync' | 'tool', name?: string) {
    if (!this.handlers.currentSpec) return;

    const payload = JSON.stringify({
      type: 'spec_updated',
      source,
      name: name || this.handlers.currentSpec.info?.title || 'OpenAPI Spec',
      spec: this.handlers.currentSpec,
      endpoints: this.handlers.currentEndpoints
    });

    this.sseClients.forEach((client) => {
      client.write(`data: ${payload}\n\n`);
    });
  }

  public start(): HttpServer {
    const server = this.app.listen(this.port, () => {
      const addr = server.address();
      const boundPort = addr && typeof addr === 'object' ? addr.port : this.port;
      console.log(`OpenAPI Explorer HTTP server listening on port ${boundPort}`);
    });

    server.on('error', (error) => {
      console.error('HTTP server error:', error);
      process.exit(1);
    });

    this.httpServer = server;
    return server;
  }

  // Gracefully shut down the HTTP listener and any open MCP transports.
  // Primarily used by tests to release the ephemeral port.
  public async stop(): Promise<void> {
    for (const transport of Object.values(this.transports)) {
      try {
        await transport.close();
      } catch {
        // ignore individual transport close errors during shutdown
      }
    }
    this.transports = {};

    if (this.httpServer) {
      const server = this.httpServer;
      await new Promise<void>((resolve) => server.close(() => resolve()));
      this.httpServer = null;
    }
  }

  // Expose the bound port (useful when constructed with port 0 in tests).
  public getPort(): number {
    const addr = this.httpServer?.address();
    return addr && typeof addr === 'object' ? addr.port : this.port;
  }
}
