import { Prompt } from '@modelcontextprotocol/sdk/types.js';
import { SpecStore } from '../core/spec-store.js';
import { analyzeAuthPatterns } from '../analysis/auth.js';
import { validateApiSpec, ValidationFocus } from '../analysis/validator.js';
import { diffSpecs } from '../analysis/diff.js';
import { CodeExampleLanguage, generateCodeExample, generateTypeScriptTypes, resolveBaseUrl } from '../analysis/codegen.js';

export const promptDefinitions: Prompt[] = [
  {
    name: 'implement-endpoint-client',
    description: 'Generate a production-ready typed client function and unit test for a specific API endpoint using the live OpenAPI contract.',
    arguments: [
      { name: 'method', description: 'HTTP method (e.g. GET, POST)', required: true },
      { name: 'path', description: 'Endpoint path (e.g. /pets/{petId})', required: true },
      { name: 'language', description: 'Target language (typescript, python, go, javascript)', required: false },
    ],
  },
  {
    name: 'api-security-audit',
    description: 'Perform a thorough API security audit using the loaded spec auth schemes, endpoint security inheritance, and security lint findings.',
    arguments: [
      { name: 'specId', description: 'Optional specId (defaults to active spec)', required: false },
    ],
  },
  {
    name: 'review-breaking-changes',
    description: 'Review breaking and non-breaking changes between two loaded OpenAPI specs and draft a migration guide.',
    arguments: [
      { name: 'baseSpecId', description: 'Base specId in store', required: true },
      { name: 'targetSpecId', description: 'Target specId in store', required: true },
    ],
  },
  {
    name: 'design-review',
    description: 'Review overall OpenAPI specification quality, naming consistency, error handling, and documentation completeness.',
    arguments: [
      { name: 'focus', description: 'Focus area (all, security, performance, design, documentation, structure)', required: false },
    ],
  },
];

export function listPrompts(): Prompt[] {
  return promptDefinitions;
}

export function getPrompt(store: SpecStore, name: string, args: Record<string, string> = {}) {
  switch (name) {
    case 'implement-endpoint-client': {
      const entry = store.getActive();
      if (!entry) {
        throw new Error('No OpenAPI specification loaded. Load a spec first.');
      }
      const method = (args.method || '').toUpperCase();
      const path = args.path || '';
      const language = (args.language || 'typescript') as CodeExampleLanguage;
      const ep = entry.index.getEndpoint(method, path);
      if (!ep) {
        throw new Error(`Endpoint ${method} ${path} not found in active spec.`);
      }

      const example = generateCodeExample(ep, entry.index, language);
      const schemaTypes = (ep.referencedSchemas || [])
        .map((s) =>
          generateTypeScriptTypes(entry.index, {
            schemaName: s,
            includeRequestBodies: false,
            includeResponses: false,
            exportFormat: 'merged',
          }).code
        )
        .join('\n\n');

      return {
        description: `Implement ${language} client for ${method} ${path}`,
        messages: [
          {
            role: 'user' as const,
            content: {
              type: 'text' as const,
              text: `Implement a production-ready, well-typed ${language} client function with error handling and a unit test for this OpenAPI endpoint:

**Endpoint:** \`${method} ${resolveBaseUrl(entry.index)}${path}\`
**Summary:** ${ep.summary || 'N/A'}
**Effective Security:** ${JSON.stringify(ep.effectiveSecurity)}
**Parameters:** ${JSON.stringify(ep.parameters, null, 2)}
**Responses:** ${Object.keys(ep.responses).join(', ')}

### Relevant Types
\`\`\`typescript
${schemaTypes || '// No named component schemas referenced'}
\`\`\`

### Baseline Example
\`\`\`${language}
${example}
\`\`\``,
            },
          },
        ],
      };
    }

    case 'api-security-audit': {
      const entry = store.get(args.specId);
      if (!entry) throw new Error('No OpenAPI specification loaded.');
      const auth = analyzeAuthPatterns(entry.index);
      const secLint = validateApiSpec(entry.index, 'security');

      return {
        description: `Security audit for ${entry.metadata.title}`,
        messages: [
          {
            role: 'user' as const,
            content: {
              type: 'text' as const,
              text: `Perform a prioritized security audit for **${entry.metadata.title} v${entry.metadata.version}** based on this extracted OpenAPI security report. Identify critical risks, broken authorization assumptions, missing scopes, and exact remediation steps.

### Auth Analysis
\`\`\`json
${JSON.stringify(auth, null, 2)}
\`\`\`

### Security Linter Findings (Score ${secLint.score}/100)
\`\`\`json
${JSON.stringify(secLint.diagnostics.slice(0, 40), null, 2)}
\`\`\``,
            },
          },
        ],
      };
    }

    case 'review-breaking-changes': {
      const base = store.get(args.baseSpecId);
      const target = store.get(args.targetSpecId);
      if (!base) throw new Error(`Base spec "${args.baseSpecId}" not found.`);
      if (!target) throw new Error(`Target spec "${args.targetSpecId}" not found.`);

      const diff = diffSpecs(base.index, target.index);

      return {
        description: `Breaking change review: ${base.metadata.specId} -> ${target.metadata.specId}`,
        messages: [
          {
            role: 'user' as const,
            content: {
              type: 'text' as const,
              text: `Review the following OpenAPI diff between **${base.metadata.title} (${base.metadata.version})** and **${target.metadata.title} (${target.metadata.version})**. Summarize the breaking changes, verify the recommended version bump (\`${diff.recommendedBump}\`), and produce a concise consumer migration guide.

\`\`\`json
${JSON.stringify(diff, null, 2)}
\`\`\``,
            },
          },
        ],
      };
    }

    case 'design-review': {
      const entry = store.getActive();
      if (!entry) throw new Error('No OpenAPI specification loaded.');
      const focus = (args.focus || 'all') as ValidationFocus;
      const report = validateApiSpec(entry.index, focus);

      return {
        description: `API design review for ${entry.metadata.title}`,
        messages: [
          {
            role: 'user' as const,
            content: {
              type: 'text' as const,
              text: `Conduct an API design review for **${entry.metadata.title} v${entry.metadata.version}** (focus: \`${focus}\`, quality score: **${report.score}/100**). Group recommendations by impact and provide concrete OpenAPI YAML patches for the top issues.

### Summary
\`\`\`json
${JSON.stringify(report.summary, null, 2)}
\`\`\`

### Diagnostics (top 40)
\`\`\`json
${JSON.stringify(report.diagnostics.slice(0, 40), null, 2)}
\`\`\``,
            },
          },
        ],
      };
    }

    default:
      throw new Error(`Unknown prompt: ${name}`);
  }
}
