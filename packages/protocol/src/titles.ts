const MAX_DEPTH = 16;

function isNbtStringTag(value: unknown): value is { type: 'string'; value: string } {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<string, unknown>).type === 'string' &&
    typeof (value as Record<string, unknown>).value === 'string'
  );
}

function walk(node: unknown, depth: number, parts: string[]): void {
  if (node === undefined || node === null || depth > MAX_DEPTH) return;

  if (typeof node === 'string') {
    parts.push(node);
    return;
  }

  if (typeof node !== 'object') return;

  if (Array.isArray(node)) {
    for (const entry of node) walk(entry, depth + 1, parts);
    return;
  }

  const object = node as Record<string, unknown>;

  // Plain JSON components and decoded chat-component compounds.
  if (typeof object.text === 'string') {
    parts.push(object.text);
  } else if (isNbtStringTag(object.text)) {
    parts.push(object.text.value);
  }

  if (object.extra !== undefined) {
    walk(object.extra, depth + 1, parts);
  }

  // NBT tags wrap their payload in `value`; descend only through container
  // tags so scalar tags are not mistaken for text.
  if ((object.type === 'compound' || object.type === 'list') && object.value !== undefined) {
    walk(object.value, depth + 1, parts);
  }
}

function collectText(root: unknown): string | null {
  const parts: string[] = [];
  try {
    walk(root, 0, parts);
  } catch {
    return null;
  }
  return parts.length > 0 ? parts.join('') : null;
}

/**
 * Best-effort text extraction from a window title.
 *
 * - JSON titles (pre-1.20.3) are parsed and `text`/`extra[]` text is
 *   concatenated; styling is ignored.
 * - NBT titles (1.20.3+) are traversed for `text`/`extra` string values with a
 *   depth limit of 16.
 *
 * Never throws; malformed or non-text input returns null.
 */
export function extractTitleText(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;

  if (typeof raw === 'string') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
    if (typeof parsed === 'string') return parsed;
    return collectText(parsed);
  }

  if (typeof raw === 'object') return collectText(raw);
  return null;
}
