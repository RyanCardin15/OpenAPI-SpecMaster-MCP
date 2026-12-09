import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, afterEach } from 'vitest';
import { parseOpenAPIText } from '../src/core/parser.js';
import { SpecIndex } from '../src/core/spec-index.js';
import { SpecStore } from '../src/core/spec-store.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const specJson = readFileSync(join(__dirname, 'fixtures', 'openapi.json'), 'utf-8');

describe('SpecIndex', () => {
  it('supports O(1) lookups by method+path and operationId', () => {
    const index = new SpecIndex(parseOpenAPIText(specJson));
    expect(index.getEndpoint('get', '/pets/{petId}')?.operationId).toBe('getPetById');
    expect(index.getEndpointByOperationId('createOrder')?.path).toBe('/orders');
    expect(index.getEndpointByOperationId('CREATEORDER')?.path).toBe('/orders');
  });

  it('ranks search results by relevance across operationId, path, summary, params, and schemas', () => {
    const index = new SpecIndex(parseOpenAPIText(specJson));
    const byOp = index.searchEndpoints({ query: 'createOrder' });
    expect(byOp.total).toBeGreaterThan(0);
    expect(byOp.items[0].endpoint.operationId).toBe('createOrder');

    // Search by parameter name
    const byParam = index.searchEndpoints({ query: 'petId' });
    expect(byParam.items.some((h) => h.endpoint.path === '/pets/{petId}')).toBe(true);

    // Pagination
    const page1 = index.searchEndpoints({ limit: 2, offset: 0 });
    const page2 = index.searchEndpoints({ limit: 2, offset: 2 });
    expect(page1.items).toHaveLength(2);
    expect(page1.hasMore).toBe(true);
    expect(page2.items).toHaveLength(2);
    expect(page1.items[0].endpoint.id).not.toBe(page2.items[0].endpoint.id);
  });

  it('computes accurate transitive reachability for unused schemas even when orphans reference each other', () => {
    const spec = parseOpenAPIText(
      JSON.stringify({
        openapi: '3.0.3',
        info: { title: 'Orphan Graph', version: '1.0.0' },
        paths: {
          '/items': {
            get: {
              responses: {
                '200': {
                  description: 'ok',
                  content: { 'application/json': { schema: { $ref: '#/components/schemas/UsedA' } } },
                },
              },
            },
          },
        },
        components: {
          schemas: {
            UsedA: { type: 'object', properties: { b: { $ref: '#/components/schemas/UsedB' } } },
            UsedB: { type: 'object', properties: { name: { type: 'string' } } },
            Orphan1: { type: 'object', properties: { o2: { $ref: '#/components/schemas/Orphan2' } } },
            Orphan2: { type: 'object', properties: { o1: { $ref: '#/components/schemas/Orphan1' } } },
          },
        },
      })
    );

    const index = new SpecIndex(spec);
    const unused = index.getUnusedSchemas(true);
    expect(unused.usedSchemas).toEqual(['UsedA', 'UsedB']);
    expect(unused.unusedSchemas).toEqual(['Orphan1', 'Orphan2']);

    // Direct-only mode excludes transitive UsedB
    const directOnly = index.getUnusedSchemas(false);
    expect(directOnly.usedSchemas).toEqual(['UsedA']);
    expect(directOnly.unusedSchemas).toContain('UsedB');
  });

  it('detects schema dependency cycles and maps schemas to endpoints', () => {
    const spec = parseOpenAPIText(
      JSON.stringify({
        openapi: '3.0.3',
        info: { title: 'Cycle Graph', version: '1.0.0' },
        paths: {
          '/tree': {
            get: {
              responses: {
                '200': {
                  description: 'ok',
                  content: { 'application/json': { schema: { $ref: '#/components/schemas/A' } } },
                },
              },
            },
          },
        },
        components: {
          schemas: {
            A: { type: 'object', properties: { b: { $ref: '#/components/schemas/B' } } },
            B: { type: 'object', properties: { a: { $ref: '#/components/schemas/A' } } },
          },
        },
      })
    );
    const index = new SpecIndex(spec);
    const deps = index.getSchemaDependencies('A', 5);
    expect(deps.dependencies).toContain('B');
    expect(deps.cycles.length).toBeGreaterThan(0);
    expect(index.schemaUsedByEndpoints.get('B')).toContain('GET /tree');
  });
});

describe('SpecStore (multi-spec, dedup, file watching)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('deduplicates identical spec loads by specHash and tracks revisions', () => {
    const store = new SpecStore();
    const first = store.loadFromText(specJson, { specId: 'main', source: 'vscode' });
    expect(first.status).toBe('synced');
    expect(first.entry.metadata.revision).toBe(1);

    const second = store.loadFromText(specJson, { specId: 'main', source: 'vscode' });
    expect(second.status).toBe('unchanged');
    expect(store.getRevision()).toBe(1);

    const modified = JSON.stringify({ ...JSON.parse(specJson), info: { title: 'Updated', version: '2.2.0' } });
    const third = store.loadFromText(modified, { specId: 'main', source: 'vscode' });
    expect(third.status).toBe('synced');
    expect(third.entry.metadata.revision).toBe(2);
    store.dispose();
  });

  it('manages multiple specs (load, list, switch, remove, LRU eviction)', () => {
    const store = new SpecStore({ maxSpecs: 2 });
    store.loadFromText(specJson, { specId: 'v1' });
    store.loadFromText(
      JSON.stringify({ openapi: '3.0.0', info: { title: 'V2', version: '2.0.0' }, paths: {} }),
      { specId: 'v2' }
    );
    expect(store.list()).toHaveLength(2);
    expect(store.getActiveSpecId()).toBe('v2');

    store.switchActive('v1');
    expect(store.getActiveSpecId()).toBe('v1');

    // Loading a 3rd evicts non-active v2
    store.loadFromText(
      JSON.stringify({ openapi: '3.0.0', info: { title: 'V3', version: '3.0.0' }, paths: {} }),
      { specId: 'v3' }
    );
    expect(store.list()).toHaveLength(2);
    expect(store.get('v2')).toBeNull();

    expect(store.remove('v3')).toBe(true);
    expect(store.getActiveSpecId()).toBe('v1');
    store.dispose();
  });

  it('hot-reloads a watched local file when edited on disk', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spec-master-watch-'));
    tempDirs.push(dir);
    const specPath = join(dir, 'api.json');
    writeFileSync(specPath, specJson, 'utf-8');

    const store = new SpecStore({ rootDir: dir });
    store.loadFromFile(specPath, { specId: 'watched', watch: true });
    expect(store.getActive()?.metadata.title).toBe('Pet Store Master API');

    const updatedPromise = new Promise<string>((resolve) => {
      store.once('spec_changed', ({ entry }) => resolve(entry.metadata.title));
    });

    // Give macOS FSEvents a short tick to arm the directory watcher before writing
    await new Promise((r) => setTimeout(r, 80));
    const edited = JSON.stringify({ ...JSON.parse(specJson), info: { title: 'Hot Reloaded API', version: '3.0.0' } });
    writeFileSync(specPath, edited, 'utf-8');

    const newTitle = await Promise.race([
      updatedPromise,
      new Promise<string>((_, reject) => setTimeout(() => reject(new Error('watch timeout')), 3000)),
    ]);

    expect(newTitle).toBe('Hot Reloaded API');
    store.dispose();
  });
});
