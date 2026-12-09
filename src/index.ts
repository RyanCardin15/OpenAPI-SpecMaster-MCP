#!/usr/bin/env node
import { PACKAGE_NAME, PACKAGE_VERSION } from './utils/version.js';

export interface ParsedCliArgs {
  mode: 'stdio' | 'http';
  port: number;
  host: string;
  spec?: string;
  watch: boolean;
  rootDir?: string;
  allowOrigins: string[];
  allowPrivateNetwork: boolean;
  showHelp: boolean;
  showVersion: boolean;
}

export function parseCliArgs(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env
): ParsedCliArgs {
  let mode: 'stdio' | 'http' = 'stdio';
  let positionalPort: string | undefined;
  let flagPort: string | undefined;
  let host = env.HOST || 'localhost';
  let spec: string | undefined = env.OPENAPI_SPEC;
  let watch = false;
  let rootDir: string | undefined = env.SPEC_ROOT_DIR;
  let allowPrivateNetwork = env.ALLOW_PRIVATE_NETWORK === 'true' || env.ALLOW_PRIVATE_NETWORK === '1';
  let showHelp = false;
  let showVersion = false;

  const allowOrigins: string[] = env.CORS_ORIGINS
    ? env.CORS_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean)
    : [];

  let idx = 0;
  if (argv[0] === 'http' || argv[0] === 'stdio') {
    mode = argv[0];
    idx = 1;
    if (mode === 'http' && argv[1] && /^\d+$/.test(argv[1])) {
      positionalPort = argv[1];
      idx = 2;
    }
  }

  for (let i = idx; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      showHelp = true;
    } else if (arg === '-v' || arg === '--version') {
      showVersion = true;
    } else if (arg === '--http') {
      mode = 'http';
    } else if (arg === '--stdio') {
      mode = 'stdio';
    } else if (arg === '--watch' || arg === '-w') {
      watch = true;
    } else if (arg === '--allow-private-network') {
      allowPrivateNetwork = true;
    } else if (arg === '--port' || arg === '-p') {
      flagPort = argv[++i];
    } else if (arg.startsWith('--port=')) {
      flagPort = arg.slice('--port='.length);
    } else if (arg === '--host') {
      host = argv[++i] || host;
    } else if (arg.startsWith('--host=')) {
      host = arg.slice('--host='.length) || host;
    } else if (arg === '--spec' || arg === '-s') {
      spec = argv[++i];
    } else if (arg.startsWith('--spec=')) {
      spec = arg.slice('--spec='.length);
    } else if (arg === '--root') {
      rootDir = argv[++i];
    } else if (arg.startsWith('--root=')) {
      rootDir = arg.slice('--root='.length);
    } else if (arg === '--allow-origin' || arg === '--cors-origin') {
      const val = argv[++i];
      if (val) {
        for (const origin of val.split(',').map((s) => s.trim()).filter(Boolean)) {
          allowOrigins.push(origin);
        }
      }
    } else if (arg.startsWith('--allow-origin=')) {
      const val = arg.slice('--allow-origin='.length);
      for (const origin of val.split(',').map((s) => s.trim()).filter(Boolean)) {
        allowOrigins.push(origin);
      }
    }
  }

  const port = resolvePort([flagPort, positionalPort, env.PORT]);

  return {
    mode,
    port,
    host,
    spec,
    watch,
    rootDir,
    allowOrigins,
    allowPrivateNetwork,
    showHelp,
    showVersion,
  };
}

function resolvePort(candidates: Array<string | undefined>): number {
  for (const candidate of candidates) {
    if (!candidate) continue;
    const parsed = parseInt(candidate, 10);
    if (!Number.isNaN(parsed) && parsed > 0 && parsed <= 65535) {
      return parsed;
    }
    console.error(`Invalid port "${candidate}", falling back to next option`);
  }
  return 3001;
}

function printHelp(): void {
  console.log(`${PACKAGE_NAME} v${PACKAGE_VERSION}

Usage:
  openapi-spec-master-mcp [stdio] [options]
  openapi-spec-master-mcp http [port] [options]

Modes:
  stdio (default)          Run MCP over standard input/output
  http [port]              Run Streamable HTTP MCP (/mcp) + Live Sync v2 REST/SSE server

Options:
  -p, --port <port>        HTTP port (default: 3001, or PORT env var)
  --host <host>            HTTP bind host (default: localhost -> 127.0.0.1 + ::1; never 0.0.0.0 unless explicit)
  -s, --spec <path|url>    Preload an OpenAPI 2.0/3.0/3.1 spec on startup
  -w, --watch              Watch local --spec file for hot-reload changes
  --root <dir>             Restrict file loading to a specific directory
  --allow-origin <origin>  Add allowed CORS origin (repeatable or comma-separated)
  --allow-private-network  Allow proxying / fetching RFC1918 private LAN targets
  -v, --version            Show version
  -h, --help               Show this help
`);
}

async function preloadSpec(
  store: import('./core/spec-store.js').SpecStore,
  specSource: string,
  watch: boolean
): Promise<void> {
  if (/^https?:\/\//i.test(specSource)) {
    const res = await store.loadFromUrl(specSource, { source: 'cli' });
    console.error(
      `Preloaded spec "${res.entry.metadata.title}" (${res.entry.metadata.endpointsCount} endpoints) from URL`
    );
  } else {
    const res = store.loadFromFile(specSource, { source: 'cli', watch });
    console.error(
      `Preloaded spec "${res.entry.metadata.title}" (${res.entry.metadata.endpointsCount} endpoints) from ${res.entry.metadata.sourcePath}${watch ? ' (watching)' : ''}`
    );
  }
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));

  if (args.showVersion) {
    console.log(PACKAGE_VERSION);
    return;
  }

  if (args.showHelp) {
    printHelp();
    return;
  }

  if (args.mode === 'http') {
    const { OpenAPIExplorerHTTPServer } = await import('./mcp/http-server.js');
    const server = new OpenAPIExplorerHTTPServer({
      port: args.port,
      host: args.host,
      rootDir: args.rootDir,
      allowOrigins: args.allowOrigins,
      allowPrivateNetwork: args.allowPrivateNetwork,
    });

    if (args.spec) {
      await preloadSpec(server.handlers.store, args.spec, args.watch);
    }

    const boundPort = await server.listen();
    console.error(
      `OpenAPI Spec Master MCP HTTP server v${PACKAGE_VERSION} listening on http://${args.host}:${boundPort} (MCP: /mcp, Health: /health)`
    );

    const shutdown = async () => {
      await server.stop();
      process.exit(0);
    };
    process.on('SIGINT', () => void shutdown());
    process.on('SIGTERM', () => void shutdown());
  } else {
    const { OpenAPIExplorerMCPServer } = await import('./mcp/server.js');
    const server = new OpenAPIExplorerMCPServer({
      rootDir: args.rootDir,
      allowPrivateNetwork: args.allowPrivateNetwork,
    });

    if (args.spec) {
      await preloadSpec(server.handlers.store, args.spec, args.watch);
    }

    await server.run();

    const shutdown = async () => {
      await server.close();
      process.exit(0);
    };
    process.on('SIGINT', () => void shutdown());
    process.on('SIGTERM', () => void shutdown());
  }
}

// Only execute CLI when invoked directly (not when imported by tests)
const isDirectRun =
  process.argv[1] &&
  (process.argv[1].endsWith('index.js') ||
    process.argv[1].endsWith('index.ts') ||
    process.argv[1].endsWith('openapi-spec-master-mcp'));

if (isDirectRun) {
  main().catch((error) => {
    console.error('Fatal error starting server:', error);
    process.exit(1);
  });
}
