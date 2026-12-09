import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { FSWatcher, watch } from 'node:fs';
import { basename, dirname } from 'node:path';
import { OpenAPISpec, SpecMetadata, SyncSource } from '../types/openapi.js';
import { FileGuardOptions } from '../security/fs-guard.js';
import { SSRFPolicy } from '../security/ssrf.js';
import { parseOpenAPIFromFile, parseOpenAPIFromUrl, parseOpenAPIText } from './parser.js';
import { SpecIndex } from './spec-index.js';

export interface LoadedSpecEntry {
  index: SpecIndex;
  metadata: SpecMetadata;
  rawText?: string;
}

export interface LoadSpecOptions {
  specId?: string;
  name?: string;
  source?: SyncSource;
  sourcePath?: string;
  clientId?: string;
  activate?: boolean;
  watch?: boolean;
}

export interface LoadSpecResult {
  entry: LoadedSpecEntry;
  status: 'synced' | 'unchanged';
}

export interface SpecStoreOptions {
  maxSpecs?: number;
  rootDir?: string;
  allowPrivateNetwork?: boolean;
}

export interface SpecChangedEvent {
  entry: LoadedSpecEntry;
  status: 'synced' | 'unchanged';
}

export class SpecStore extends EventEmitter {
  private readonly specs = new Map<string, LoadedSpecEntry>();
  private readonly watchers = new Map<string, { watcher: FSWatcher; timer?: ReturnType<typeof setTimeout> }>();
  private activeSpecId: string | null = null;
  private revision = 0;
  private readonly maxSpecs: number;
  public readonly rootDir?: string;
  public readonly allowPrivateNetwork: boolean;

  constructor(options: SpecStoreOptions = {}) {
    super();
    this.maxSpecs = Math.max(2, options.maxSpecs ?? 20);
    this.rootDir = options.rootDir;
    this.allowPrivateNetwork = Boolean(options.allowPrivateNetwork);
  }

  public getRevision(): number {
    return this.revision;
  }

  public getActiveSpecId(): string | null {
    return this.activeSpecId;
  }

  public getActive(): LoadedSpecEntry | null {
    if (!this.activeSpecId) return null;
    return this.specs.get(this.activeSpecId) ?? null;
  }

  public get(specId?: string): LoadedSpecEntry | null {
    if (!specId) return this.getActive();
    return this.specs.get(specId) ?? null;
  }

  public list(): Array<SpecMetadata & { active: boolean }> {
    return Array.from(this.specs.values()).map((entry) => ({
      ...entry.metadata,
      active: entry.metadata.specId === this.activeSpecId,
    }));
  }

  public switchActive(specId: string): LoadedSpecEntry {
    const entry = this.specs.get(specId);
    if (!entry) {
      throw new Error(`Spec "${specId}" is not loaded. Available specs: ${Array.from(this.specs.keys()).join(', ') || 'none'}`);
    }
    this.activeSpecId = specId;
    this.revision++;
    entry.metadata = { ...entry.metadata, revision: this.revision };
    this.emit('spec_changed', { entry, status: 'synced' } satisfies SpecChangedEvent);
    return entry;
  }

  public remove(specId: string): boolean {
    this.stopWatch(specId);
    const deleted = this.specs.delete(specId);
    if (deleted && this.activeSpecId === specId) {
      const next = this.specs.keys().next().value ?? null;
      this.activeSpecId = next;
    }
    return deleted;
  }

  public loadFromText(content: string, options: LoadSpecOptions = {}): LoadSpecResult {
    const start = performance.now();
    const spec = parseOpenAPIText(content);
    const parseTimeMs = Math.round((performance.now() - start) * 100) / 100;
    return this.commitSpec(spec, content, parseTimeMs, options);
  }

  public async loadFromUrl(
    url: string,
    options: LoadSpecOptions = {},
    ssrfOverride?: SSRFPolicy
  ): Promise<LoadSpecResult> {
    const start = performance.now();
    const policy: SSRFPolicy = {
      allowLoopback: this.allowPrivateNetwork,
      allowPrivateNetwork: this.allowPrivateNetwork,
      ...ssrfOverride,
    };
    const { spec, rawText, finalUrl } = await parseOpenAPIFromUrl(url, policy);
    const parseTimeMs = Math.round((performance.now() - start) * 100) / 100;
    return this.commitSpec(spec, rawText, parseTimeMs, {
      ...options,
      sourcePath: options.sourcePath ?? finalUrl,
    });
  }

  public loadFromFile(
    filePath: string,
    options: LoadSpecOptions = {},
    fsOverride?: FileGuardOptions
  ): LoadSpecResult {
    const start = performance.now();
    const guardOpts: FileGuardOptions = {
      rootDir: this.rootDir,
      ...fsOverride,
    };
    const { spec, rawText, resolvedPath } = parseOpenAPIFromFile(filePath, guardOpts);
    const parseTimeMs = Math.round((performance.now() - start) * 100) / 100;

    const result = this.commitSpec(spec, rawText, parseTimeMs, {
      ...options,
      name: options.name || spec.info.title || basename(resolvedPath),
      sourcePath: resolvedPath,
    });

    if (options.watch) {
      this.watchFile(result.entry.metadata.specId, resolvedPath);
    }

    return result;
  }

  private commitSpec(
    spec: OpenAPISpec,
    rawText: string,
    parseTimeMs: number,
    options: LoadSpecOptions
  ): LoadSpecResult {
    const specId = (options.specId || 'default').trim() || 'default';
    const specHash = createHash('sha256').update(rawText).digest('hex').slice(0, 16);
    const existing = this.specs.get(specId);
    const activate = options.activate !== false;

    // Deduplicate identical spec payloads so rapid saves do not spam SSE or rebuild indexes
    if (existing && existing.metadata.specHash === specHash) {
      if (activate && this.activeSpecId !== specId) {
        this.activeSpecId = specId;
      }
      return { entry: existing, status: 'unchanged' };
    }

    const indexStart = performance.now();
    const index = new SpecIndex(spec);
    const totalMs = Math.round((parseTimeMs + (performance.now() - indexStart)) * 100) / 100;

    this.revision++;

    const metadata: SpecMetadata = {
      specId,
      name: options.name || spec.info.title || specId,
      title: spec.info.title || 'Untitled API',
      version: spec.info.version || '1.0.0',
      openapiVersion: spec.openapi,
      specHash,
      revision: this.revision,
      source: options.source || 'mcp',
      sourcePath: options.sourcePath,
      clientId: options.clientId,
      loadedAt: new Date().toISOString(),
      endpointsCount: index.endpoints.length,
      schemasCount: index.schemaNames.length,
      parseTimeMs: totalMs,
    };

    const entry: LoadedSpecEntry = { index, metadata, rawText };

    // LRU eviction if store reaches capacity (never evict activeSpecId)
    if (!this.specs.has(specId) && this.specs.size >= this.maxSpecs) {
      for (const candidateId of this.specs.keys()) {
        if (candidateId !== this.activeSpecId) {
          this.remove(candidateId);
          break;
        }
      }
    }

    // Re-insert to maintain recency order
    this.specs.delete(specId);
    this.specs.set(specId, entry);

    if (activate || !this.activeSpecId) {
      this.activeSpecId = specId;
    }

    this.emit('spec_changed', { entry, status: 'synced' } satisfies SpecChangedEvent);
    return { entry, status: 'synced' };
  }

  public watchFile(specId: string, resolvedPath: string, debounceMs = 150): void {
    this.stopWatch(specId);
    try {
      const targetDir = dirname(resolvedPath);
      const targetName = basename(resolvedPath);
      // Watching the parent directory survives atomic editor saves (write temp + rename)
      // and is reliable across macOS FSEvents, Linux inotify, and Windows.
      const watcher = watch(targetDir, { persistent: false }, (_eventType, filename) => {
        if (filename && filename.toString() !== targetName) return;
        const record = this.watchers.get(specId);
        if (!record) return;
        if (record.timer) clearTimeout(record.timer);
        record.timer = setTimeout(() => {
          try {
            this.loadFromFile(resolvedPath, {
              specId,
              source: 'watch',
              activate: this.activeSpecId === specId,
              watch: false, // already watching
            });
          } catch (err) {
            // Transient syntax error while editing — keep previous valid spec intact
            this.emit('watch_error', { specId, path: resolvedPath, error: err });
          }
        }, debounceMs);
      });

      watcher.on('error', (error) => {
        this.emit('watch_error', { specId, path: resolvedPath, error });
      });

      this.watchers.set(specId, { watcher });
    } catch (error) {
      this.emit('watch_error', { specId, path: resolvedPath, error });
    }
  }

  public stopWatch(specId: string): void {
    const record = this.watchers.get(specId);
    if (!record) return;
    if (record.timer) clearTimeout(record.timer);
    try {
      record.watcher.close();
    } catch {
      // ignore close errors
    }
    this.watchers.delete(specId);
  }

  public dispose(): void {
    for (const specId of Array.from(this.watchers.keys())) {
      this.stopWatch(specId);
    }
  }
}
