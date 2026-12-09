import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

interface PackageMeta {
  name: string;
  version: string;
}

let cached: PackageMeta | null = null;

export function getPackageMeta(): PackageMeta {
  if (cached) return cached;

  try {
    const dir = dirname(fileURLToPath(import.meta.url));
    // Works from both src/utils/version.ts and dist/utils/version.js
    const pkgPath = join(dir, '..', '..', 'package.json');
    const raw = JSON.parse(readFileSync(pkgPath, 'utf-8')) as Partial<PackageMeta>;
    cached = {
      name: raw.name || '@ryancardin/openapi-spec-master-mcp',
      version: raw.version || '2.0.0',
    };
  } catch {
    cached = {
      name: '@ryancardin/openapi-spec-master-mcp',
      version: '2.0.0',
    };
  }
  return cached;
}

export const PACKAGE_NAME = getPackageMeta().name;
export const PACKAGE_VERSION = getPackageMeta().version;
export const PROTOCOL_VERSION = 2;
