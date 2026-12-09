import { parseDiffFromFile, type FileContents, type FileDiffMetadata } from "@pierre/diffs";

export const DIFF_THEMES = { dark: "pierre-dark", light: "pierre-light" } as const;

export const DIFF_HIGHLIGHTER_OPTIONS = {
  theme: DIFF_THEMES,
  maxLineDiffLength: 10000,
  tokenizeMaxLineLength: 10000,
} as const;

export function createDiffWorker(): Worker {
  return new Worker(
    new URL("@pierre/diffs/worker/worker.js", import.meta.url),
    { type: "module" },
  );
}

/**
 * Fast 64-bit (two 32-bit FNV-1a lanes) content fingerprint for stable
 * client-side diff & syntax-highlight cache keys.
 */
function hashContent(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${text.length}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
}

export function buildCachedFileContents(
  name: string,
  contents: string,
): FileContents {
  return {
    name,
    contents,
    cacheKey: `${name}\0${hashContent(contents)}`,
  };
}

const MAX_PARSED_DIFF_CACHE = 100;
const parsedDiffCache = new Map<string, FileDiffMetadata>();

export function getOrParseFileDiff(
  oldFile: FileContents | null,
  newFile: FileContents | null,
): FileDiffMetadata | null {
  if (oldFile === null && newFile === null) return null;
  const key = `${oldFile?.cacheKey ?? "NULL"}\x01${newFile?.cacheKey ?? "NULL"}`;
  const existing = parsedDiffCache.get(key);
  if (existing) {
    // Refresh LRU order
    parsedDiffCache.delete(key);
    parsedDiffCache.set(key, existing);
    return existing;
  }

  const parsed = parseDiffFromFile(oldFile, newFile);
  if (!parsed.cacheKey) {
    parsed.cacheKey = `rovancs:${key}`;
  }
  parsedDiffCache.set(key, parsed);
  if (parsedDiffCache.size > MAX_PARSED_DIFF_CACHE) {
    const oldestKey = parsedDiffCache.keys().next().value;
    if (oldestKey !== undefined) parsedDiffCache.delete(oldestKey);
  }
  return parsed;
}
