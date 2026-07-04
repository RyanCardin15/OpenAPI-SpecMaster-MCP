#!/usr/bin/env node

const argument = process.argv[2];

function resolvePort(): number {
  const candidates = [process.argv[3], process.env.PORT];
  for (const candidate of candidates) {
    if (candidate) {
      const port = parseInt(candidate, 10);
      if (!Number.isNaN(port) && port > 0 && port <= 65535) {
        return port;
      }
      console.error(`Invalid port "${candidate}", falling back to next option`);
    }
  }
  return 3001;
}

async function main() {
  if (argument === 'http') {
    const { OpenAPIExplorerHTTPServer } = await import('./mcp/http-server.js');
    const server = new OpenAPIExplorerHTTPServer(resolvePort());
    server.start();
  } else {
    const { OpenAPIExplorerMCPServer } = await import('./mcp/server.js');
    const server = new OpenAPIExplorerMCPServer();
    await server.run();
  }
}

main().catch((error) => {
  console.error('Fatal error starting server:', error);
  process.exit(1);
});
