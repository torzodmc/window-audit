import { stat } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Accept the fixture convention (`<dir>/journal.jsonl`) alongside the writer's
 * directory convention (`<dir>/journal-1.jsonl` + manifest).
 */
export async function resolveJournalInput(path: string): Promise<string> {
  let isDirectory = false;
  try {
    isDirectory = (await stat(path)).isDirectory();
  } catch {
    return path;
  }
  if (!isDirectory) return path;
  for (const name of ['journal.jsonl', 'journal.jsonl.gz']) {
    try {
      if ((await stat(join(path, name))).isFile()) return join(path, name);
    } catch {
      // try next candidate
    }
  }
  return path;
}
