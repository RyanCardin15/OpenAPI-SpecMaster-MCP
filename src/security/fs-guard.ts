import { readFileSync, realpathSync, statSync } from 'node:fs';
import { resolve, sep } from 'node:path';

export type FileGuardErrorCode =
  | 'FS_INVALID_PATH'
  | 'FS_NOT_FOUND'
  | 'FS_PATH_TRAVERSAL'
  | 'FS_NOT_A_FILE'
  | 'FS_TOO_LARGE';

export class FileGuardError extends Error {
  public readonly code: FileGuardErrorCode;

  constructor(code: FileGuardErrorCode, message: string) {
    super(message);
    this.name = 'FileGuardError';
    this.code = code;
  }
}

export interface FileGuardOptions {
  /** Optional directory jail; when set, loaded files must resolve inside this directory. */
  rootDir?: string;
  /** Maximum file size in bytes (default: 25MB). */
  maxBytes?: number;
}

const DEFAULT_MAX_FILE_BYTES = 25 * 1024 * 1024;

export function resolveSafeFilePath(inputPath: string, options: FileGuardOptions = {}): string {
  if (!inputPath || typeof inputPath !== 'string' || inputPath.includes('\0')) {
    throw new FileGuardError('FS_INVALID_PATH', 'Invalid file path provided.');
  }

  const candidate = options.rootDir ? resolve(options.rootDir, inputPath) : resolve(inputPath);

  let realTarget: string;
  try {
    realTarget = realpathSync(candidate);
  } catch {
    throw new FileGuardError('FS_NOT_FOUND', `File not found: ${inputPath}`);
  }

  if (options.rootDir) {
    let realRoot: string;
    try {
      realRoot = realpathSync(resolve(options.rootDir));
    } catch {
      throw new FileGuardError('FS_INVALID_PATH', `Configured root directory does not exist: ${options.rootDir}`);
    }

    const insideRoot = realTarget === realRoot || realTarget.startsWith(realRoot + sep);
    if (!insideRoot) {
      throw new FileGuardError(
        'FS_PATH_TRAVERSAL',
        `Access denied: "${inputPath}" resolves outside allowed root directory.`
      );
    }
  }

  const stat = statSync(realTarget);
  if (!stat.isFile()) {
    throw new FileGuardError('FS_NOT_A_FILE', `Path is not a regular file: ${inputPath}`);
  }

  const maxBytes = options.maxBytes ?? DEFAULT_MAX_FILE_BYTES;
  if (stat.size > maxBytes) {
    throw new FileGuardError(
      'FS_TOO_LARGE',
      `File exceeds maximum size limit (${stat.size} bytes > ${maxBytes} bytes).`
    );
  }

  return realTarget;
}

export function readSafeFile(inputPath: string, options: FileGuardOptions = {}): {
  resolvedPath: string;
  content: string;
} {
  const resolvedPath = resolveSafeFilePath(inputPath, options);
  const content = readFileSync(resolvedPath, 'utf-8');
  return { resolvedPath, content };
}
