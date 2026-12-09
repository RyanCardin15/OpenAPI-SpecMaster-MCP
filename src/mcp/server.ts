import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  CompleteRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { PACKAGE_VERSION } from '../utils/version.js';
import { OpenAPIToolHandlers, ToolHandlerOptions, toolDefinitions } from './tool-handlers.js';
import {
  completeResourceArgument,
  listResourceTemplates,
  listResources,
  readResource,
} from './resources.js';
import { getPrompt, listPrompts } from './prompts.js';

/**
 * Wire all MCP v2 capabilities (20 tools, resources + templates, prompts, completions)
 * onto a low-level MCP `Server` instance backed by a shared `OpenAPIToolHandlers`.
 */
export function attachMcpHandlers(server: Server, handlers: OpenAPIToolHandlers): void {
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: toolDefinitions,
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    try {
      return await handlers.callTool(name, args);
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

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: listResources(handlers.store),
  }));

  server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({
    resourceTemplates: listResourceTemplates(),
  }));

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    return readResource(handlers.store, request.params.uri);
  });

  server.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: listPrompts(),
  }));

  server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    return getPrompt(handlers.store, request.params.name, request.params.arguments);
  });

  server.setRequestHandler(CompleteRequestSchema, async (request) => {
    const { argument } = request.params;
    const values = completeResourceArgument(handlers.store, argument.name, argument.value || '');
    return {
      completion: {
        values,
        total: values.length,
        hasMore: false,
      },
    };
  });
}

export function createConfiguredMcpServer(handlers: OpenAPIToolHandlers): Server {
  const server = new Server(
    {
      name: 'spec-master',
      version: PACKAGE_VERSION,
    },
    {
      capabilities: {
        tools: {},
        resources: { listChanged: true },
        prompts: {},
        completions: {},
      },
    }
  );
  attachMcpHandlers(server, handlers);
  return server;
}

export class OpenAPIExplorerMCPServer {
  public readonly server: Server;
  public readonly handlers: OpenAPIToolHandlers;

  constructor(options: ToolHandlerOptions = {}) {
    this.handlers = new OpenAPIToolHandlers(options);
    this.server = createConfiguredMcpServer(this.handlers);

    // Notify connected stdio client when watched/loaded spec changes
    this.handlers.store.on('spec_changed', () => {
      this.server.sendResourceListChanged().catch(() => {
        // Ignore if client hasn't completed initialization or doesn't support notifications
      });
    });
  }

  public async run(): Promise<void> {
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
    // NOTE: log to stderr only — stdout carries the stdio JSON-RPC protocol
    console.error(`OpenAPI Spec Master MCP server v${PACKAGE_VERSION} running on stdio`);
  }

  public async close(): Promise<void> {
    this.handlers.store.dispose();
    await this.server.close();
  }
}
