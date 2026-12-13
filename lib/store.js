/**
 * Lightweight JSON store for persisting Dot task -> thread metadata
 * (enables seamless email In-Reply-To / References and Slack thread continuation).
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const MAX_STORED_THREADS = 50;

export async function loadThreadStore(storePath) {
  try {
    const raw = await readFile(storePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.entries)) {
      return parsed;
    }
  } catch {
    // Missing or unreadable store starts empty.
  }
  return { version: 1, entries: [] };
}

export async function saveThreadEntry(storePath, entry) {
  if (!storePath || !entry?.taskId) return;
  const store = await loadThreadStore(storePath);
  const filtered = store.entries.filter(e => e && e.taskId !== entry.taskId);
  filtered.unshift({
    ...entry,
    updatedAt: new Date().toISOString(),
  });
  if (filtered.length > MAX_STORED_THREADS) {
    filtered.length = MAX_STORED_THREADS;
  }
  await mkdir(dirname(storePath), { recursive: true });
  const tmpPath = `${storePath}.tmp`;
  await writeFile(tmpPath, `${JSON.stringify({ version: 1, entries: filtered }, null, 2)}\n`, 'utf8');
  await rename(tmpPath, storePath);
}

export async function findThreadEntry(storePath, taskIdOrLatest) {
  const key = String(taskIdOrLatest ?? '').trim();
  if (!key) return null;
  const store = await loadThreadStore(storePath);
  if (key.toLowerCase() === 'latest') {
    return store.entries[0] || null;
  }
  return store.entries.find(e => e && e.taskId === key) || null;
}

/**
 * Head+tail truncation to protect the main LLM context window from giant outputs.
 */
export function truncateHeadTail(text, maxChars) {
  const str = String(text ?? '');
  const limit = Number(maxChars) || 0;
  if (limit <= 0 || str.length <= limit) {
    return { text: str, truncated: false, originalChars: str.length };
  }
  const headLen = Math.floor(limit * 0.65);
  const tailLen = Math.max(200, limit - headLen);
  const omitted = str.length - headLen - tailLen;
  const marker = `\n\n... [truncated ${omitted} chars out of ${str.length}; full output saved to file] ...\n\n`;
  return {
    text: `${str.slice(0, headLen)}${marker}${str.slice(str.length - tailLen)}`,
    truncated: true,
    originalChars: str.length,
    omittedChars: omitted,
  };
}
