const B64 = '$b64';
const BIGINT = '$n';
const OBJECT = '$obj';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isBinary(value: unknown): value is Uint8Array {
  return value instanceof Uint8Array;
}

function encodeProperties(value: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol') continue;
    out[key] = encodeValue(entry);
  }
  return out;
}

/**
 * JSON-safe representation of an arbitrary journal value.
 * Buffers become `{$b64}`, bigints become `{$n}`, and objects that would
 * otherwise be mistaken for a codec wrapper are escaped through `{$obj}`.
 */
export function encodeValue(value: unknown): unknown {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
    return undefined;
  }
  if (typeof value === 'bigint') return { [BIGINT]: value.toString(10) };
  if (isBinary(value)) {
    return {
      [B64]: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64'),
    };
  }
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) {
    return value.map((entry) => (entry === undefined ? null : encodeValue(entry)));
  }
  if (isRecord(value)) {
    const keys = Object.keys(value);
    if (keys.length === 1 && (keys[0] === B64 || keys[0] === BIGINT || keys[0] === OBJECT)) {
      return { [OBJECT]: encodeProperties(value) };
    }
    return encodeProperties(value);
  }
  if (typeof value === 'number' && !Number.isFinite(value)) return null;
  return value;
}

function decodeProperties(value: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    out[key] = decodeValue(entry);
  }
  return out;
}

function isWrapper(value: Record<string, unknown>, key: string): boolean {
  const keys = Object.keys(value);
  return keys.length === 1 && keys[0] === key;
}

/** Reverse of `encodeValue`; revives buffers and bigints. */
export function decodeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => decodeValue(entry));
  if (isRecord(value)) {
    if (isWrapper(value, B64) && typeof value[B64] === 'string') {
      return Buffer.from(value[B64], 'base64');
    }
    if (isWrapper(value, BIGINT) && typeof value[BIGINT] === 'string') {
      return BigInt(value[BIGINT]);
    }
    if (isWrapper(value, OBJECT) && isRecord(value[OBJECT])) {
      return decodeProperties(value[OBJECT]);
    }
    return decodeProperties(value);
  }
  return value;
}

function sortEncoded(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortEncoded);
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) out[key] = sortEncoded(value[key]);
    return out;
  }
  return value;
}

/** Deterministic JSON with recursively sorted keys, after codec encoding. */
export function stableStringify(value: unknown): string {
  const json = JSON.stringify(sortEncoded(encodeValue(value)));
  return json === undefined ? 'null' : json;
}
